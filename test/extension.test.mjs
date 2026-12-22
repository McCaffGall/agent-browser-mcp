import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { redactHeaders, redactText, redactUrl } from '../extension/lib/redaction.js';
import { TabGroupManager } from '../extension/lib/tab-groups.js';
import { CdpController, matchUrlGlob } from '../extension/lib/cdp-actions.js';

const EXT_DIR = fileURLToPath(new URL('../extension/', import.meta.url));

function createMockChrome() {
  let nextTabId = 100;
  let nextGroupId = 50;
  const tabs = new Map();
  const groups = new Map();
  const storageSession = new Map();
  const calls = [];
  const attached = new Set();
  const onEventListeners = [];
  const onDetachListeners = [];

  let cdpHandler = null;
  const chromeApi = {
    runtime: {
      id: 'ext-test-id-1234',
      getManifest: () => ({ version: '0.3.0' }),
      reload: () => { calls.push({ api: 'runtime.reload', args: null }); },
    },
    management: {
      async getSelf() { return { id: 'ext-test-id-1234', installType: 'development' }; },
    },
    storage: {
      session: {
        async get(key) { return { [key]: storageSession.get(key) }; },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) storageSession.set(k, v);
        },
      },
    },
    windows: {
      async getAll() { return [{ id: 1, focused: true, type: 'normal' }]; },
      async create(opts) { calls.push({ api: 'windows.create', args: opts }); return { id: 2 }; },
      async update(id, opts) { calls.push({ api: 'windows.update', args: { id, opts } }); },
    },
    tabs: {
      async create(opts) {
        calls.push({ api: 'tabs.create', args: opts });
        const id = ++nextTabId;
        const tab = { id, windowId: opts.windowId ?? 1, groupId: -1, url: opts.url || 'about:blank', title: 'Mock Tab', status: 'complete', active: Boolean(opts.active) };
        tabs.set(id, tab);
        return tab;
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} missing`);
        return t;
      },
      async query(q) {
        return [...tabs.values()].filter(t => (q.groupId !== undefined ? t.groupId === q.groupId : true));
      },
      async group(opts) {
        const gid = opts.groupId ?? ++nextGroupId;
        if (!groups.has(gid)) groups.set(gid, { id: gid, windowId: opts.createProperties?.windowId ?? 1, title: '', color: 'grey' });
        for (const tid of opts.tabIds) {
          const t = tabs.get(tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      async update(id, opts) {
        calls.push({ api: 'tabs.update', args: { id, opts } });
        const t = tabs.get(id);
        if (t && opts && typeof opts === 'object') Object.assign(t, opts);
        return t;
      },
      async remove(ids) {
        const arr = Array.isArray(ids) ? ids : [ids];
        for (const id of arr) tabs.delete(id);
      },
    },
    tabGroups: {
      async get(id) {
        const g = groups.get(id);
        if (!g) throw new Error(`Group ${id} missing`);
        return g;
      },
      async update(id, opts) {
        const g = groups.get(id);
        if (g) Object.assign(g, opts);
        return g;
      },
    },
    debugger: {
      onEvent: { addListener: (fn) => onEventListeners.push(fn) },
      onDetach: { addListener: (fn) => onDetachListeners.push(fn) },
      async attach({ tabId }) {
        attached.add(tabId);
        calls.push({ api: 'debugger.attach', args: tabId });
      },
      async detach({ tabId }) {
        attached.delete(tabId);
        calls.push({ api: 'debugger.detach', args: tabId });
      },
      async sendCommand({ tabId }, method, params) {
        calls.push({ api: `cdp:${method}`, args: { tabId, params } });
        if (cdpHandler) {
          const handled = await cdpHandler(tabId, method, params);
          if (handled !== undefined) return handled;
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
        if (method === 'Page.captureScreenshot') return { data: 'iVBORw0KGgo=' };
        if (method === 'Runtime.evaluate') return { result: { value: { found: true, x: 50, y: 25, title: 'T', url: 'https://x.test', text: 'hi', elements: [] } } };
        return {};
      },
    },
    _tabs: tabs,
    _attached: attached,
    _calls: calls,
    get _cdpHandler() { return cdpHandler; },
    set _cdpHandler(fn) { cdpHandler = fn; },
    _emitDebuggerEvent: (tabId, method, params) => {
      for (const fn of onEventListeners) fn({ tabId }, method, params);
    },
    _emitDebuggerDetach: (tabId) => {
      for (const fn of onDetachListeners) fn({ tabId });
    },
  };
  return chromeApi;
}

test('MV3 manifest, PNG icons (16/32/48/128), and strict no-inline-script popup integrity', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('tabGroups'));
  assert.ok(manifest.permissions.includes('debugger'));
  for (const iconMap of [manifest.icons, manifest.action?.default_icon]) {
    assert.ok(iconMap && typeof iconMap === 'object');
    for (const size of ['16', '32', '48', '128']) {
      const rel = (iconMap)[size];
      assert.ok(rel, `Missing ${size}px icon`);
      const buf = fs.readFileSync(path.join(EXT_DIR, rel));
      assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47');
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      assert.equal(w, Number(size));
      assert.equal(h, Number(size));
    }
  }
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
  assert.doesNotMatch(popupHtml, /onclick=|onload=/i);
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
});

test('TabGroupManager creates background tabs (active: false), never steals focus, and revokes on drag-out', async () => {
  const chromeApi = createMockChrome();
  const revoked = [];
  const mgr = new TabGroupManager(chromeApi, {
    onRevokeTab: async (tabId) => { revoked.push(tabId); },
  });

  const opened = await mgr.openTab({
    ownerKey: 'task-1::claude',
    sessionId: 'task-1',
    seat: 'claude',
    groupTitle: 'Agent · task-1 · claude',
    groupColor: 'orange',
    url: 'https://example.com',
  });

  const createCall = chromeApi._calls.find(c => c.api === 'tabs.create');
  assert.equal((createCall.args).active, false);
  assert.equal(chromeApi._calls.some(c => c.api === 'windows.update' || c.api === 'tabs.update'), false);

  assert.equal((await mgr.assertTabAccess('task-1::claude', opened.tabId)).ok, true);

  // Simulate owner dragging the tab out of the group
  const tab = chromeApi._tabs.get(opened.tabId);
  tab.groupId = -1;
  await mgr.handleTabUpdated(opened.tabId, {}, tab);

  assert.ok(revoked.includes(opened.tabId));
  assert.equal((await mgr.assertTabAccess('task-1::claude', opened.tabId)).ok, false);
});

test('CdpController dispatches CDP clicks/typing without OS input and preserves owner-shared tabs on stop', async () => {
  const chromeApi = createMockChrome();
  const mgr = new TabGroupManager(chromeApi, {
    onRevokeTab: async (tabId) => { await cdp.detachTab(tabId); },
  });
  const cdp = new CdpController(chromeApi, mgr);

  const opened = await cdp.execute({
    ownerKey: 'task-2::codex',
    sessionId: 'task-2',
    seat: 'codex',
    groupTitle: 'Agent · task-2 · codex',
    groupColor: 'green',
    tool: 'browser_tab_open',
    args: { url: 'https://example.com' },
  });

  await cdp.execute({
    ownerKey: 'task-2::codex',
    sessionId: 'task-2',
    seat: 'codex',
    groupTitle: 'Agent · task-2 · codex',
    groupColor: 'green',
    tool: 'browser_click',
    args: { tabId: opened.tabId, ref: 'e1' },
  });
  assert.ok(chromeApi._calls.some(c => c.api === 'cdp:Input.dispatchMouseEvent'));

  const typed = await cdp.execute({
    ownerKey: 'task-2::codex',
    sessionId: 'task-2',
    seat: 'codex',
    groupTitle: 'Agent · task-2 · codex',
    groupColor: 'green',
    tool: 'browser_type',
    args: { tabId: opened.tabId, ref: 'e1', text: 'super-secret-value' },
  });
  assert.equal(typed.typedLength, 18);
  assert.doesNotMatch(JSON.stringify(typed), /super-secret-value/);

  // Console & network redaction
  chromeApi._emitDebuggerEvent(opened.tabId, 'Network.requestWillBeSent', {
    requestId: 'r1',
    request: {
      method: 'GET',
      url: 'https://example.com/cb?token=secret123&ok=1',
      headers: { Authorization: 'Bearer abcdef', Cookie: 'sid=1', Accept: 'application/json' },
    },
  });
  const net = await cdp.execute({
    ownerKey: 'task-2::codex',
    sessionId: 'task-2',
    seat: 'codex',
    groupTitle: 'Agent · task-2 · codex',
    groupColor: 'green',
    tool: 'browser_network',
    args: { tabId: opened.tabId },
  });
  assert.doesNotMatch(JSON.stringify(net), /secret123|abcdef|sid=1/);

  // Share owner's own tab, then close group: owner's tab must remain open!
  const ownerTab = await chromeApi.tabs.create({ windowId: 1, url: 'https://owner.example', active: true });
  await mgr.shareTab('task-2::codex', ownerTab.id);
  await mgr.stopGroup('task-2::codex', true);
  assert.ok(chromeApi._tabs.has(ownerTab.id), 'owner-shared tab must NOT be closed');
  assert.equal(chromeApi._tabs.has(opened.tabId), false, 'agent-created tab is closed');
});

test('extension redaction helpers scrub headers, query tokens, and bearer strings', () => {
  assert.equal(redactHeaders({ Authorization: 'Bearer xyz', Accept: '*/*' }).Authorization, '[redacted]');
  assert.match(redactUrl('https://a.test/path?code=123&page=2'), /code=%5Bredacted%5D/);
  assert.equal(redactText('Bearer tok_12345'), 'Bearer [redacted]');
});

test('browser_emulate applies overrides, re-applies on debugger re-attach, resets, and cleans up on close/kill/disconnect', async () => {
  const chromeApi = createMockChrome();
  let cdp;
  const mgr = new TabGroupManager(chromeApi, {
    onRevokeTab: async (tabId) => { await cdp.detachTab(tabId); },
  });
  cdp = new CdpController(chromeApi, mgr);

  const opened = await cdp.execute({
    ownerKey: 'task-e::agy',
    sessionId: 'task-e',
    seat: 'agy',
    groupTitle: 'Agent · task-e · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://example.com' },
  });

  const applied = await cdp.execute({
    ownerKey: 'task-e::agy',
    tool: 'browser_emulate',
    args: {
      tabId: opened.tabId,
      viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, hasTouch: true },
      userAgent: 'TestUA/1.0',
      geolocation: { latitude: 37.77, longitude: -122.42, accuracy: 20 },
      network: { offline: false, latency: 150, downloadThroughput: 150000, uploadThroughput: 75000 },
      cpuThrottlingRate: 4,
    },
  });
  assert.equal(applied.reset, false);
  assert.equal(applied.active.viewport.width, 390);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setDeviceMetricsOverride' && c.args.params.width === 390));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setTouchEmulationEnabled' && c.args.params.enabled === true));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setUserAgentOverride' && c.args.params.userAgent === 'TestUA/1.0'));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setGeolocationOverride'));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Network.emulateNetworkConditions' && c.args.params.latency === 150));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setCPUThrottlingRate' && c.args.params.rate === 4));

  // Simulate transient debugger detach -> ensureAttached re-applies emulation
  const countBefore = chromeApi._calls.filter((c) => c.api === 'cdp:Emulation.setDeviceMetricsOverride').length;
  chromeApi._emitDebuggerDetach(opened.tabId);
  await cdp.ensureAttached(opened.tabId);
  const countAfter = chromeApi._calls.filter((c) => c.api === 'cdp:Emulation.setDeviceMetricsOverride').length;
  assert.equal(countAfter, countBefore + 1, 'emulation should be re-applied on re-attach');

  // Disconnect cleanup clears emulation overrides
  await cdp.cleanupAllTransient();
  assert.deepEqual(cdp.getDiagnosticsState().emulatedTabs, []);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.clearDeviceMetricsOverride'));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Emulation.setCPUThrottlingRate' && c.args.params.rate === 1));

  // Re-apply then verify reset: true clears everything
  await cdp.execute({
    ownerKey: 'task-e::agy',
    tool: 'browser_emulate',
    args: { tabId: opened.tabId, cpuThrottlingRate: 6 },
  });
  const reset = await cdp.execute({
    ownerKey: 'task-e::agy',
    tool: 'browser_emulate',
    args: { tabId: opened.tabId, reset: true },
  });
  assert.equal(reset.reset, true);
  assert.equal(reset.active, null);
  assert.deepEqual(cdp.getDiagnosticsState().emulatedTabs, []);
});

test('browser_mock_network intercepts, fulfills UTF-8 / fails requests, respects times, and cleans up on close/kill/disconnect', async () => {
  const chromeApi = createMockChrome();
  let cdp;
  const mgr = new TabGroupManager(chromeApi, {
    onRevokeTab: async (tabId) => { await cdp.detachTab(tabId); },
  });
  cdp = new CdpController(chromeApi, mgr);

  const opened = await cdp.execute({
    ownerKey: 'task-m::agy',
    sessionId: 'task-m',
    seat: 'agy',
    groupTitle: 'Agent · task-m · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://app.test' },
  });

  const added = await cdp.execute({
    ownerKey: 'task-m::agy',
    tool: 'browser_mock_network',
    args: {
      tabId: opened.tabId,
      action: 'add',
      rules: [
        {
          id: 'r-ok',
          urlPattern: '*api/items*',
          method: 'GET',
          status: 201,
          headers: { 'content-type': 'application/json' },
          body: '{"msg":"café ✓"}',
          bodyEncoding: 'utf8',
          times: 1,
        },
        {
          id: 'r-fail',
          urlPattern: '*api/down*',
          status: 500,
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
          failReason: 'ConnectionRefused',
        },
      ],
    },
  });
  assert.equal(added.totalRules, 2);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Fetch.enable'));

  // Trigger matching UTF-8 GET request
  chromeApi._emitDebuggerEvent(opened.tabId, 'Fetch.requestPaused', {
    requestId: 'req-1',
    resourceType: 'Fetch',
    request: { url: 'https://app.test/api/items?page=1', method: 'GET' },
  });
  // Trigger matching fail request
  chromeApi._emitDebuggerEvent(opened.tabId, 'Fetch.requestPaused', {
    requestId: 'req-2',
    resourceType: 'XHR',
    request: { url: 'https://app.test/api/down', method: 'POST' },
  });
  // Trigger unmatched request (must continue!)
  chromeApi._emitDebuggerEvent(opened.tabId, 'Fetch.requestPaused', {
    requestId: 'req-3',
    resourceType: 'Fetch',
    request: { url: 'https://app.test/api/items', method: 'POST' },
  });
  // A page load matching a rule is never mocked: only XHR/fetch are.
  chromeApi._emitDebuggerEvent(opened.tabId, 'Fetch.requestPaused', {
    requestId: 'req-doc',
    resourceType: 'Document',
    request: { url: 'https://app.test/api/items?page=2', method: 'GET' },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Fetch.continueRequest' && c.args.params.requestId === 'req-doc'), 'non-XHR/fetch requests always continue');

  const fulfill = chromeApi._calls.find((c) => c.api === 'cdp:Fetch.fulfillRequest' && c.args.params.requestId === 'req-1');
  assert.ok(fulfill, 'expected Fetch.fulfillRequest for matching rule');
  assert.equal(fulfill.args.params.responseCode, 201);
  assert.equal(Buffer.from(fulfill.args.params.body, 'base64').toString('utf8'), '{"msg":"café ✓"}');

  const failed = chromeApi._calls.find((c) => c.api === 'cdp:Fetch.failRequest' && c.args.params.requestId === 'req-2');
  assert.ok(failed, 'expected Fetch.failRequest');
  assert.equal(failed.args.params.errorReason, 'ConnectionRefused');

  const cont = chromeApi._calls.find((c) => c.api === 'cdp:Fetch.continueRequest' && c.args.params.requestId === 'req-3');
  assert.ok(cont, 'unmatched request must call Fetch.continueRequest');

  // Exhausted times: 1 rule must not match a second time
  chromeApi._emitDebuggerEvent(opened.tabId, 'Fetch.requestPaused', {
    requestId: 'req-4',
    resourceType: 'Fetch',
    request: { url: 'https://app.test/api/items', method: 'GET' },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Fetch.continueRequest' && c.args.params.requestId === 'req-4'));

  // Group stop / Kill Switch must disable Fetch and clear rules
  await mgr.killAll(false);
  assert.deepEqual(cdp.getDiagnosticsState().mockedTabs, []);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Fetch.disable'));
});

test('browser_perf_trace streams IO chunks on tracing engine and falls back to observer when Tracing is unavailable', async () => {
  const chromeApi = createMockChrome();
  const chunks = [];
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr, { onChunk: (f) => chunks.push(f) });

  const opened = await cdp.execute({
    ownerKey: 'task-p::agy',
    sessionId: 'task-p',
    seat: 'agy',
    groupTitle: 'Agent · task-p · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://perf.test' },
  });

  let ioReads = 0;
  chromeApi._cdpHandler = async (tabId, method) => {
    if (method === 'Tracing.end') {
      queueMicrotask(() => {
        chromeApi._emitDebuggerEvent(tabId, 'Tracing.tracingComplete', { stream: 'stream-1', dataLossOccurred: false });
      });
      return {};
    }
    if (method === 'IO.read') {
      ioReads++;
      return ioReads === 1
        ? { data: '{"traceEvents":[{"name":"RunTask","dur":60000}', eof: false, base64Encoded: false }
        : { data: ']}', eof: true, base64Encoded: false };
    }
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            vitals: { lcpMs: 1200, cls: 0.02, inpMs: 40, fcpMs: 600, ttfbMs: 120, longTaskCount: 1, totalBlockingTimeMs: 10 },
            longTasks: [{ startTimeMs: 500, durationMs: 60, name: 'self' }],
          },
        },
      };
    }
    return undefined;
  };

  const started = await cdp.execute({
    id: 'msg-t1',
    ownerKey: 'task-p::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'start' },
  });
  assert.equal(started.engine, 'tracing');

  const stopped = await cdp.execute({
    id: 'msg-t2',
    ownerKey: 'task-p::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'stop' },
    stream: { maxBytes: 1024 * 1024, chunkBytes: 4096 },
  });
  assert.equal(stopped.engine, 'tracing');
  assert.equal(stopped.vitals.lcpMs, 1200);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].id, 'msg-t2');
  assert.equal(chunks[0].seq, 0);
  assert.equal(chunks[1].seq, 1);
  assert.equal((stopped).__streamMeta.streamed, true);
  assert.equal((stopped).__streamMeta.chunks, 2);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:IO.close'));

  // Observer fallback when Tracing.start fails
  chunks.length = 0;
  chromeApi._cdpHandler = async (_tabId, method) => {
    if (method === 'Tracing.start') throw new Error('Tracing not available');
    if (method === 'Runtime.evaluate') {
      return { result: { value: { vitals: { lcpMs: 900, cls: 0.01, longTaskCount: 0, totalBlockingTimeMs: 0 }, longTasks: [] } } };
    }
    return undefined;
  };
  const s2 = await cdp.execute({
    id: 'msg-t3',
    ownerKey: 'task-p::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'start' },
  });
  assert.equal(s2.engine, 'observer');
  const stop2 = await cdp.execute({
    id: 'msg-t4',
    ownerKey: 'task-p::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'stop' },
  });
  assert.equal(stop2.engine, 'observer');
  assert.equal(chunks.length, 0);
  assert.equal((stop2).__streamMeta, undefined);
});

test('browser_lighthouse gathers raw AuditChecks across requested categories with redaction', async () => {
  const chromeApi = createMockChrome();
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr);

  const opened = await cdp.execute({
    ownerKey: 'task-a::agy',
    sessionId: 'task-a',
    seat: 'agy',
    groupTitle: 'Agent · task-a · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://audit.test' },
  });

  chromeApi._cdpHandler = async (_tabId, method) => {
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            url: 'https://audit.test/?token=secret999',
            protocol: 'https:',
            hostname: 'audit.test',
            title: 'Audit Page',
            htmlLang: 'en',
            metaDesc: '',
            metaViewport: 'width=device-width, initial-scale=1',
            metaRobots: '',
            canonical: 'https://audit.test/',
            hasDoctype: true,
            charset: 'UTF-8',
            domNodes: 120,
            missingAlt: ['img.hero'],
            unsizedImages: [],
            unnamedButtons: [],
            unnamedLinks: [],
            unsafeBlankLinks: [],
            unlabeledInputs: [],
            h1Count: 1,
            headingSkips: [],
            hasMainLandmark: true,
            duplicateIds: [],
            renderBlockingScripts: [],
            mixedContent: [],
            timing: { ttfbMs: 200, fcpMs: 500, lcpMs: 900, cls: 0.01, domContentLoadedMs: 400, loadMs: 1100 },
          },
        },
      };
    }
    if (method === 'Accessibility.getFullAXTree') return { nodes: [{ role: { value: 'main' } }] };
    if (method === 'Performance.getMetrics') return { metrics: [{ name: 'Nodes', value: 120 }, { name: 'JSHeapUsedSize', value: 4096 }] };
    return undefined;
  };

  const res = await cdp.execute({
    ownerKey: 'task-a::agy',
    tool: 'browser_lighthouse',
    args: { tabId: opened.tabId, categories: ['accessibility', 'seo'] },
  });
  assert.equal(res.engine, 'cdp-audit');
  assert.doesNotMatch(res.url, /secret999/);
  assert.ok(res.checks.every((c) => c.category === 'accessibility' || c.category === 'seo'));
  const imgAlt = res.checks.find((c) => c.id === 'image-alt');
  assert.equal(imgAlt.pass, false);
  assert.deepEqual(imgAlt.items, ['img.hero']);
  const metaDesc = res.checks.find((c) => c.id === 'meta-description');
  assert.equal(metaDesc.pass, false);
  assert.equal(res.metrics.jsHeapUsedBytes, 4096);
});

test('browser_heapsnapshot streams V8 HeapProfiler chunks when available and falls back to performance-query on -32601', async () => {
  const chromeApi = createMockChrome();
  const chunks = [];
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr, { onChunk: (f) => chunks.push(f) });

  const opened = await cdp.execute({
    ownerKey: 'task-h::agy',
    sessionId: 'task-h',
    seat: 'agy',
    groupTitle: 'Agent · task-h · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://heap.test' },
  });

  // Case 1: HeapProfiler available
  chromeApi._cdpHandler = async (tabId, method) => {
    if (method === 'Performance.getMetrics') return { metrics: [{ name: 'JSHeapUsedSize', value: 1234567 }] };
    if (method === 'HeapProfiler.takeHeapSnapshot') {
      chromeApi._emitDebuggerEvent(tabId, 'HeapProfiler.addHeapSnapshotChunk', { chunk: '{"snapshot":{"meta":{}},' });
      chromeApi._emitDebuggerEvent(tabId, 'HeapProfiler.addHeapSnapshotChunk', { chunk: '"nodes":[]}' });
      return {};
    }
    return undefined;
  };
  const h1 = await cdp.execute({
    id: 'msg-h1',
    ownerKey: 'task-h::agy',
    tool: 'browser_heapsnapshot',
    args: { tabId: opened.tabId },
    stream: { maxBytes: 1024 * 1024, chunkBytes: 4096 },
  });
  assert.equal(h1.engine, 'heap-profiler');
  assert.equal(h1.jsHeapUsedBytes, 1234567);
  assert.equal((h1).__streamMeta.streamed, true);
  assert.equal(chunks.map(c => c.data).join(''), '{"snapshot":{"meta":{}},"nodes":[]}');

  // Case 2: Real Chrome chrome.debugger restriction (-32601) -> performance-query fallback
  chunks.length = 0;
  chromeApi._cdpHandler = async (_tabId, method, params) => {
    if (method === 'Performance.getMetrics') {
      return { metrics: [{ name: 'JSHeapUsedSize', value: 999000 }, { name: 'Nodes', value: 42 }] };
    }
    if (method === 'HeapProfiler.enable') {
      throw new Error('{"code":-32601,"message":"\'HeapProfiler.enable\' wasn\'t found"}');
    }
    if (method === 'Runtime.evaluate' && String(params?.expression || '').includes('Array.prototype')) {
      return { result: { objectId: 'proto-array' } };
    }
    if (method === 'Runtime.evaluate') {
      return { result: { value: null } };
    }
    if (method === 'Runtime.queryObjects') {
      return { objects: { objectId: 'arr-instances' } };
    }
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: 321 } };
    }
    return undefined;
  };
  const h2 = await cdp.execute({
    id: 'msg-h2',
    ownerKey: 'task-h::agy',
    tool: 'browser_heapsnapshot',
    args: { tabId: opened.tabId },
    stream: { maxBytes: 1024 * 1024, chunkBytes: 4096 },
  });
  assert.equal(h2.engine, 'performance-query');
  assert.equal(h2.jsHeapUsedBytes, 999000);
  assert.equal(h2.topConstructors[0].name, 'Array');
  assert.equal(h2.topConstructors[0].count, 321);
  assert.equal((h2).__streamMeta.streamed, true);
  assert.ok(chunks.length >= 1);
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:Runtime.releaseObject' && c.args.params.objectId === 'arr-instances'));
});

test('browser_extension_info and browser_extension_reload report diagnostics and clean up before reload', async () => {
  const chromeApi = createMockChrome();
  const scheduled = [];
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr, {
    getRecentErrors: () => [{ at: '2026-12-08T00:00:00Z', tool: 'browser_click', code: 'tool_error', message: 'not found' }],
    scheduleReload: (fn) => { scheduled.push(fn); },
  });

  const opened = await cdp.execute({
    ownerKey: 'task-x::agy',
    sessionId: 'task-x',
    seat: 'agy',
    groupTitle: 'Agent · task-x · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://info.test' },
  });
  await cdp.execute({
    ownerKey: 'task-x::agy',
    tool: 'browser_emulate',
    args: { tabId: opened.tabId, cpuThrottlingRate: 4 },
  });

  const info = await cdp.execute({ ownerKey: 'task-x::agy', tool: 'browser_extension_info', args: {} });
  assert.equal(info.extensionId, 'ext-test-id-1234');
  assert.equal(info.version, '0.3.0');
  assert.equal(info.installType, 'development');
  assert.equal(info.recentErrors.length, 1);
  assert.deepEqual(info.attachedTabs, [opened.tabId]);
  assert.deepEqual(info.emulatedTabs, [opened.tabId]);
  assert.deepEqual(info.mockedTabs, []);

  const rel = await cdp.execute({ ownerKey: 'task-x::agy', tool: 'browser_extension_reload', args: { force: false } });
  assert.equal(rel.reloading, true);
  assert.deepEqual(cdp.getDiagnosticsState().emulatedTabs, [], 'transient emulation cleaned before reload');
  assert.equal(scheduled.length, 1, 'reload should be scheduled asynchronously so WS result flushes');
  assert.equal(chromeApi._calls.some((c) => c.api === 'runtime.reload'), false);
  scheduled[0]();
  assert.equal(chromeApi._calls.some((c) => c.api === 'runtime.reload'), true);
});

test('all new tab-scoped P2 tools reject another seat tab with tab_not_owned', async () => {
  const chromeApi = createMockChrome();
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr);

  const claudeTab = await cdp.execute({
    ownerKey: 'task-own::claude',
    sessionId: 'task-own',
    seat: 'claude',
    groupTitle: 'Agent · task-own · claude',
    groupColor: 'orange',
    tool: 'browser_tab_open',
    args: { url: 'https://private.test' },
  });

  const cases = [
    { tool: 'browser_emulate', args: { tabId: claudeTab.tabId, cpuThrottlingRate: 4 } },
    { tool: 'browser_mock_network', args: { tabId: claudeTab.tabId, action: 'list' } },
    { tool: 'browser_perf_trace', args: { tabId: claudeTab.tabId, action: 'start' } },
    { tool: 'browser_lighthouse', args: { tabId: claudeTab.tabId, categories: ['seo'] } },
    { tool: 'browser_heapsnapshot', args: { tabId: claudeTab.tabId } },
  ];

  for (const tc of cases) {
    const res = await cdp.execute({
      ownerKey: 'task-own::agy',
      sessionId: 'task-own',
      seat: 'agy',
      tool: tc.tool,
      args: tc.args,
    });
    assert.equal(res.__error?.code, 'tab_not_owned', `expected tab_not_owned for ${tc.tool}`);
  }
});

test('streamed perf_trace enforces maxBytes with artifact_too_large and still closes IO stream', async () => {
  const chromeApi = createMockChrome();
  const mgr = new TabGroupManager(chromeApi);
  const cdp = new CdpController(chromeApi, mgr);

  const opened = await cdp.execute({
    ownerKey: 'task-cap::agy',
    sessionId: 'task-cap',
    seat: 'agy',
    groupTitle: 'Agent · task-cap · agy',
    groupColor: 'purple',
    tool: 'browser_tab_open',
    args: { url: 'https://big.test' },
  });

  chromeApi._cdpHandler = async (tabId, method) => {
    if (method === 'Tracing.end') {
      queueMicrotask(() => {
        chromeApi._emitDebuggerEvent(tabId, 'Tracing.tracingComplete', { stream: 'big-stream' });
      });
      return {};
    }
    if (method === 'IO.read') {
      return { data: 'x'.repeat(5000), eof: false, base64Encoded: false };
    }
    return undefined;
  };

  await cdp.execute({
    id: 'cap-1',
    ownerKey: 'task-cap::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'start' },
  });
  const stopped = await cdp.execute({
    id: 'cap-2',
    ownerKey: 'task-cap::agy',
    tool: 'browser_perf_trace',
    args: { tabId: opened.tabId, action: 'stop' },
    stream: { maxBytes: 4096, chunkBytes: 4096 },
  });
  assert.equal(stopped.__error?.code, 'artifact_too_large');
  assert.ok(chromeApi._calls.some((c) => c.api === 'cdp:IO.close' && c.args.params.handle === 'big-stream'));
});

test('matchUrlGlob is linear-time: a pathological pattern cannot hang the service worker', () => {
  assert.equal(matchUrlGlob('*://api.test/v1/*', 'https://api.test/v1/users?x=1'), true);
  assert.equal(matchUrlGlob('*://api.test/v1/*', 'https://other.test/v1/users'), false);
  assert.equal(matchUrlGlob('https://a.test/?x=1', 'https://a.test/?x=1'), true);
  const started = Date.now();
  assert.equal(matchUrlGlob('*a*a*a*a*a*a*a*a*b', 'a'.repeat(50_000)), false);
  assert.ok(Date.now() - started < 500, 'glob match must not backtrack exponentially');
});

/**
 * Fake page for browser_upload: one file input (or a button that opens a chooser for a
 * hidden one). Runtime.callFunctionOn bodies are recognized by a marker in their source.
 */
function uploadPage(chromeApi, opts = {}) {
  const state = { files: [], seen: null, dataTransfer: 0, intercept: [], tabId: 0 };
  let current = opts.trigger ? 'trigger' : 'input';
  chromeApi._cdpHandler = (tabId, method, params) => {
    state.tabId = tabId;
    if (method === 'Runtime.evaluate' && params.returnByValue === false) return { result: { type: 'object', subtype: 'node', objectId: 'obj-target' } };
    if (method === 'Runtime.evaluate' && /input\[type="file" i\]/.test(params.expression)) return { result: { value: [] } };
    if (method === 'Page.setInterceptFileChooserDialog') { state.intercept.push(params.enabled); return {}; }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && opts.chooserOpens !== false && state.intercept.at(-1)) {
      setTimeout(() => chromeApi._emitDebuggerEvent(tabId, 'Page.fileChooserOpened', { frameId: 'f', mode: opts.multiple ? 'selectMultiple' : 'selectSingle', backendNodeId: 77 }), 5);
      return {};
    }
    if (method === 'DOM.resolveNode') { assert.equal(params.backendNodeId, 77); current = 'input'; return { object: { objectId: 'obj-chooser' } }; }
    if (method === 'DOM.setFileInputFiles') {
      if (opts.setFiles === 'refused') throw new Error('Not allowed');
      const files = params.files.map((p) => ({ name: p.split('/').pop(), size: p.includes('long') ? 30 : 20, type: 'application/pdf' }));
      if (opts.setFiles === 'wrong') files.forEach((f) => { f.size = 0; });
      state.seen = files;
      state.files = opts.setFiles === 'consumed' ? [] : files;
      if (opts.setFiles === 'error-after-change') throw new Error('Debugger detached');
      return {};
    }
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params.functionDeclaration);
      if (fn.includes('getAttribute(\'accept\')')) {
        return { result: { value: current === 'trigger'
          ? { tag: 'button', type: null, multiple: false, accept: '', name: null, disabled: false, connected: true }
          : { tag: 'input', type: 'file', multiple: Boolean(opts.multiple), accept: '.pdf', name: 'attachments', disabled: false, connected: true } } };
      }
      if (fn.includes('getBoundingClientRect')) return { result: { value: { x: 40, y: 20, w: 80, h: 30 } } };
      if (fn.includes('const seen =')) return { result: { value: { current: state.files, seen: state.seen } } };
      if (fn.includes('el.__relayUploadSeen = null;')) { state.seen = null; return { result: { value: true } }; }
      if (fn.includes('new DataTransfer()')) {
        state.dataTransfer++;
        const list = params.arguments[0].value;
        const assigned = list.map(f => ({ name: f.name, size: Buffer.from(f.base64, 'base64').length, type: f.mimeType }));
        return { result: { value: { assigned, after: assigned } } };
      }
    }
    return undefined;
  };
  return state;
}

const uploadFiles = [
  { path: '/tmp/fx/a.pdf', name: 'a.pdf', mimeType: 'application/pdf', size: 20, sha256: 'a'.repeat(64), base64: Buffer.alloc(20).toString('base64') },
  { path: '/tmp/fx/long.pdf', name: 'long.pdf', mimeType: 'application/pdf', size: 30, sha256: 'b'.repeat(64), base64: Buffer.alloc(30).toString('base64') },
];

async function uploadController() {
  const chromeApi = createMockChrome();
  const mgr = new TabGroupManager(chromeApi, {});
  const cdp = new CdpController(chromeApi, mgr);
  const base = { ownerKey: 'task-up::claude', sessionId: 'task-up', seat: 'claude', groupTitle: 'Agent · task-up · claude', groupColor: 'orange' };
  const opened = await cdp.execute({ ...base, tool: 'browser_tab_open', args: { url: 'https://example.com' } });
  const upload = (args) => cdp.execute({ ...base, tool: 'browser_upload', args: { tabId: opened.tabId, chooserTimeoutMs: 500, ...args } });
  return { chromeApi, upload, cdpCalls: (m) => chromeApi._calls.filter(c => c.api === `cdp:${m}`) };
}

test('browser_upload sets a multi-file input with DOM.setFileInputFiles and verifies names and sizes', async () => {
  const { chromeApi, upload, cdpCalls } = await uploadController();
  const page = uploadPage(chromeApi, { multiple: true, setFiles: 'ok' });
  const out = await upload({ selector: 'input[type=file]', files: uploadFiles });
  assert.equal(out.uploaded, true);
  assert.equal(out.method, 'setFileInputFiles');
  assert.deepEqual(out.files.map((f) => [f.name, f.size]), [['a.pdf', 20], ['long.pdf', 30]]);
  assert.equal(out.files[1].sha256, 'b'.repeat(64));
  assert.equal(out.target.kind, 'input');
  assert.equal(out.target.multiple, true);
  assert.deepEqual((cdpCalls('DOM.setFileInputFiles')[0].args).params.files, ['/tmp/fx/a.pdf', '/tmp/fx/long.pdf']);
  assert.equal(page.dataTransfer, 0);
  assert.equal(cdpCalls('Input.dispatchMouseEvent').length, 0, 'a direct input needs no click');
  assert.doesNotMatch(JSON.stringify(out), /base64|AAAA/);
});

test('browser_upload falls back to DataTransfer when Chrome refuses setFileInputFiles', async () => {
  const { chromeApi, upload } = await uploadController();
  const page = uploadPage(chromeApi, { multiple: true, setFiles: 'refused' });
  const out = await upload({ files: uploadFiles });
  assert.equal(out.method, 'dataTransfer');
  assert.match(out.fallbackReason, /Not allowed/);
  assert.equal(page.dataTransfer, 1);
  assert.deepEqual(out.files.map((f) => f.size), [20, 30]);
});

test('browser_upload accepts files the page consumed and never re-sends them; wrong files fail without retry', async () => {
  const consumed = await uploadController();
  const page = uploadPage(consumed.chromeApi, { multiple: true, setFiles: 'consumed' });
  const out = await consumed.upload({ files: uploadFiles });
  assert.equal(out.method, 'setFileInputFiles');
  assert.equal(out.consumedByPage, true);
  assert.equal(page.dataTransfer, 0, 'no second upload after the page consumed the first');

  const wrong = await uploadController();
  const wrongPage = uploadPage(wrong.chromeApi, { multiple: true, setFiles: 'wrong' });
  await assert.rejects(wrong.upload({ files: uploadFiles }), /no fallback was attempted/);
  assert.equal(wrongPage.dataTransfer, 0);
});

test('browser_upload refuses several files for a single-file input', async () => {
  const { chromeApi, upload, cdpCalls } = await uploadController();
  uploadPage(chromeApi, { multiple: false, setFiles: 'ok' });
  const out = await upload({ files: uploadFiles });
  assert.equal(out.__error.code, 'bad_request');
  assert.match(out.__error.message, /accepts one file/);
  assert.equal(cdpCalls('DOM.setFileInputFiles').length, 0);
  const single = await upload({ files: [uploadFiles[0]] });
  assert.equal(single.uploaded, true);
});

test('browser_upload clicks an upload button with the file chooser intercepted, then sets the chooser input', async () => {
  const { chromeApi, upload, cdpCalls } = await uploadController();
  const page = uploadPage(chromeApi, { trigger: true, multiple: true, setFiles: 'ok' });
  const out = await upload({ ref: 'e4', files: uploadFiles });
  assert.equal(out.uploaded, true, JSON.stringify(out));
  assert.equal(out.target.kind, 'chooser');
  assert.equal(out.target.chooserMode, 'selectMultiple');
  assert.deepEqual(page.intercept, [true, false], 'interception is switched off again');
  assert.equal(cdpCalls('Input.dispatchMouseEvent').length, 3);
  assert.equal((cdpCalls('DOM.setFileInputFiles')[0].args).params.objectId, 'obj-chooser');
});

test('browser_upload reports a trigger that opens no chooser and still disables interception', async () => {
  const { chromeApi, upload } = await uploadController();
  const page = uploadPage(chromeApi, { trigger: true, chooserOpens: false });
  await assert.rejects(upload({ selector: '#menu', files: [uploadFiles[0]] }), /did not open a file chooser within 500 ms/);
  assert.deepEqual(page.intercept, [true, false]);
});

test('browser_upload never falls back after the page got a change event, even if the CDP call then errored', async () => {
  const { chromeApi, upload } = await uploadController();
  const page = uploadPage(chromeApi, { multiple: true, setFiles: 'error-after-change' });
  await assert.rejects(upload({ files: uploadFiles }), /no fallback was attempted/);
  assert.equal(page.dataTransfer, 0);
});
