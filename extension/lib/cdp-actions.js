// Dispatches all browser automation actions into a specific target tab using
// chrome.debugger (Chrome DevTools Protocol). Never uses OS-level mouse/keyboard
// events, never switches the owner's active tab or window focus, and redacts
// passwords/tokens/cookies in all outputs.

import { pageControls } from './page-controls.js';
import { runCdpAudit } from './audit-checks.js';
import { redactHeaders, redactText, redactUrl } from './redaction.js';

const MAX_BUFFER = 200;
const DEFAULT_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_MAX_STREAM_BYTES = 25 * 1024 * 1024;

const HEAP_QUERY_CONSTRUCTORS = [
  'Object',
  'Array',
  'Function',
  'Map',
  'Set',
  'WeakMap',
  'Promise',
  'RegExp',
  'Date',
  'Error',
  'ArrayBuffer',
  'Uint8Array',
  'Node',
  'HTMLElement',
  'EventTarget',
  'MutationObserver',
  'ResizeObserver',
  'IntersectionObserver',
  'AbortController',
  'WebSocket',
  'URL',
];

// Installed inside the target page during browser_perf_trace so we capture real
// Core Web Vitals (LCP, CLS, INP) and long tasks even across reloads or when
// CDP Tracing is unavailable.
const VITALS_INSTALL_SOURCE = `(() => {
  if (window.__relayPerfTrace && window.__relayPerfTrace.active) return true;
  const state = {
    active: true,
    startedAt: performance.now(),
    lcpMs: null,
    cls: 0,
    clsObserved: false,
    inpMs: null,
    longTasks: [],
    observers: [],
  };
  const tryObserve = (type, cb, extra) => {
    try {
      const obs = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) cb(entry);
      });
      obs.observe(Object.assign({ type, buffered: true }, extra || {}));
      state.observers.push(obs);
    } catch {}
  };
  tryObserve('largest-contentful-paint', e => {
    if (typeof e.startTime === 'number') state.lcpMs = Math.round(e.startTime);
  });
  tryObserve('layout-shift', e => {
    state.clsObserved = true;
    if (!e.hadRecentInput && typeof e.value === 'number') {
      state.cls = Math.round((state.cls + e.value) * 10000) / 10000;
    }
  });
  tryObserve('event', e => {
    if (e.interactionId && typeof e.duration === 'number') {
      const d = Math.round(e.duration);
      if (state.inpMs === null || d > state.inpMs) state.inpMs = d;
    }
  }, { durationThreshold: 16 });
  tryObserve('longtask', e => {
    if (state.longTasks.length < 200) {
      state.longTasks.push({
        startTimeMs: Math.round(e.startTime || 0),
        durationMs: Math.round(e.duration || 0),
        name: String(e.name || 'self').slice(0, 60),
      });
    }
  });
  window.__relayPerfTrace = state;
  return true;
})();`;

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function byteLengthUtf8(str) {
  return new TextEncoder().encode(str).byteLength;
}

// Linear-time glob match (* = any run, ? = one char). A RegExp built from the
// pattern can backtrack catastrophically on patterns like *a*a*a*b and would
// stall the shared service worker for every seat.
export function matchUrlGlob(pattern, url) {
  const p = String(pattern || '');
  const s = String(url || '');
  if (!p || p === '*') return true;
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starPi = pi;
      starSi = si;
      pi += 1;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

/** Only page data requests may be mocked: never documents or scripts (that would be code injection). */
const MOCKABLE_RESOURCE_TYPES = ['XHR', 'Fetch'];
const MAX_MOCK_RULES_PER_TAB = 50;

function attachStreamMeta(data, meta) {
  Object.defineProperty(data, '__streamMeta', {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return data;
}

export class CdpController {
  static controlsVersion = 1;
  // Avoid recycling the last worker's refs after an MV3 restart.
  nextRef = crypto.getRandomValues(new Uint32Array(1))[0];

  constructor(chromeApi, tabGroups, options = {}) {
    this.chrome = chromeApi;
    this.tabGroups = tabGroups;
    this.onChunk = typeof options.onChunk === 'function' ? options.onChunk : () => {};
    this.getRecentErrors = typeof options.getRecentErrors === 'function' ? options.getRecentErrors : () => [];
    this.scheduleReload =
      typeof options.scheduleReload === 'function'
        ? options.scheduleReload
        : fn => {
            setTimeout(fn, 150);
          };

    this.attached = new Set();
    this.consoleByTab = new Map();
    this.networkByTab = new Map();
    this.pendingRequests = new Map();
    this.emulationByTab = new Map();
    this.mocksByTab = new Map();
    this.tracesByTab = new Map();
    this.heapListeners = new Map();
    /** One-shot CDP event waiters ({ tabId, method, resolve, reject }), e.g. Page.fileChooserOpened. */
    this.eventWaiters = new Set();

    if (this.chrome.debugger?.onEvent) {
      this.chrome.debugger.onEvent.addListener((source, method, params) => {
        if (typeof source?.tabId === 'number') {
          this._onDebuggerEvent(source.tabId, method, params || {});
        }
      });
    }
    if (this.chrome.debugger?.onDetach) {
      this.chrome.debugger.onDetach.addListener(source => {
        if (typeof source?.tabId === 'number') {
          const tid = source.tabId;
          this.attached.delete(tid);
          const trace = this.tracesByTab.get(tid);
          if (trace) {
            this.tracesByTab.delete(tid);
            trace.rejectComplete?.(new Error('Debugger detached while performance trace was running.'));
          }
          this.heapListeners.delete(tid);
          for (const w of [...this.eventWaiters]) {
            if (w.tabId === tid) w.reject(new Error('Debugger detached while waiting for the page.'));
          }
        }
      });
    }
  }

  getDiagnosticsState() {
    return {
      attachedTabs: [...this.attached].sort((a, b) => a - b),
      mockedTabs: [...this.mocksByTab.keys()].sort((a, b) => a - b),
      emulatedTabs: [...this.emulationByTab.keys()].sort((a, b) => a - b),
      activeTraces: [...this.tracesByTab.keys()].sort((a, b) => a - b),
    };
  }

  async _clearEmulationCdp(tabId) {
    if (!this.attached.has(tabId)) return;
    await this._cdp(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    await this._cdp(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    await this._cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
    await this._cdp(tabId, 'Emulation.clearGeolocationOverride').catch(() => {});
    await this._cdp(tabId, 'Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
    await this._cdp(tabId, 'Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    }).catch(() => {});
  }

  async _clearEmulation(tabId) {
    const had = this.emulationByTab.delete(tabId);
    if (this.attached.has(tabId)) {
      await this._clearEmulationCdp(tabId);
    }
    return had;
  }

  async _applyEmulationState(tabId, state) {
    if (!state) return;
    if (state.viewport) {
      const vp = state.viewport;
      await this._cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.deviceScaleFactor,
        mobile: Boolean(vp.mobile),
      });
      await this._cdp(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: Boolean(vp.hasTouch) });
    }
    if (typeof state.userAgent === 'string') {
      await this._cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: state.userAgent });
    }
    if (state.geolocation) {
      await this._cdp(tabId, 'Emulation.setGeolocationOverride', {
        latitude: state.geolocation.latitude,
        longitude: state.geolocation.longitude,
        accuracy: state.geolocation.accuracy ?? 50,
      });
    }
    if (state.network) {
      await this._cdp(tabId, 'Network.emulateNetworkConditions', {
        offline: Boolean(state.network.offline),
        latency: Number(state.network.latency) || 0,
        downloadThroughput: Number(state.network.downloadThroughput ?? -1),
        uploadThroughput: Number(state.network.uploadThroughput ?? -1),
      });
    }
    if (typeof state.cpuThrottlingRate === 'number' && state.cpuThrottlingRate > 1) {
      await this._cdp(tabId, 'Emulation.setCPUThrottlingRate', { rate: state.cpuThrottlingRate });
    }
  }

  async _syncFetchEnable(tabId) {
    const list = this.mocksByTab.get(tabId) || [];
    const active = list.filter(e => typeof e.rule.times !== 'number' || e.hits < e.rule.times);
    if (active.length === 0) {
      if (this.attached.has(tabId)) {
        await this._cdp(tabId, 'Fetch.disable').catch(() => {});
      }
      return;
    }
    const seen = new Set();
    const patterns = [];
    for (const entry of active) {
      const pat = entry.rule.urlPattern || '*';
      if (!seen.has(pat)) {
        seen.add(pat);
        for (const resourceType of MOCKABLE_RESOURCE_TYPES) patterns.push({ urlPattern: pat, resourceType });
      }
    }
    await this._cdp(tabId, 'Fetch.enable', { patterns });
  }

  async _clearMocks(tabId) {
    const prev = this.mocksByTab.get(tabId) || [];
    this.mocksByTab.delete(tabId);
    if (this.attached.has(tabId) && prev.length > 0) {
      await this._cdp(tabId, 'Fetch.disable').catch(() => {});
    }
    return prev.length;
  }

  async _abortTrace(tabId) {
    const trace = this.tracesByTab.get(tabId);
    if (!trace) return;
    this.tracesByTab.delete(tabId);
    if (this.attached.has(tabId)) {
      if (trace.scriptIdentifier) {
        await this._cdp(tabId, 'Page.removeScriptToEvaluateOnNewDocument', {
          identifier: trace.scriptIdentifier,
        }).catch(() => {});
      }
      if (trace.engine === 'tracing') {
        await this._cdp(tabId, 'Tracing.end').catch(() => {});
      }
    }
    trace.rejectComplete?.(new Error('Performance trace aborted during cleanup.'));
  }

  async cleanupAllTransient() {
    const allTabs = new Set([
      ...this.mocksByTab.keys(),
      ...this.emulationByTab.keys(),
      ...this.tracesByTab.keys(),
    ]);
    for (const tabId of allTabs) {
      await this._abortTrace(tabId);
      await this._clearMocks(tabId);
      await this._clearEmulation(tabId);
    }
    this.heapListeners.clear();
  }

  async detachTab(tabId) {
    await this._abortTrace(tabId);
    await this._clearMocks(tabId);
    await this._clearEmulation(tabId);
    this.heapListeners.delete(tabId);
    this.consoleByTab.delete(tabId);
    this.networkByTab.delete(tabId);
    const prefix = `${tabId}:`;
    for (const key of [...this.pendingRequests.keys()]) {
      if (key.startsWith(prefix)) this.pendingRequests.delete(key);
    }

    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    try {
      await this.chrome.debugger.detach({ tabId });
    } catch {
      // already detached
    }
  }

  async ensureAttached(tabId) {
    if (this.attached.has(tabId)) return;
    try {
      await this.chrome.debugger.attach({ tabId }, '1.3');
      this.attached.add(tabId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Another debugger is already attached/i.test(msg)) {
        throw new Error(`Another debugger (such as DevTools) is already attached to tab ${tabId}.`);
      }
      throw err;
    }
    await this._cdp(tabId, 'Page.enable');
    await this._cdp(tabId, 'Runtime.enable');
    await this._cdp(tabId, 'DOM.enable');
    await this._cdp(tabId, 'Log.enable');
    await this._cdp(tabId, 'Network.enable');
    // Emulate focus inside this tab's renderer so CDP mouse/text events work on background tabs without stealing OS/window focus.
    await this._cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

    // Re-apply active emulation and mock rules after a transient debugger re-attach.
    const savedEmulation = this.emulationByTab.get(tabId);
    if (savedEmulation) {
      await this._applyEmulationState(tabId, savedEmulation).catch(() => {});
    }
    if ((this.mocksByTab.get(tabId)?.length || 0) > 0) {
      await this._syncFetchEnable(tabId).catch(() => {});
    }
  }

  async _cdp(tabId, method, params = {}) {
    return this.chrome.debugger.sendCommand({ tabId }, method, params);
  }

  _pushRing(map, tabId, entry) {
    let arr = map.get(tabId);
    if (!arr) {
      arr = [];
      map.set(tabId, arr);
    }
    arr.push(entry);
    if (arr.length > MAX_BUFFER) arr.splice(0, arr.length - MAX_BUFFER);
  }

  async _handleFetchPaused(tabId, params) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const req = params.request || {};
    const url = req.url || '';
    const method = String(req.method || 'GET').toUpperCase();

    try {
      const list = this.mocksByTab.get(tabId) || [];
      const mockable = MOCKABLE_RESOURCE_TYPES.includes(String(params.resourceType || ''));
      const match = mockable && list.find(entry => {
        const r = entry.rule;
        if (typeof r.times === 'number' && entry.hits >= r.times) return false;
        if (r.method && String(r.method).toUpperCase() !== method) return false;
        return matchUrlGlob(r.urlPattern, url);
      });

      if (!match) {
        await this._cdp(tabId, 'Fetch.continueRequest', { requestId });
        return;
      }

      match.hits += 1;
      const rule = match.rule;
      if (typeof rule.delayMs === 'number' && rule.delayMs > 0) {
        await new Promise(r => setTimeout(r, Math.min(30000, rule.delayMs)));
      }

      if (rule.failReason) {
        await this._cdp(tabId, 'Fetch.failRequest', {
          requestId,
          errorReason: String(rule.failReason),
        });
      } else {
        const responseHeaders = Object.entries(rule.headers || {}).map(([name, value]) => ({
          name: String(name),
          value: String(value),
        }));
        const body =
          rule.bodyEncoding === 'base64' ? String(rule.body || '') : utf8ToBase64(String(rule.body || ''));
        await this._cdp(tabId, 'Fetch.fulfillRequest', {
          requestId,
          responseCode: typeof rule.status === 'number' ? rule.status : 200,
          responseHeaders,
          body,
        });
      }

      // If every rule on this tab is exhausted, disable Fetch so subsequent requests have zero overhead.
      const stillActive = (this.mocksByTab.get(tabId) || []).some(
        e => typeof e.rule.times !== 'number' || e.hits < e.rule.times,
      );
      if (!stillActive) {
        await this._cdp(tabId, 'Fetch.disable').catch(() => {});
      }
    } catch {
      // Never leave a paused network request dangling.
      await this._cdp(tabId, 'Fetch.continueRequest', { requestId }).catch(() => {});
    }
  }

  _onDebuggerEvent(tabId, method, params) {
    for (const w of [...this.eventWaiters]) {
      if (w.tabId === tabId && w.method === method) w.resolve(params);
    }
    if (method === 'Fetch.requestPaused') {
      void this._handleFetchPaused(tabId, params);
      return;
    }
    if (method === 'Tracing.dataCollected') {
      const trace = this.tracesByTab.get(tabId);
      if (trace && Array.isArray(params.value)) {
        for (const ev of params.value) trace.events.push(ev);
      }
      return;
    }
    if (method === 'Tracing.tracingComplete') {
      const trace = this.tracesByTab.get(tabId);
      if (trace) {
        trace.streamHandle = params.stream || null;
        trace.dataLossOccurred = Boolean(params.dataLossOccurred);
        trace.resolveComplete?.(params);
      }
      return;
    }
    if (method === 'HeapProfiler.addHeapSnapshotChunk') {
      const listener = this.heapListeners.get(tabId);
      if (listener && typeof params.chunk === 'string') {
        listener(params.chunk);
      }
      return;
    }
    if (method === 'Runtime.consoleAPICalled') {
      const args = Array.isArray(params.args)
        ? params.args.map(a => (a.value !== undefined ? String(a.value) : a.description || a.type || '')).join(' ')
        : '';
      this._pushRing(this.consoleByTab, tabId, {
        at: new Date().toISOString(),
        level: params.type || 'log',
        text: redactText(args).slice(0, 1000),
      });
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      const text = details.exception?.description || details.text || 'Uncaught exception';
      this._pushRing(this.consoleByTab, tabId, {
        at: new Date().toISOString(),
        level: 'error',
        text: redactText(String(text)).slice(0, 1000),
      });
      return;
    }
    if (method === 'Log.entryAdded') {
      const entry = params.entry || {};
      this._pushRing(this.consoleByTab, tabId, {
        at: new Date().toISOString(),
        level: entry.level || 'info',
        text: redactText(String(entry.text || '')).slice(0, 1000),
      });
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const req = params.request || {};
      const record = {
        at: new Date().toISOString(),
        requestId: params.requestId,
        method: req.method || 'GET',
        url: redactUrl(req.url || ''),
        type: params.type || 'Other',
        requestHeaders: redactHeaders(req.headers || {}),
        status: null,
        error: null,
      };
      this.pendingRequests.set(`${tabId}:${params.requestId}`, record);
      this._pushRing(this.networkByTab, tabId, record);
      return;
    }
    if (method === 'Network.responseReceived') {
      const rec = this.pendingRequests.get(`${tabId}:${params.requestId}`);
      const res = params.response || {};
      if (rec) {
        rec.status = typeof res.status === 'number' ? res.status : null;
        rec.mimeType = res.mimeType || undefined;
      } else {
        this._pushRing(this.networkByTab, tabId, {
          at: new Date().toISOString(),
          requestId: params.requestId,
          method: 'GET',
          url: redactUrl(res.url || ''),
          status: typeof res.status === 'number' ? res.status : null,
          mimeType: res.mimeType || undefined,
        });
      }
      return;
    }
    if (method === 'Network.loadingFailed') {
      const rec = this.pendingRequests.get(`${tabId}:${params.requestId}`);
      if (rec) rec.error = params.errorText || 'failed';
    }
  }

  async _waitForTabLoad(tabId, wait = 'load', timeoutMs = 15000) {
    if (wait === 'none') return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tab = await this.chrome.tabs.get(tabId);
        if (tab?.status === 'complete') return;
        if (wait === 'domcontentloaded' && tab?.status === 'complete') return;
      } catch {
        return;
      }
      await new Promise(r => setTimeout(r, 100));
    }
  }

  /** Resolve with the next CDP event `method` on `tabId`, or reject after timeoutMs. */
  _waitForEvent(tabId, method, timeoutMs) {
    let entry;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(entry);
        reject(Object.assign(new Error(`${method} did not arrive within ${timeoutMs} ms.`), { code: 'event_timeout' }));
      }, timeoutMs);
      const done = fn => value => {
        clearTimeout(timer);
        this.eventWaiters.delete(entry);
        fn(value);
      };
      entry = { tabId, method, resolve: done(resolve), reject: done(reject) };
      this.eventWaiters.add(entry);
    });
    return { promise, cancel: () => entry.reject(new Error('cancelled')) };
  }

  /** Evaluate in the page and return a remote object id (for DOM.* / callFunctionOn), or null. */
  async _evalHandle(tabId, fnSource, arg) {
    await this.ensureAttached(tabId);
    const res = await this._cdp(tabId, 'Runtime.evaluate', {
      expression: `(${fnSource})(${JSON.stringify(arg)})`,
      returnByValue: false,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Script evaluation failed.');
    }
    return res?.result?.subtype === 'node' && res.result.objectId ? res.result.objectId : null;
  }

  async _callOn(tabId, objectId, fnSource, args = []) {
    const res = await this._cdp(tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: String(fnSource),
      arguments: args.map(value => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Script evaluation failed.');
    }
    return res?.result?.value;
  }

  /**
   * browser_upload: put broker-validated local files into a file input. The target is a
   * file input, a <label> for one, or a button that opens a file chooser (intercepted via
   * Page.setInterceptFileChooserDialog, so no OS dialog appears). Files are set with
   * DOM.setFileInputFiles; if Chrome refuses (for example the extension lacks file URL
   * access) a DataTransfer assignment is used. Either way the input's FileList is read back.
   */
  async _upload(tabId, args, ownerKey) {
    const files = Array.isArray(args.files) ? args.files : [];
    if (files.length === 0) return { __error: { code: 'bad_request', message: 'browser_upload needs at least one file.' } };
    const chooserTimeoutMs = Math.min(15000, Math.max(500, Number(args.chooserTimeoutMs) || 5000));
    await this.ensureAttached(tabId);

    const describe = function () {
      const el = this;
      const tag = el.tagName.toLowerCase();
      return {
        tag,
        type: tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : null,
        multiple: Boolean(el.multiple),
        accept: el.getAttribute('accept') || '',
        name: el.getAttribute('name') || null,
        disabled: Boolean(el.disabled),
        connected: el.isConnected,
      };
    };

    const ref = typeof args.ref === 'string' ? args.ref : null;
    const selector = typeof args.selector === 'string' ? args.selector : null;
    let objectId = ref
      ? await this._control(tabId, ownerKey, { action: 'file', ref })
      : await this._evalHandle(
          tabId,
          ({ selector: sel }) => {
            let el = null;
            if (sel) el = document.querySelector(sel);
            else {
              const inputs = [...document.querySelectorAll('input[type="file" i]')];
              return inputs.length === 1 ? inputs[0] : null;
            }
            if (el && el.tagName === 'LABEL' && el.control && String(el.control.type).toLowerCase() === 'file') return el.control;
            return el;
          },
          { selector },
        );

    if (objectId?.error) return { __error: { code: objectId.error, message: objectId.message } };
    if (!objectId) {
      if (ref || selector) throw new Error(`Element not found (${ref || selector}).`);
      const candidates = await this._eval(tabId, () =>
        [...document.querySelectorAll('input[type="file" i]')].slice(0, 10).map(el => ({
          name: el.getAttribute('name') || null,
          id: el.id || null,
          accept: el.getAttribute('accept') || '',
          multiple: Boolean(el.multiple),
        })),
      );
      return {
        __error: {
          code: 'bad_request',
          message: candidates.length
            ? `The page has ${candidates.length} file inputs; pass a selector (for example input[type=file][name=...]) or a ref. Candidates: ${JSON.stringify(candidates)}`
            : 'No file input on the page. Pass the ref or selector of the upload button so its file chooser can be intercepted.',
        },
      };
    }

    let target = await this._callOn(tabId, objectId, describe);
    let kind = 'input';
    let chooserMode = null;
    let intercepting = false;
    try {
      if (!(target.tag === 'input' && target.type === 'file')) {
        // A button / menu item that opens a file chooser: intercept it and click with CDP input.
        kind = 'chooser';
        const rect = await this._callOn(tabId, objectId, function () {
          this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = this.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
        });
        if (!rect || rect.w <= 0 || rect.h <= 0) throw new Error(`Upload trigger (${ref || selector}) is not visible, so it cannot be clicked.`);
        try {
          await this._cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
        } catch (err) {
          return {
            __error: {
              code: 'not_supported',
              message: `This browser refused file chooser interception (${err instanceof Error ? err.message : String(err)}). Target the <input type=file> directly instead.`,
            },
          };
        }
        intercepting = true;
        const wait = this._waitForEvent(tabId, 'Page.fileChooserOpened', chooserTimeoutMs);
        try {
          await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 });
          await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
          await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
        } catch (err) {
          wait.cancel();
          await wait.promise.catch(() => {});
          throw err;
        }
        let opened;
        try {
          opened = await wait.promise;
        } catch (err) {
          if (err?.code === 'event_timeout') {
            throw new Error(
              `Clicking ${ref || selector} did not open a file chooser within ${chooserTimeoutMs} ms. If it opens a menu, click the menu item that says upload, or target the <input type=file> (relay browser find <tabId> "input[type=file]").`,
            );
          }
          throw err;
        }
        chooserMode = opened?.mode || null;
        if (typeof opened?.backendNodeId !== 'number') {
          return { __error: { code: 'not_supported', message: 'The file chooser opened but this browser did not report its input element (backendNodeId).' } };
        }
        const resolved = await this._cdp(tabId, 'DOM.resolveNode', { backendNodeId: opened.backendNodeId });
        objectId = resolved?.object?.objectId;
        if (!objectId) throw new Error('Could not resolve the file chooser input element.');
        target = await this._callOn(tabId, objectId, describe);
      }

      if (target.disabled) throw new Error('The file input is disabled.');
      const allowsMany = target.multiple || chooserMode === 'selectMultiple';
      if (files.length > 1 && !allowsMany) {
        return {
          __error: {
            code: 'bad_request',
            message: `This file input accepts one file (no multiple attribute), but ${files.length} were given. Upload them one at a time.`,
          },
        };
      }

      const expected = files.map(f => ({ name: String(f.name), size: Number(f.size) }));
      const matches = got =>
        Array.isArray(got) && got.length === expected.length && got.every((g, i) => g.size === expected[i].size && g.name === expected[i].name);
      // Upload widgets often read the files in their change handler and then clear the input,
      // so record the FileList at the first input/change event (capture phase, before the page's
      // own handlers) as well as reading it afterwards.
      const armSnapshot = () =>
        this._callOn(tabId, objectId, function () {
          const el = this;
          if (typeof el.__relayUploadCleanup === 'function') el.__relayUploadCleanup();
          el.__relayUploadSeen = null;
          const snap = () => {
            if (!el.__relayUploadSeen) el.__relayUploadSeen = [...(el.files || [])].map(f => ({ name: f.name, size: f.size, type: f.type }));
          };
          const onWin = e => {
            if (e.target === el) snap();
          };
          el.addEventListener('input', snap, true);
          el.addEventListener('change', snap, true);
          window.addEventListener('input', onWin, true);
          window.addEventListener('change', onWin, true);
          el.__relayUploadCleanup = () => {
            el.removeEventListener('input', snap, true);
            el.removeEventListener('change', snap, true);
            window.removeEventListener('input', onWin, true);
            window.removeEventListener('change', onWin, true);
            el.__relayUploadCleanup = null;
          };
          return true;
        });
      const readBack = () =>
        this._callOn(tabId, objectId, function () {
          if (typeof this.__relayUploadCleanup === 'function') this.__relayUploadCleanup();
          const seen = this.__relayUploadSeen || null;
          this.__relayUploadSeen = null;
          return { current: [...(this.files || [])].map(f => ({ name: f.name, size: f.size, type: f.type })), seen };
        });

      let method = 'setFileInputFiles';
      let fallbackReason = null;
      let got = null;
      let consumedByPage = false;
      // The broker stages each file under its display name, so this normally holds.
      const pathNamesMatch = files.every(f => String(f.path).split('/').pop() === String(f.name));
      let state = null;
      if (pathNamesMatch) {
        await armSnapshot();
        try {
          await this._cdp(tabId, 'DOM.setFileInputFiles', { files: files.map(f => String(f.path)), objectId });
        } catch (err) {
          fallbackReason = redactText(err instanceof Error ? err.message : String(err)).slice(0, 200);
        }
        state = await readBack();
        if (fallbackReason && state.seen) {
          // The command errored after the page already got a change event: never send again.
          throw new Error(
            `DOM.setFileInputFiles failed (${fallbackReason}) after the page received ${JSON.stringify(state.seen)}. Check the page before retrying; no fallback was attempted.`,
          );
        }
        if (!fallbackReason) {
          if (matches(state.current)) got = state.current;
          else if (matches(state.seen)) {
            got = state.seen;
            consumedByPage = true;
          } else if (state.seen) {
            // The page already received a change event with the wrong files: never retry
            // (that could upload twice). Report it so the caller checks the page first.
            throw new Error(
              `The page received ${JSON.stringify(state.seen)} instead of ${JSON.stringify(expected)}. Check the page before retrying; no fallback was attempted.`,
            );
          } else fallbackReason = 'the input did not report the expected names and sizes';
        }
      } else {
        fallbackReason = 'a display name differs from the file name on disk';
      }

      if (!got) {
        method = 'dataTransfer';
        const res = await this._callOn(
          tabId,
          objectId,
          function (list) {
            const dt = new DataTransfer();
            for (const f of list) {
              const bin = atob(f.base64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              dt.items.add(new File([bytes], f.name, { type: f.mimeType, lastModified: Date.now() }));
            }
            this.files = dt.files;
            // Snapshot before dispatching: the page's handlers may clear the input.
            const assigned = [...this.files].map(x => ({ name: x.name, size: x.size, type: x.type }));
            this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            const after = [...(this.files || [])].map(x => ({ name: x.name, size: x.size, type: x.type }));
            return { assigned, after };
          },
          [files.map(f => ({ name: String(f.name), mimeType: String(f.mimeType || ''), base64: String(f.base64 || '') }))],
        );
        if (!matches(res?.assigned)) {
          throw new Error(`Upload could not be verified: the input reports ${JSON.stringify(res?.assigned)} instead of ${JSON.stringify(expected)}.`);
        }
        got = res.assigned;
        consumedByPage = !matches(res.after);
      }

      const warnings = [];
      if (target.accept) {
        const tokens = target.accept.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
        for (const f of files) {
          const name = String(f.name).toLowerCase();
          const mime = String(f.mimeType || '').toLowerCase();
          const ok = tokens.some(t =>
            t.startsWith('.') ? name.endsWith(t) : t.endsWith('/*') ? mime.startsWith(t.slice(0, -1)) : mime === t,
          );
          if (!ok) warnings.push(`${f.name} does not match the input's accept="${target.accept}"; the page may reject it.`);
        }
      }

      return {
        tabId,
        uploaded: true,
        method,
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(consumedByPage ? { consumedByPage: true } : {}),
        target: { kind, multiple: allowsMany, accept: target.accept, name: target.name, ...(chooserMode ? { chooserMode } : {}) },
        files: got.map((g, i) => ({ ...g, sha256: files[i].sha256 })),
        ...(warnings.length ? { warnings } : {}),
        note: 'Files are staged in the page only. Sending or submitting is a separate action.',
      };
    } finally {
      if (intercepting) await this._cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
  }

  // Keep element identities outside the page's script world. Never fall back
  // to the main world on a navigation, a detached frame or a CDP failure.
  async _control(tabId, ownerKey, request) {
    const access = await this.tabGroups.assertTabAccess(ownerKey, tabId);
    if (!access.ok) return { error: access.code, message: access.message };
    await this.ensureAttached(tabId);
    const { frameTree } = await this._cdp(tabId, 'Page.getFrameTree', {});
    const { executionContextId } = await this._cdp(tabId, 'Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'relay-controls-' + ownerKey,
    });
    if (!Number.isInteger(executionContextId)) throw new Error('Isolated control context is unavailable.');
    const first = this.nextRef;
    this.nextRef += request.action === 'read' ? 120 : request.action === 'find' ? 50 : 1;
    const handle = request.action === 'file';
    const res = await this._cdp(tabId, 'Runtime.evaluate', {
      expression: `(${pageControls})(${JSON.stringify({ ...request, first })})`,
      contextId: executionContextId,
      returnByValue: !handle,
    });
    if (res.exceptionDetails) throw new Error('Control lookup failed. Check the selector or read the page again.');
    if (handle) return res.result?.subtype === 'node' ? res.result.objectId : null;
    const result = res.result?.value;
    if (!result) throw new Error('Control context changed. Read the page again.');
    return result;
  }

  async _eval(tabId, fnSource, arg) {
    await this.ensureAttached(tabId);
    const expr = `(${fnSource})(${JSON.stringify(arg)})`;
    const res = await this._cdp(tabId, 'Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: false,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Script evaluation failed.');
    }
    return res?.result?.value;
  }

  async _collectVitalsAndLongTasks(tabId) {
    try {
      return await this._eval(
        tabId,
        () => {
          const st = window.__relayPerfTrace || null;
          if (st && Array.isArray(st.observers)) {
            for (const obs of st.observers) {
              try {
                obs.disconnect();
              } catch {}
            }
            st.active = false;
          }
          const nav = performance.getEntriesByType?.('navigation')?.[0] || null;
          const paints = performance.getEntriesByType?.('paint') || [];
          const fcpEntry = paints.find(p => p.name === 'first-contentful-paint');
          const lcpEntries = performance.getEntriesByType?.('largest-contentful-paint') || [];
          const fallbackLcp = lcpEntries.length > 0 ? Math.round(lcpEntries[lcpEntries.length - 1].startTime) : null;
          const longTasks = Array.isArray(st?.longTasks) ? [...st.longTasks] : [];
          longTasks.sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0));
          const totalBlockingTimeMs = longTasks.reduce((acc, t) => acc + Math.max(0, (t.durationMs || 0) - 50), 0);
          return {
            vitals: {
              lcpMs: st?.lcpMs ?? fallbackLcp,
              cls: st?.clsObserved ? st.cls : null,
              inpMs: st?.inpMs ?? null,
              fcpMs: fcpEntry ? Math.round(fcpEntry.startTime) : null,
              ttfbMs:
                nav && typeof nav.responseStart === 'number' && nav.responseStart > 0
                  ? Math.round(nav.responseStart - (nav.requestStart || 0))
                  : null,
              domContentLoadedMs:
                nav && typeof nav.domContentLoadedEventEnd === 'number' && nav.domContentLoadedEventEnd > 0
                  ? Math.round(nav.domContentLoadedEventEnd)
                  : null,
              loadMs:
                nav && typeof nav.loadEventEnd === 'number' && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
              longTaskCount: longTasks.length,
              totalBlockingTimeMs: Math.round(totalBlockingTimeMs),
            },
            longTasks: longTasks.slice(0, 20),
          };
        },
        null,
      );
    } catch {
      return { vitals: null, longTasks: [] };
    }
  }

  _streamUtf8String(msgId, text, chunkBytes, maxBytes, emitChunk) {
    const totalBytes = byteLengthUtf8(text);
    if (totalBytes > maxBytes) {
      return {
        overflow: true,
        totalBytes,
        chunks: 0,
      };
    }
    const sliceChars = Math.max(1024, Math.floor(chunkBytes));
    let seq = 0;
    for (let offset = 0; offset < text.length; ) {
      let end = Math.min(text.length, offset + sliceChars);
      // Never split a surrogate pair across chunks (each half would decode to U+FFFD).
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      const part = text.slice(offset, end);
      offset = end;
      emitChunk({
        type: 'chunk',
        id: msgId,
        seq,
        encoding: 'utf8',
        data: part,
      });
      seq += 1;
    }
    return { overflow: false, totalBytes, chunks: seq };
  }

  async _getPerformanceMetrics(tabId) {
    const map = {};
    try {
      await this._cdp(tabId, 'Performance.enable');
      const perf = await this._cdp(tabId, 'Performance.getMetrics');
      if (Array.isArray(perf?.metrics)) {
        for (const m of perf.metrics) {
          if (m && typeof m.name === 'string' && typeof m.value === 'number') {
            map[m.name] = m.value;
          }
        }
      }
    } catch {
      // optional
    }
    return map;
  }

  async _collectQueryObjectsHeapSummary(tabId, perfMap) {
    const constructors = [];
    for (const name of HEAP_QUERY_CONSTRUCTORS) {
      let arrObjId = null;
      let protoObjId = null;
      try {
        const protoRes = await this._cdp(tabId, 'Runtime.evaluate', {
          expression: `typeof ${name} === 'function' && ${name}.prototype ? ${name}.prototype : null`,
          returnByValue: false,
        });
        protoObjId = protoRes?.result?.objectId || null;
        if (!protoObjId) continue;
        const queried = await this._cdp(tabId, 'Runtime.queryObjects', { prototypeObjectId: protoObjId });
        arrObjId = queried?.objects?.objectId || null;
        if (!arrObjId) continue;
        const lenRes = await this._cdp(tabId, 'Runtime.callFunctionOn', {
          objectId: arrObjId,
          functionDeclaration: 'function() { return this.length; }',
          returnByValue: true,
        });
        const count = typeof lenRes?.result?.value === 'number' ? lenRes.result.value : null;
        if (count !== null && count > 0) {
          constructors.push({ name, count });
        }
      } catch {
        // ignore unavailable global constructors
      } finally {
        if (arrObjId) await this._cdp(tabId, 'Runtime.releaseObject', { objectId: arrObjId }).catch(() => {});
        if (protoObjId) await this._cdp(tabId, 'Runtime.releaseObject', { objectId: protoObjId }).catch(() => {});
      }
    }
    constructors.sort((a, b) => b.count - a.count);

    let url = '';
    try {
      const tab = await this.chrome.tabs.get(tabId);
      url = redactUrl(tab?.url || '');
    } catch {
      // ignore
    }

    return {
      engine: 'performance-query',
      note: 'Chrome chrome.debugger restricts V8 HeapProfiler; captured live Performance metrics and Runtime.queryObjects constructor counts.',
      capturedAt: new Date().toISOString(),
      url,
      metrics: {
        jsHeapUsedBytes: typeof perfMap.JSHeapUsedSize === 'number' ? Math.round(perfMap.JSHeapUsedSize) : null,
        jsHeapTotalBytes: typeof perfMap.JSHeapTotalSize === 'number' ? Math.round(perfMap.JSHeapTotalSize) : null,
        domNodes: typeof perfMap.Nodes === 'number' ? Math.round(perfMap.Nodes) : null,
        documents: typeof perfMap.Documents === 'number' ? Math.round(perfMap.Documents) : null,
        jsEventListeners: typeof perfMap.JSEventListeners === 'number' ? Math.round(perfMap.JSEventListeners) : null,
        layoutObjects: typeof perfMap.LayoutObjects === 'number' ? Math.round(perfMap.LayoutObjects) : null,
        detachedScriptStates:
          typeof perfMap.DetachedScriptStates === 'number' ? Math.round(perfMap.DetachedScriptStates) : null,
      },
      constructors,
    };
  }

  async execute(msg, execOptions = {}) {
    const { id: msgId, ownerKey, sessionId, seat, groupTitle, groupColor, tool, args = {}, stream } = msg;
    const emitChunk = typeof execOptions.onChunk === 'function' ? execOptions.onChunk : this.onChunk;

    if (tool === 'browser_tabs_list') {
      return this.tabGroups.listTabs(ownerKey);
    }

    if (tool === 'browser_tab_open') {
      const opened = await this.tabGroups.openTab({
        ownerKey,
        sessionId,
        seat,
        groupTitle,
        groupColor,
        url: typeof args.url === 'string' ? args.url : 'about:blank',
      });
      if (args.url && args.url !== 'about:blank') {
        await this._waitForTabLoad(opened.tabId, args.wait || 'load');
        try {
          const fresh = await this.chrome.tabs.get(opened.tabId);
          opened.url = fresh.url || opened.url;
          opened.title = fresh.title || opened.title;
          opened.status = fresh.status || opened.status;
        } catch {
          // ignore
        }
      }
      return opened;
    }

    if (tool === 'browser_group_close') {
      const stopped = await this.tabGroups.stopGroup(ownerKey, true);
      return { closed: stopped, ownerKey };
    }

    if (tool === 'browser_extension_info') {
      let installType = 'unknown';
      try {
        if (this.chrome.management?.getSelf) {
          const info = await this.chrome.management.getSelf();
          if (info?.installType) installType = String(info.installType);
        }
      } catch {
        // management API may be unavailable in restricted contexts
      }
      const diag = this.getDiagnosticsState();
      return {
        extensionId: this.chrome.runtime?.id || '',
        version: this.chrome.runtime?.getManifest?.()?.version || '',
        installType,
        recentErrors: this.getRecentErrors(),
        attachedTabs: diag.attachedTabs,
        mockedTabs: diag.mockedTabs,
        emulatedTabs: diag.emulatedTabs,
        activeTraces: diag.activeTraces,
        groupsCount: this.tabGroups.snapshot().length,
      };
    }

    if (tool === 'browser_extension_reload') {
      const extensionId = this.chrome.runtime?.id || '';
      const version = this.chrome.runtime?.getManifest?.()?.version || '';
      if (typeof this.chrome.runtime?.reload !== 'function') {
        return {
          __error: { code: 'not_supported', message: 'chrome.runtime.reload is unavailable in this environment.' },
        };
      }
      // Clean up active Fetch/emulation/traces before reloading so no requests remain paused.
      await this.cleanupAllTransient();
      // Delay reload slightly so the WebSocket result frame flushes back to the broker first.
      this.scheduleReload(() => {
        try {
          this.chrome.runtime.reload();
        } catch {
          // ignore
        }
      });
      return {
        reloading: true,
        extensionId,
        version,
      };
    }

    const tabId = Number(args.tabId);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { __error: { code: 'bad_request', message: `${tool} requires a valid tabId.` } };
    }

    if (tool === 'browser_tab_close') {
      const closed = await this.tabGroups.closeTab(ownerKey, tabId);
      if (!closed.ok) return { __error: { code: closed.code, message: closed.message } };
      return closed;
    }

    const access = await this.tabGroups.assertTabAccess(ownerKey, tabId);
    if (!access.ok) {
      return { __error: { code: access.code, message: access.message } };
    }

    switch (tool) {
      case 'browser_navigate': {
        await this.ensureAttached(tabId);
        const nav = await this._cdp(tabId, 'Page.navigate', { url: String(args.url) });
        if (nav?.errorText) {
          throw new Error(`Navigation failed: ${nav.errorText}`);
        }
        await this._waitForTabLoad(tabId, args.wait || 'load');
        const tab = await this.chrome.tabs.get(tabId);
        return { tabId, url: tab.url || String(args.url), title: tab.title || '', status: tab.status };
      }

      case 'browser_read_page': {
        const snapshot = await this._control(tabId, ownerKey, {
          action: 'read', limit: Math.min(30000, Math.max(200, Number(args.maxTextChars) || 8000)),
        });
        if (snapshot.error) return { __error: { code: snapshot.error, message: snapshot.message } };
        return {
          tabId, ...snapshot,
          title: redactText(snapshot.title), url: redactUrl(snapshot.url), text: redactText(snapshot.text),
          elements: snapshot.elements.map(el => ({
            ...el, label: redactText(el.label), name: el.name && redactText(el.name),
            href: el.href && redactUrl(el.href), value: el.value && redactText(el.value),
          })),
        };
      }

      case 'browser_find': {
        const query = String(args.query || '').trim();
        const result = await this._control(tabId, ownerKey, {
          action: 'find', query, limit: Math.min(50, Math.max(1, Number(args.limit) || 20)),
        });
        if (result.error) return { __error: { code: result.error, message: result.message } };
        return { tabId, url: result.url, query: redactText(query), matches: result.matches.map(el => ({ ...el, text: redactText(el.text) })) };
      }

      case 'browser_click': {
        await this.ensureAttached(tabId);
        let { x, y } = args;
        let target;
        if ((args.ref || args.selector) && (Number.isFinite(x) || Number.isFinite(y))) {
          return { __error: { code: 'bad_request', message: 'Use a single control or explicit coordinates, not both.' } };
        }
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          target = await this._control(tabId, ownerKey, { action: 'click', ref: args.ref, selector: args.selector });
          if (target.error) return { __error: { code: target.error, message: target.message } };
          ({ x, y } = target);
        }
        const button = args.button === 'right' || args.button === 'middle' ? args.button : 'left';
        const clickCount = Math.min(3, Math.max(1, Number(args.clickCount) || 1));
        await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
        if (target) {
          // Hover can open menus or replace the node. Never redirect a click.
          const check = await this._control(tabId, ownerKey, { action: 'click', ref: target.ref, point: { x, y } });
          if (check.error) return { __error: { code: check.error, message: check.message } };
        }
        await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
        await this._cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
        return { tabId, clicked: true, x: Math.round(x), y: Math.round(y), button };
      }

      case 'browser_press':
      case 'browser_type': {
        const press = tool === 'browser_press';
        const codes = { ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Escape: 27, Enter: 13, Space: 32 };
        if (press && (!args.ref || !Object.hasOwn(codes, args.key))) {
          return { __error: { code: 'bad_request', message: 'Use one supported key and an explicit ref.' } };
        }
        const focused = await this._control(tabId, ownerKey, {
          action: press ? 'press' : 'type', ref: args.ref, selector: args.selector, clear: !press && Boolean(args.clear),
        });
        if (focused.error) return { __error: { code: focused.error, message: focused.message } };
        const text = press ? '' : String(args.text ?? '');
        if (text) await this._cdp(tabId, 'Input.insertText', { text });
        if (press || args.pressEnter) {
          if (text) {
            // Input handlers can move focus or replace a field. A trailing
            // Enter must never follow focus to an unrelated control.
            const check = await this._control(tabId, ownerKey, { action: 'confirm', ref: focused.ref });
            if (check.error) return { __error: { code: check.error, message: 'Text was inserted but focus changed. Enter was not sent.' } };
          }
          const code = press ? args.key : 'Enter';
          const key = code === 'Space' ? ' ' : code;
          const params = { key, code, windowsVirtualKeyCode: codes[code] };
          await this._cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...params });
          await this._cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...params });
        }
        return press ? { tabId, pressed: args.key } : { tabId, typedLength: text.length, pressedEnter: Boolean(args.pressEnter) };
      }

      case 'browser_fill': {
        const fields = Array.isArray(args.fields) ? args.fields : [];
        const results = [];
        for (const field of fields) {
          const { ref, selector, value } = field ?? {};
          const result = await this._control(tabId, ownerKey, { action: 'fill', ref, selector, value });
          if (result.error === 'tab_not_owned') return { __error: { code: result.error, message: result.message } };
          results.push({ target: ref || selector, ok: Boolean(result.ok), tag: result.tag, error: result.error });
        }
        return { tabId, filled: results.filter(r => r.ok).length, results };
      }

      case 'browser_scroll': {
        await this.ensureAttached(tabId);
        if (args.ref || args.selector) {
          const out = await this._control(tabId, ownerKey, { action: 'scroll', ref: args.ref, selector: args.selector });
          if (out.error) return { __error: { code: out.error, message: out.message } };
          return { tabId, ...out };
        }
        const deltaX = Number(args.deltaX) || 0;
        const deltaY = Number(args.deltaY) || 400;
        await this._cdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: 100,
          y: 100,
          deltaX,
          deltaY,
        });
        const pos = await this._eval(
          tabId,
          () => ({ scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) }),
          null,
        );
        return { tabId, deltaX, deltaY, ...pos };
      }

      case 'browser_upload':
        return this._upload(tabId, args, ownerKey);

      case 'browser_screenshot': {
        await this.ensureAttached(tabId);
        const shot = await this._cdp(tabId, 'Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: Boolean(args.fullPage),
        });
        const tab = await this.chrome.tabs.get(tabId);
        return {
          tabId,
          url: redactUrl(tab.url || ''),
          title: tab.title || '',
          mimeType: 'image/png',
          data: shot.data,
        };
      }

      case 'browser_console': {
        const list = this.consoleByTab.get(tabId) || [];
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
        const entries = list.slice(-limit);
        if (args.clear) this.consoleByTab.set(tabId, []);
        return { tabId, entries };
      }

      case 'browser_network': {
        const list = this.networkByTab.get(tabId) || [];
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
        const entries = list.slice(-limit);
        if (args.clear) this.networkByTab.set(tabId, []);
        return { tabId, entries };
      }

      case 'browser_emulate': {
        await this.ensureAttached(tabId);
        if (args.reset === true) {
          await this._clearEmulation(tabId);
          return { tabId, reset: true, active: null };
        }

        const next = { ...(this.emulationByTab.get(tabId) || {}) };

        if (args.viewport && typeof args.viewport === 'object') {
          const vp = {
            width: Number(args.viewport.width),
            height: Number(args.viewport.height),
            deviceScaleFactor: Number(args.viewport.deviceScaleFactor ?? 1),
            mobile: Boolean(args.viewport.mobile),
            hasTouch: Boolean(args.viewport.hasTouch),
          };
          await this._cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: vp.deviceScaleFactor,
            mobile: vp.mobile,
          });
          await this._cdp(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: vp.hasTouch });
          next.viewport = vp;
        }

        if (typeof args.userAgent === 'string') {
          await this._cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: args.userAgent });
          if (args.userAgent) next.userAgent = args.userAgent;
          else delete next.userAgent;
        }

        if (args.geolocation === null) {
          await this._cdp(tabId, 'Emulation.clearGeolocationOverride');
          delete next.geolocation;
        } else if (args.geolocation && typeof args.geolocation === 'object') {
          const geo = {
            latitude: Number(args.geolocation.latitude),
            longitude: Number(args.geolocation.longitude),
            accuracy: Number(args.geolocation.accuracy ?? 50),
          };
          await this._cdp(tabId, 'Emulation.setGeolocationOverride', geo);
          next.geolocation = geo;
        }

        if (args.network === null) {
          await this._cdp(tabId, 'Network.emulateNetworkConditions', {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          });
          delete next.network;
        } else if (args.network && typeof args.network === 'object') {
          const net = {
            offline: Boolean(args.network.offline),
            latency: Number(args.network.latency) || 0,
            downloadThroughput: Number(args.network.downloadThroughput ?? -1),
            uploadThroughput: Number(args.network.uploadThroughput ?? -1),
          };
          await this._cdp(tabId, 'Network.emulateNetworkConditions', net);
          next.network = net;
        }

        if (typeof args.cpuThrottlingRate === 'number') {
          const rate = Math.max(1, Number(args.cpuThrottlingRate));
          await this._cdp(tabId, 'Emulation.setCPUThrottlingRate', { rate });
          if (rate > 1) next.cpuThrottlingRate = rate;
          else delete next.cpuThrottlingRate;
        }

        if (Object.keys(next).length === 0) {
          this.emulationByTab.delete(tabId);
        } else {
          this.emulationByTab.set(tabId, next);
        }

        return { tabId, reset: false, active: this.emulationByTab.get(tabId) || null };
      }

      case 'browser_mock_network': {
        const action = String(args.action || 'list');
        if (action === 'list') {
          const list = this.mocksByTab.get(tabId) || [];
          return {
            tabId,
            rules: list.map(e => ({
              id: e.rule.id,
              urlPattern: e.rule.urlPattern,
              method: e.rule.method || null,
              status: e.rule.status,
              failReason: e.rule.failReason || null,
              times: e.rule.times ?? null,
              hits: e.hits,
            })),
          };
        }

        if (action === 'add') {
          await this.ensureAttached(tabId);
          const incoming = Array.isArray(args.rules) ? args.rules : [];
          if (incoming.length === 0) {
            return { __error: { code: 'bad_request', message: 'browser_mock_network add requires at least one rule.' } };
          }
          let list = this.mocksByTab.get(tabId);
          if (!list) {
            list = [];
            this.mocksByTab.set(tabId, list);
          }
          const existingIds = new Set(list.map(e => e.rule.id));
          const added = new Set(incoming.map(r => String(r?.id || '')).filter(id => id && !existingIds.has(id)));
          const unnamed = incoming.filter(r => !r?.id).length;
          if (list.length + added.size + unnamed > MAX_MOCK_RULES_PER_TAB) {
            return {
              __error: {
                code: 'bad_request',
                message: `At most ${MAX_MOCK_RULES_PER_TAB} mock rules per tab (${list.length} active). Clear some first.`,
              },
            };
          }
          for (const rawRule of incoming) {
            const rule = {
              id: String(rawRule.id || `rule-${list.length + 1}`),
              urlPattern: String(rawRule.urlPattern || '*'),
              method: rawRule.method ? String(rawRule.method).toUpperCase() : undefined,
              status: typeof rawRule.status === 'number' ? rawRule.status : 200,
              headers: rawRule.headers && typeof rawRule.headers === 'object' ? { ...rawRule.headers } : {},
              body: typeof rawRule.body === 'string' ? rawRule.body : '',
              bodyEncoding: rawRule.bodyEncoding === 'base64' ? 'base64' : 'utf8',
              delayMs: typeof rawRule.delayMs === 'number' ? rawRule.delayMs : undefined,
              failReason: rawRule.failReason ? String(rawRule.failReason) : undefined,
              times: typeof rawRule.times === 'number' ? rawRule.times : undefined,
            };
            const existingIdx = list.findIndex(e => e.rule.id === rule.id);
            if (existingIdx >= 0) {
              list[existingIdx] = { rule, hits: 0 };
            } else {
              list.push({ rule, hits: 0 });
            }
          }
          await this._syncFetchEnable(tabId);
          return {
            tabId,
            added: incoming.length,
            totalRules: list.length,
            rules: list.map(e => ({
              id: e.rule.id,
              urlPattern: e.rule.urlPattern,
              method: e.rule.method || null,
              status: e.rule.status,
              failReason: e.rule.failReason || null,
              times: e.rule.times ?? null,
              hits: e.hits,
            })),
          };
        }

        if (action === 'clear') {
          const ruleIds = Array.isArray(args.ruleIds) ? args.ruleIds.map(String) : [];
          if (ruleIds.length > 0) {
            const list = this.mocksByTab.get(tabId) || [];
            const idSet = new Set(ruleIds);
            const remaining = list.filter(e => !idSet.has(e.rule.id));
            const cleared = list.length - remaining.length;
            if (remaining.length === 0) {
              await this._clearMocks(tabId);
            } else {
              this.mocksByTab.set(tabId, remaining);
              if (this.attached.has(tabId)) await this._syncFetchEnable(tabId);
            }
            return { tabId, cleared, remainingRules: remaining.length };
          }
          const cleared = await this._clearMocks(tabId);
          return { tabId, cleared, remainingRules: 0 };
        }

        return { __error: { code: 'bad_request', message: `Unsupported mock action: ${action}` } };
      }

      case 'browser_perf_trace': {
        const action = String(args.action || '');
        if (action === 'start') {
          if (this.tracesByTab.has(tabId)) {
            return {
              __error: { code: 'bad_request', message: `A performance trace is already running on tab ${tabId}. Stop it first.` },
            };
          }
          await this.ensureAttached(tabId);

          let scriptIdentifier = null;
          if (args.reload) {
            try {
              const added = await this._cdp(tabId, 'Page.addScriptToEvaluateOnNewDocument', {
                source: VITALS_INSTALL_SOURCE,
              });
              scriptIdentifier = added?.identifier || null;
            } catch {
              // optional
            }
          }
          await this._cdp(tabId, 'Runtime.evaluate', {
            expression: VITALS_INSTALL_SOURCE,
            returnByValue: true,
          }).catch(() => {});

          let resolveComplete;
          let rejectComplete;
          const completePromise = new Promise((resolve, reject) => {
            resolveComplete = resolve;
            rejectComplete = reject;
          });
          // Prevent unhandled rejection if aborted before stop is called.
          completePromise.catch(() => {});

          let engine = 'tracing';
          try {
            await this._cdp(tabId, 'Tracing.start', {
              transferMode: 'ReturnAsStream',
              traceConfig: {
                includedCategories: [
                  'devtools.timeline',
                  'disabled-by-default-devtools.timeline',
                  'disabled-by-default-devtools.timeline.frame',
                  'v8.execute',
                  'loading',
                  'blink.user_timing',
                  'latencyInfo',
                ],
              },
            });
          } catch {
            engine = 'observer';
          }

          const startedAt = Date.now();
          this.tracesByTab.set(tabId, {
            startedAt,
            engine,
            scriptIdentifier,
            events: [],
            streamHandle: null,
            dataLossOccurred: false,
            completePromise,
            resolveComplete,
            rejectComplete,
          });

          if (args.reload) {
            await this._cdp(tabId, 'Page.reload', { ignoreCache: false }).catch(() => {});
            await this._waitForTabLoad(tabId, 'load');
          }

          return {
            tabId,
            tracing: true,
            engine,
            startedAt: new Date(startedAt).toISOString(),
            reloaded: Boolean(args.reload),
          };
        }

        if (action === 'stop') {
          const trace = this.tracesByTab.get(tabId);
          if (!trace) {
            return {
              __error: { code: 'bad_request', message: `No active performance trace on tab ${tabId}. Start one first.` },
            };
          }
          const durationMs = Math.max(0, Date.now() - trace.startedAt);
          const { vitals, longTasks } = await this._collectVitalsAndLongTasks(tabId);

          if (trace.scriptIdentifier) {
            await this._cdp(tabId, 'Page.removeScriptToEvaluateOnNewDocument', {
              identifier: trace.scriptIdentifier,
            }).catch(() => {});
          }

          if (trace.engine === 'observer') {
            this.tracesByTab.delete(tabId);
            return {
              tabId,
              durationMs,
              engine: 'observer',
              vitals,
              longTasks,
            };
          }

          const chunkBytes = Math.max(4096, Number(stream?.chunkBytes) || DEFAULT_CHUNK_BYTES);
          const maxBytes = Math.max(chunkBytes, Number(stream?.maxBytes) || DEFAULT_MAX_STREAM_BYTES);

          let timer = null;
          try {
            const timeoutPromise = new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Tracing.tracingComplete timed out.')), 15000);
            });
            await this._cdp(tabId, 'Tracing.end');
            await Promise.race([trace.completePromise, timeoutPromise]);
          } finally {
            if (timer) clearTimeout(timer);
            this.tracesByTab.delete(tabId);
          }

          if (trace.streamHandle) {
            let seq = 0;
            let totalBytes = 0;
            let overflow = false;
            try {
              const readSize = Math.min(chunkBytes, 512 * 1024);
              while (true) {
                const res = await this._cdp(tabId, 'IO.read', { handle: trace.streamHandle, size: readSize });
                const data = typeof res?.data === 'string' ? res.data : '';
                if (data.length > 0) {
                  const encoding = res?.base64Encoded ? 'base64' : 'utf8';
                  const chunkSize =
                    encoding === 'base64' ? Math.floor((data.length * 3) / 4) : byteLengthUtf8(data);
                  totalBytes += chunkSize;
                  if (totalBytes > maxBytes) {
                    overflow = true;
                    break;
                  }
                  emitChunk({
                    type: 'chunk',
                    id: msgId,
                    seq,
                    encoding,
                    data,
                  });
                  seq += 1;
                }
                if (res?.eof) break;
              }
            } finally {
              await this._cdp(tabId, 'IO.close', { handle: trace.streamHandle }).catch(() => {});
            }

            if (overflow) {
              return {
                __error: {
                  code: 'artifact_too_large',
                  message: `Performance trace exceeded ${maxBytes} bytes limit.`,
                },
              };
            }

            return attachStreamMeta(
              {
                tabId,
                durationMs,
                engine: 'tracing',
                vitals,
                longTasks,
                dataLossOccurred: trace.dataLossOccurred,
              },
              { streamed: true, totalBytes, chunks: seq },
            );
          }

          // Fallback when Tracing.dataCollected events arrived without an IO stream handle
          const rawJson = JSON.stringify({ traceEvents: trace.events });
          const streamed = this._streamUtf8String(msgId, rawJson, chunkBytes, maxBytes, emitChunk);
          if (streamed.overflow) {
            return {
              __error: {
                code: 'artifact_too_large',
                message: `Performance trace exceeded ${maxBytes} bytes limit.`,
              },
            };
          }
          return attachStreamMeta(
            {
              tabId,
              durationMs,
              engine: 'tracing',
              vitals,
              longTasks,
            },
            { streamed: true, totalBytes: streamed.totalBytes, chunks: streamed.chunks },
          );
        }

        return { __error: { code: 'bad_request', message: `browser_perf_trace requires action "start" or "stop".` } };
      }

      case 'browser_lighthouse': {
        await this.ensureAttached(tabId);
        const categories = Array.isArray(args.categories) ? args.categories : undefined;
        return runCdpAudit({
          tabId,
          categories,
          evalFn: (tid, fn, arg) => this._eval(tid, fn, arg),
          cdpFn: (tid, method, params) => this._cdp(tid, method, params),
          consoleEntries: this.consoleByTab.get(tabId) || [],
          networkEntries: this.networkByTab.get(tabId) || [],
        });
      }

      case 'browser_heapsnapshot': {
        await this.ensureAttached(tabId);
        const chunkBytes = Math.max(4096, Number(stream?.chunkBytes) || DEFAULT_CHUNK_BYTES);
        const maxBytes = Math.max(chunkBytes, Number(stream?.maxBytes) || DEFAULT_MAX_STREAM_BYTES);
        const perfMap = await this._getPerformanceMetrics(tabId);
        const jsHeapUsedBytes =
          typeof perfMap.JSHeapUsedSize === 'number' ? Math.round(perfMap.JSHeapUsedSize) : undefined;
        const jsHeapTotalBytes =
          typeof perfMap.JSHeapTotalSize === 'number' ? Math.round(perfMap.JSHeapTotalSize) : undefined;

        // First attempt real V8 HeapProfiler.takeHeapSnapshot (works when exposed by Chromium/mocks).
        let seq = 0;
        let totalBytes = 0;
        let overflow = false;
        let buffer = '';
        const flush = () => {
          if (!buffer || overflow) return;
          const bytes = byteLengthUtf8(buffer);
          totalBytes += bytes;
          if (totalBytes > maxBytes) {
            overflow = true;
            buffer = '';
            return;
          }
          emitChunk({
            type: 'chunk',
            id: msgId,
            seq,
            encoding: 'utf8',
            data: buffer,
          });
          seq += 1;
          buffer = '';
        };

        this.heapListeners.set(tabId, chunk => {
          if (overflow) return;
          buffer += chunk;
          if (buffer.length >= chunkBytes) {
            flush();
          }
        });

        let heapProfilerUnavailable = false;
        try {
          await this._cdp(tabId, 'HeapProfiler.enable');
          await this._cdp(tabId, 'HeapProfiler.takeHeapSnapshot', { reportProgress: false });
          flush();
          await this._cdp(tabId, 'HeapProfiler.disable').catch(() => {});
        } catch (err) {
          const msgText = err instanceof Error ? err.message : String(err);
          if (/-32601|wasn't found|-32000|not allowed/i.test(msgText) && seq === 0) {
            heapProfilerUnavailable = true;
          } else {
            throw err;
          }
        } finally {
          this.heapListeners.delete(tabId);
        }

        if (!heapProfilerUnavailable) {
          if (overflow) {
            return {
              __error: {
                code: 'artifact_too_large',
                message: `Heap snapshot exceeded ${maxBytes} bytes limit.`,
              },
            };
          }
          return attachStreamMeta(
            {
              tabId,
              engine: 'heap-profiler',
              ...(jsHeapUsedBytes !== undefined ? { jsHeapUsedBytes } : {}),
              ...(jsHeapTotalBytes !== undefined ? { jsHeapTotalBytes } : {}),
            },
            { streamed: true, totalBytes, chunks: seq },
          );
        }

        // Chrome's chrome.debugger restricts V8 HeapProfiler for extensions (-32601).
        // Fall back to live Performance.getMetrics + Runtime.queryObjects constructor census,
        // streamed as a structured JSON artifact so Reference-over-Value stays intact.
        const summaryDoc = await this._collectQueryObjectsHeapSummary(tabId, perfMap);
        const rawJson = JSON.stringify(summaryDoc, null, 2);
        const streamed = this._streamUtf8String(msgId, rawJson, chunkBytes, maxBytes, emitChunk);
        if (streamed.overflow) {
          return {
            __error: {
              code: 'artifact_too_large',
              message: `Heap summary exceeded ${maxBytes} bytes limit.`,
            },
          };
        }
        return attachStreamMeta(
          {
            tabId,
            engine: 'performance-query',
            ...(jsHeapUsedBytes !== undefined ? { jsHeapUsedBytes } : {}),
            ...(jsHeapTotalBytes !== undefined ? { jsHeapTotalBytes } : {}),
            metrics: summaryDoc.metrics,
            topConstructors: summaryDoc.constructors.slice(0, 15),
          },
          { streamed: true, totalBytes: streamed.totalBytes, chunks: streamed.chunks },
        );
      }

      default:
        return { __error: { code: 'bad_request', message: `Unsupported browser tool: ${tool}` } };
    }
  }
}
