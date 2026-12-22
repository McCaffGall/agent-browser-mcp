// Central browser automation broker: manages connected extension sockets,
// tab-group ownership verification, per-tab FIFO action queues, artifact files,
// MCP formatting, and stop / kill-switch controls.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ArtifactPathError, ArtifactStore, ArtifactTooLargeError } from './artifacts.mjs';
import { sanitizeForModel, sanitizeModelResult } from './model-output.mjs';
import { evaluateCall } from './policy.mjs';
import {
  BROWSER_STREAM_CHUNK_BYTES,
  BROWSER_TOOLS,
  CONTROL_KEYS,
  SLIM_BROWSER_TOOLS,
  SLIM_TOOLS,
  STREAMED_BROWSER_TOOLS,
  VERSION,
  browserErrorRecovery,
  colorForSeat,
  makeGroupTitle,
  makeOwnerKey,
  redactSensitiveText,
} from './protocol.mjs';
import {
  parseTraceEvents,
  redactDeep,
  scoreAudit,
  summarizeConsole,
  summarizeHeap,
  summarizeNetwork,
  summarizeTrace,
} from './summarize.mjs';
import {
  HEAVY_TOOLS,
  HEAVY_TOOL_TIMEOUT_MS,
  ToolArgError,
  checkMockHosts,
  extractCallOptions,
  normalizeAudit,
  normalizeEmulate,
  normalizeMockNetwork,
  normalizePerfTrace,
} from './tool-args.mjs';
import { UploadPolicyError, normalizeUpload } from './uploads.mjs';

/** browser_upload never times out sooner than its chooser wait plus this margin. */
const UPLOAD_TIMEOUT_MARGIN_MS = 10_000;

/** Artifact extension per tool that writes files. */
const ARTIFACT_EXT = {
  browser_screenshot: '.png',
  browser_read_page: '.json',
  browser_console: '.json',
  browser_network: '.json',
  browser_perf_trace: '.trace.json',
  browser_lighthouse: '.audit.json',
  browser_heapsnapshot: '.heap.json',
};

/** Inline reply budgets before output moves to a file (Reference over Value). */
const READ_PAGE_INLINE_CHARS = 16_000;
const LOG_INLINE_ENTRIES = 20;

const TOOL_SET = new Set(BROWSER_TOOLS.map(t => t.name));

const TAB_SCOPED_TOOLS = new Set([
  'browser_tab_close',
  'browser_navigate',
  'browser_read_page',
  'browser_find',
  'browser_press',
  'browser_click',
  'browser_type',
  'browser_fill',
  'browser_scroll',
  'browser_screenshot',
  'browser_console',
  'browser_network',
  'browser_emulate',
  'browser_mock_network',
  'browser_perf_trace',
  'browser_lighthouse',
  'browser_heapsnapshot',
  'browser_upload',
]);

/** Tab-scoped tools that every ownership test must cover (exported for specs). */
export const TAB_SCOPED_TOOL_NAMES = [...TAB_SCOPED_TOOLS];

const MUTATING_TOOLS = new Set([
  'browser_tab_open',
  'browser_tab_close',
  'browser_navigate',
  'browser_group_close',
  'browser_extension_reload',
]);

/** Project legacy as well as new snapshots before sizing, writing artifacts or returning to agents. */
function compactPage(data) {
  if (!isRecord(data) || !Array.isArray(data.elements)) return data;
  return {
    tabId: data.tabId, title: data.title, url: data.url,
    compact: true, frames: data.frames, truncated: data.truncated,
    elements: data.elements.filter(isRecord).map(el => ({
      ref: el.ref, role: el.role || el.type || el.tag, label: el.label || el.name || '',
      ...(el.tag === 'input' && el.type && el.type !== el.role ? { type: el.type } : {}),
      checked: el.checked, expanded: el.expanded, selected: el.selected,
      ...(el.disabled ? { disabled: true } : {}),
    })),
  };
}

const isRecord = (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Above this size a streamed trace/heap file is not parsed on the server thread. */
const SUMMARY_PARSE_MAX_BYTES = 64 * 1024 * 1024;
/** Above this size a raw trace is not kept (sanitizing it would stall the server). */
const TRACE_KEEP_RAW_MAX_BYTES = 8 * 1024 * 1024;

function discardArtifact(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* already gone */
  }
}

function readArtifact(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

export class BrowserBroker {
  audit;
  getSettings;
  onChange;
  serverVersion;
  groupPrefix;
  artifacts;
  clients = new Map();
  pending = new Map();
  queues = new Map();
  /**
   * Tab opens in flight, per seat. The limit check and this reservation run in one
   * synchronous step, so parallel opens (any seat, any browser) always see each
   * other without holding a shared queue for the page-load wait.
   */
  pendingOpens = new Map();
  heartbeatTimer = null;

  constructor(deps) {
    this.audit = deps.audit;
    this.getSettings = deps.settings;
    this.onChange = deps.onChange ?? (() => {});
    this.serverVersion = deps.serverVersion ?? VERSION;
    this.groupPrefix = deps.groupPrefix ?? 'Agent';
    this.artifacts = deps.artifacts ?? new ArtifactStore({ root: path.join(os.tmpdir(), 'agent-browser-artifacts') });
  }

  startHeartbeat(intervalMs = 25_000) {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const ts = Date.now();
      for (const client of this.clients.values()) {
        if (!client.ws.isOpen()) continue;
        client.ws.ping(ts);
        this.send(client.ws, { type: 'ping', ts });
      }
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.stream?.discard();
      pending.resolve({ ok: false, error: { code: 'not_connected', message: 'Browser broker stopped.' } });
    }
    this.pending.clear();
    for (const client of this.clients.values()) {
      client.ws.close(1001, 'Server shutting down');
    }
    this.clients.clear();
  }

  attachSocket(ws) {
    let clientId = null;

    ws.onPong(() => {
      if (clientId && this.clients.has(clientId)) {
        this.clients.get(clientId).lastSeenAt = new Date().toISOString();
      }
    });

    ws.onMessage(raw => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'hello') {
        const browserId = String(msg.browserId || '').trim() || `browser-${crypto.randomUUID().slice(0, 8)}`;
        const prior = this.clients.get(browserId);
        if (prior && prior.ws !== ws) {
          prior.ws.close(1000, 'Replaced by newer connection');
        }
        clientId = browserId;
        const now = new Date().toISOString();
        const client = {
          browserId,
          browserName: String(msg.browserName || 'Chromium').slice(0, 60),
          version: String(msg.version || '').slice(0, 40),
          extensionVersion: String(msg.extensionVersion || '0.2.0').slice(0, 20),
          controlsVersion: msg.controlsVersion === 1 ? 1 : 0,
          connectedAt: now,
          lastSeenAt: now,
          ws,
          groups: this.normalizeGroups(browserId, msg.groups),
        };
        this.clients.set(browserId, client);
        const settings = this.getSettings();
        this.send(ws, { type: 'welcome', serverVersion: this.serverVersion, killSwitch: settings.killSwitch });
        if (settings.killSwitch) {
          this.send(ws, { type: 'kill_all', closeTabs: false });
        }
        this.onChange();
        return;
      }

      if (msg.type === 'state_sync') {
        if (!clientId) return;
        const client = this.clients.get(clientId);
        if (!client) return;
        client.lastSeenAt = new Date().toISOString();
        client.groups = this.normalizeGroups(clientId, msg.groups);
        this.onChange();
        return;
      }

      if (msg.type === 'chunk') {
        const pending = this.pending.get(msg.id);
        // Only the socket that received the invoke may stream into it.
        if (!pending || pending.ws !== ws || !pending.streamPath) return;
        // Empty chunks carry no progress, so they must not keep re-arming the timeout.
        if (typeof msg.data !== 'string' || msg.data.length === 0) return;
        try {
          pending.stream ??= this.artifacts.openStream(pending.streamPath);
          pending.stream.append(msg.data, msg.encoding === 'base64' ? 'base64' : 'utf8');
          pending.rearm();
        } catch (err) {
          this.pending.delete(msg.id);
          clearTimeout(pending.timer);
          pending.stream?.discard();
          const tooLarge = err instanceof ArtifactTooLargeError;
          pending.resolve({
            ok: false,
            error: {
              code: tooLarge ? 'artifact_too_large' : 'tool_error',
              message: err instanceof Error ? err.message : 'Failed to save streamed output.',
            },
          });
        }
        return;
      }

      if (msg.type === 'result') {
        if (clientId && this.clients.has(clientId)) {
          this.clients.get(clientId).lastSeenAt = new Date().toISOString();
        }
        const pending = this.pending.get(msg.id);
        if (!pending || pending.ws !== ws) return;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        let artifact;
        if (pending.stream) {
          if (msg.ok) artifact = pending.stream.finish();
          else pending.stream.discard();
        }
        pending.resolve({ ok: Boolean(msg.ok), data: msg.data, error: msg.error, artifact });
        return;
      }

      if (msg.type === 'pong') {
        if (clientId && this.clients.has(clientId)) {
          this.clients.get(clientId).lastSeenAt = new Date().toISOString();
        }
      }
    });

    const cleanup = () => {
      // Fail every call that went out on this socket, even if a newer connection
      // with the same browserId already replaced it in the client map.
      let failed = 0;
      for (const [id, pending] of this.pending.entries()) {
        if (pending.ws !== ws) continue;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.stream?.discard();
        pending.resolve({ ok: false, error: { code: 'not_connected', message: 'Browser extension disconnected.' } });
        failed += 1;
      }
      if (!clientId) return;
      const current = this.clients.get(clientId);
      if (current && current.ws === ws) {
        this.clients.delete(clientId);
        this.onChange();
      } else if (failed > 0) {
        this.onChange();
      }
    };

    ws.onClose(cleanup);
    ws.onError(() => cleanup());
  }

  status(urls) {
    const settings = this.getSettings();
    const clients = [];
    const groups = [];
    for (const c of this.clients.values()) {
      if (!c.ws.isOpen()) continue;
      clients.push({
        browserId: c.browserId,
        browserName: c.browserName,
        version: c.version,
        extensionVersion: c.extensionVersion,
        controlsVersion: c.controlsVersion,
        connectedAt: c.connectedAt,
        lastSeenAt: c.lastSeenAt,
        groups: c.groups,
      });
      groups.push(...c.groups);
    }
    return {
      serverVersion: this.serverVersion,
      connected: clients.length > 0,
      enabled: settings.enabled,
      killSwitch: settings.killSwitch,
      clients,
      groups,
      wsUrl: urls.wsUrl,
      mcpUrl: urls.mcpUrl,
      pairingHint: urls.pairingHint,
      extensionPath: urls.extensionPath,
    };
  }

  tools(mode = 'full') {
    return mode === 'slim' ? SLIM_TOOLS : BROWSER_TOOLS;
  }

  stopGroup(ownerKey, closeTabs = true) {
    let found = false;
    for (const client of this.clients.values()) {
      const idx = client.groups.findIndex(g => g.ownerKey === ownerKey);
      if (idx >= 0) {
        found = true;
        client.groups.splice(idx, 1);
      }
      if (client.ws.isOpen()) {
        this.send(client.ws, { type: 'stop_group', ownerKey, closeTabs });
      }
    }
    for (const [id, p] of this.pending.entries()) {
      if (p.ownerKey === ownerKey) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.stream?.discard();
        p.resolve({ ok: false, error: { code: 'kill_switch_active', message: 'Tab group stopped by owner.' } });
      }
    }
    this.onChange();
    return { stopped: found, ownerKey };
  }

  killAll(closeTabs = false) {
    let stoppedGroups = 0;
    for (const client of this.clients.values()) {
      stoppedGroups += client.groups.length;
      client.groups = [];
      if (client.ws.isOpen()) {
        this.send(client.ws, { type: 'kill_all', closeTabs });
      }
    }
    for (const [id, p] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.stream?.discard();
      p.resolve({ ok: false, error: { code: 'kill_switch_active', message: 'Stopped by browser Kill Switch.' } });
    }
    this.onChange();
    return { stoppedGroups };
  }

  async call(input) {
    const start = Date.now();
    const rawTool = typeof input.tool === 'string' ? input.tool.trim() : '';
    const sessionId = input.sessionId?.trim() || 'adhoc';
    const seat = input.seat?.trim() || 'agent';
    const ownerKey = makeOwnerKey(sessionId, seat);
    const mode = input.mode === 'slim' ? 'slim' : 'full';

    const fail = (
      httpStatus,
      code,
      message,
      opts = {},
    ) => {
      const durationMs = Date.now() - start;
      this.audit.record({
        sessionId,
        seat,
        via: input.via || 'http',
        tool: rawTool || '(missing)',
        tabId: opts.tabId ?? null,
        host: opts.host ?? null,
        decision: opts.decision ?? 'allow',
        ok: false,
        errorSummary: message,
        durationMs,
      });
      return {
        httpStatus,
        ok: false,
        tool: rawTool,
        durationMs,
        error: this.describeError(code, message, { tool: rawTool, tabId: opts.tabId ?? null, seat, limit: opts.limit, mode, via: input.via }, opts),
      };
    };

    if (!rawTool || !TOOL_SET.has(rawTool)) {
      return fail(400, 'bad_request', `Unknown browser tool: ${rawTool || '(empty)'}`);
    }
    let tool = rawTool;

    if (mode === 'slim' && !SLIM_BROWSER_TOOLS.includes(tool)) {
      return fail(400, 'slim_mode', `${tool} is not available in slim mode (slim tools: ${SLIM_BROWSER_TOOLS.join(', ')}).`);
    }

    if (input.args !== undefined && !isRecord(input.args)) {
      return fail(400, 'bad_request', 'Tool arguments must be a JSON object.');
    }
    let args = isRecord(input.args) ? { ...input.args } : {};
    let options;
    try {
      options = extractCallOptions(args);
    } catch (err) {
      return fail(400, 'bad_request', (err).message);
    }

    const client = this.pickClient(ownerKey);
    const callerGroupEarly = client?.groups.find(g => g.ownerKey === ownerKey) ?? null;

    // browser_navigate without a tabId: reuse the seat's newest own tab, or open one.
    const requestedTool = tool;
    if (tool === 'browser_navigate' && (args.tabId === undefined || args.tabId === null)) {
      const ownTabs = callerGroupEarly?.tabs.filter(t => !t.shared) ?? [];
      if (ownTabs.length > 0) {
        args.tabId = ownTabs[ownTabs.length - 1].tabId;
      } else {
        if (typeof args.url !== 'string' || !args.url.trim()) {
          return fail(400, 'bad_request', 'browser_navigate requires a url.');
        }
        tool = 'browser_tab_open';
      }
    }

    let tabId = null;
    if (TAB_SCOPED_TOOLS.has(tool)) {
      const rawTab = Number(args.tabId);
      if (!Number.isInteger(rawTab) || rawTab <= 0) {
        return fail(400, 'bad_request', `${tool} requires a positive integer tabId.`);
      }
      tabId = rawTab;
    }

    if (!client) {
      return fail(409, 'not_connected', 'No browser extension is connected. Load the extension in Chrome/Brave/Edge and pair it.', { tabId });
    }

    const callerGroup = callerGroupEarly;
    let knownTab = null;
    if (tabId !== null) {
      if (!callerGroup) {
        return fail(403, 'tab_not_owned', `Tab ${tabId} is not in ${seat}'s tab group.`, { tabId, decision: 'block' });
      }
      knownTab = callerGroup.tabs.find(t => t.tabId === tabId) ?? null;
      if (!knownTab && !callerGroup.sharedTabIds.includes(tabId)) {
        return fail(403, 'tab_not_owned', `Tab ${tabId} does not belong to ${seat}'s tab group.`, { tabId, decision: 'block' });
      }
    }

    const settings = this.getSettings();
    // A navigate rewritten into tab_open keeps navigate's URL rules (no about:blank).
    const policy = evaluateCall(requestedTool === 'browser_navigate' ? 'browser_navigate' : tool, args, settings, knownTab?.url ?? null);
    if (!policy.allowed) {
      return fail(403, policy.code ?? 'policy_blocked', policy.reason ?? 'Blocked by browser policy.', {
        tabId,
        host: policy.host,
        decision: 'block',
      });
    }

    if (tool === 'browser_tab_open') {
      const limit = this.openLimit(client, ownerKey, seat, settings);
      if (limit) {
        return fail(429, limit.code, limit.message, { tabId, host: policy.host, decision: 'block', limit: limit.limit, context: limit.context });
      }
    }

    if (tool === 'browser_extension_reload') {
      const busy = this.reloadBusy(ownerKey);
      if (busy) return fail(409, 'extension_busy', busy.message, { decision: 'block', context: busy.context });
    }

    try {
      args = tool === 'browser_upload'
        ? { ...normalizeUpload(tabId, args, this.artifacts.uploadRootsFor(sessionId, seat), this.artifacts.uploadStagingDir(sessionId, seat)) }
        : this.normalizeToolArgs(tool, tabId, args);
    } catch (err) {
      if (err instanceof ToolArgError) return fail(400, 'bad_request', err.message, { tabId, host: policy.host });
      if (err instanceof UploadPolicyError) {
        return fail(403, 'policy_blocked', err.message, {
          tabId,
          host: policy.host,
          decision: 'block',
          hint: 'Uploads may only use files from your own artifact folder or a folder the owner listed in fileRoots (config.json), and never secret-looking files.',
          recovery: 'Copy the file into your artifact folder, then retry the upload with that path.',
        });
      }
      throw err;
    }
    if (tool === 'browser_press' && !client.controlsVersion) {
      return fail(409, 'not_supported', 'This extension has not advertised targeted keys.', { tabId });
    }
    const compact = tool === 'browser_read_page' && args.compact === true;
    const waitMs = tool === 'browser_find' ? Number(args.waitMs ?? 0) : 0;
    // Broker-only options work with unchanged extensions.
    if (tool === 'browser_find') delete args.waitMs;
    if (tool === 'browser_read_page') delete args.compact;
    if (tool === 'browser_mock_network' && Array.isArray(args.rules)) {
      const bad = checkMockHosts(args.rules, settings);
      if (bad) return fail(bad.code === 'policy_blocked' ? 403 : 400, bad.code, bad.message, { tabId, host: policy.host, decision: 'block' });
    }

    // Reference over Value: pick (and validate) the output file before doing any work.
    let artifactPath = null;
    const ext = ARTIFACT_EXT[tool];
    if (ext && !(tool === 'browser_perf_trace' && args.action === 'start')) {
      try {
        artifactPath = this.artifacts.resolvePath({ sessionId, seat, tool, ext, outPath: options.outPath });
      } catch (err) {
        if (err instanceof ArtifactPathError) return fail(400, 'bad_request', err.message, { tabId, host: policy.host });
        throw err;
      }
    } else if (options.outPath) {
      return fail(400, 'bad_request', `${tool} does not write files; remove outPath.`, { tabId, host: policy.host });
    }

    const streamed = STREAMED_BROWSER_TOOLS.has(tool) && !(tool === 'browser_perf_trace' && args.action === 'start');
    let timeoutMs = options.timeoutMs ?? (HEAVY_TOOLS.has(tool) ? Math.max(settings.actionTimeoutMs, HEAVY_TOOL_TIMEOUT_MS) : settings.actionTimeoutMs);
    // The extension cannot be cancelled mid-upload: never time out before its own chooser
    // wait can finish, or a retry could deliver the files twice.
    if (tool === 'browser_upload') timeoutMs = Math.max(timeoutMs, Number(args.chooserTimeoutMs) + UPLOAD_TIMEOUT_MARGIN_MS);

    // Reload shares one global queue so it never runs between another reload's
    // check and dispatch; opens use per-group queues plus pendingOpens reservations.
    const queueKey =
      tabId !== null
        ? `${client.browserId}:tab:${tabId}`
        : tool === 'browser_extension_reload'
          ? 'global:reload'
          : `${client.browserId}:group:${ownerKey}`;

    const dispatched = await this.enqueue(queueKey, async () => {
      // Re-check and reserve in one synchronous step (counts every in-flight open).
      let release = null;
      if (tool === 'browser_tab_open') {
        const limit = this.openLimit(client, ownerKey, seat, this.getSettings());
        if (limit) {
          return { ok: false, error: { code: limit.code, message: limit.message }, limit };
        }
        release = this.reserveOpen(ownerKey);
      }
      if (tool === 'browser_extension_reload') {
        const busy = this.reloadBusy(ownerKey);
        if (busy) return { ok: false, error: { code: 'extension_busy', message: busy.message } };
      }
      const invoke = (budget) => this.dispatch(client, {
        ownerKey,
        sessionId,
        seat,
        groupTitle: makeGroupTitle(sessionId, seat, this.groupPrefix),
        groupColor: colorForSeat(seat),
        tool,
        args,
        ...(streamed ? { stream: { maxBytes: this.artifacts.maxBytes, chunkBytes: BROWSER_STREAM_CHUNK_BYTES } } : {}),
      }, budget, streamed ? artifactPath : null);
      const recheck = () => {
        if (this.clients.get(client.browserId) !== client) {
          return { ok: false, error: { code: 'not_connected', message: 'Browser reconnected during the call.' } };
        }
        const group = client.groups.find(g => g.ownerKey === ownerKey);
        const tab = group?.tabs.find(t => t.tabId === tabId);
        if (tabId !== null && !tab && !group?.sharedTabIds.includes(tabId)) {
          return { ok: false, error: { code: 'tab_not_owned', message: 'Tab access was revoked.' } };
        }
        const check = evaluateCall(requestedTool, args, this.getSettings(), tab?.url ?? null);
        if (!check.allowed) return { ok: false, error: { code: check.code, message: check.reason ?? 'Browser access blocked.' } };
        return null;
      };
      // Only an empty, successful find can repeat. A queued action or a read
      // between probes may have lost its tab, its connection or policy access.
      const deadline = performance.now() + Math.min(timeoutMs, waitMs);
      try {
        for (;;) {
          const blocked = recheck();
          if (blocked) return blocked;
          const remaining = Math.ceil(deadline - performance.now());
          if (waitMs && remaining <= 0) {
            return { ok: false, error: { code: 'timeout', message: 'No matching control appeared within the wait.' } };
          }
          const out = await invoke(waitMs ? remaining : timeoutMs);
          if (!out.ok) return out;
          if (tool === 'browser_tab_open') {
            this.applyOptimisticState(client, ownerKey, sessionId, seat, tool, tabId, out.data);
          }
          if (tool !== 'browser_find' && tool !== 'browser_read_page') return out;
          const revoked = recheck();
          if (revoked) return revoked;
          if (isRecord(out.data) && typeof out.data.url === 'string') {
            const actual = evaluateCall(tool, args, this.getSettings(), out.data.url);
            if (!actual.allowed) return { ok: false, error: { code: actual.code, message: actual.reason ?? 'Page access blocked.' } };
          }
          if (!waitMs || !isRecord(out.data) || !Array.isArray(out.data.matches) || out.data.matches.length) return out;
          await sleep(Math.min(75, Math.max(0, deadline - performance.now())));
        }
      } finally {
        release?.();
      }
    });

    const durationMs = Date.now() - start;
    if (!dispatched.ok) {
      const code = dispatched.error?.code ?? 'tool_error';
      const msg = dispatched.error?.message ?? 'Browser tool failed.';
      const status = code === 'timeout' ? 504
        : code === 'tab_limit_reached' || code === 'group_limit_reached' ? 429
        : code === 'not_connected' || code === 'extension_busy' ? 409
        : ['tab_not_owned', 'kill_switch_active', 'browser_disabled', 'policy_blocked'].includes(code) ? 403
        : code === 'artifact_too_large' ? 413
        : 400;
      this.audit.record({
        sessionId,
        seat,
        via: input.via || 'http',
        tool,
        tabId,
        host: policy.host,
        decision: status === 403 || dispatched.limit ? 'block' : 'allow',
        ok: false,
        errorSummary: msg,
        durationMs,
      });
      return {
        httpStatus: status,
        ok: false,
        tool,
        durationMs,
        error: this.describeError(code, msg, {
          tool,
          tabId,
          seat,
          mode,
          via: input.via,
          limit: code === 'artifact_too_large' ? this.artifacts.maxBytes : dispatched.limit?.limit,
        }, dispatched.limit?.context ? { context: dispatched.limit.context } : {}),
      };
    }

    this.applyOptimisticState(client, ownerKey, sessionId, seat, tool, tabId, dispatched.data);

    const host = this.resolveResultHost(policy.host, dispatched.data);
    let result;
    try {
      const data = tool === 'browser_extension_info' ? this.scopeExtensionInfo(dispatched.data, ownerKey, callerGroup) : dispatched.data;
      // Find carries the evaluated document origin for policy and audit only.
      if (tool === 'browser_find' && isRecord(data)) delete data.url;
      result = this.present(tool, compact ? compactPage(data) : data, dispatched.artifact ?? null, artifactPath, options);
    } catch (err) {
      // Never leave an unredacted streamed trace/heap file behind when presenting fails.
      if (dispatched.artifact) discardArtifact(dispatched.artifact.path);
      const tooLarge = err instanceof ArtifactTooLargeError;
      return fail(tooLarge ? 413 : 500, tooLarge ? 'artifact_too_large' : 'tool_error',
        err instanceof Error ? err.message : 'Failed to save tool output.', { tabId, host, limit: tooLarge ? this.artifacts.maxBytes : undefined });
    }
    this.audit.record({
      sessionId,
      seat,
      via: input.via || 'http',
      tool,
      tabId: tabId ?? (isRecord(dispatched.data) && typeof dispatched.data.tabId === 'number' ? dispatched.data.tabId : null),
      host,
      decision: 'allow',
      ok: true,
      errorSummary: null,
      durationMs,
    });
    if (MUTATING_TOOLS.has(tool)) {
      this.onChange();
    }

    return { httpStatus: 200, ok: true, tool, durationMs, result };
  }

  /** Reserve a slot for an in-flight tab open; returns the release function. */
  reserveOpen(ownerKey) {
    this.pendingOpens.set(ownerKey, (this.pendingOpens.get(ownerKey) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = this.pendingOpens.get(ownerKey) ?? 0;
      if (n <= 1) this.pendingOpens.delete(ownerKey);
      else this.pendingOpens.set(ownerKey, n - 1);
    };
  }

  /** Other seats' active (or opening) groups a reload would interrupt; null when reload is safe. */
  reloadBusy(ownerKey) {
    const owners = new Set(
      [...this.clients.values()]
        .flatMap(c => c.groups)
        .filter(g => g.ownerKey !== ownerKey && (g.tabs.length > 0 || g.sharedTabIds.length > 0))
        .map(g => g.ownerKey),
    );
    for (const key of this.pendingOpens.keys()) if (key !== ownerKey) owners.add(key);
    const others = [...owners];
    if (others.length === 0) return null;
    return {
      message: `Reloading the extension would interrupt ${others.length} other agent tab group(s).`,
      context: { activeGroups: others.length },
    };
  }

  /** extension_info is shared by every seat: keep only the caller's own tabs and errors. */
  scopeExtensionInfo(data, ownerKey, group) {
    if (!isRecord(data)) return data;
    const own = new Set([...(group?.tabs.map(t => t.tabId) ?? []), ...(group?.sharedTabIds ?? [])]);
    const mine = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'number' && own.has(n)) : []);
    const errors = Array.isArray(data.recentErrors) ? data.recentErrors : [];
    return {
      extensionId: data.extensionId,
      version: data.version,
      installType: data.installType,
      attachedTabs: mine(data.attachedTabs),
      mockedTabs: mine(data.mockedTabs),
      emulatedTabs: mine(data.emulatedTabs),
      activeTraces: mine(data.activeTraces),
      recentErrors: errors
        .filter((e) => isRecord(e) && e.ownerKey === ownerKey)
        .map(({ ownerKey: _owner, ...rest }) => rest),
    };
  }

  /** Group / tab-per-group limits for opening a tab; null when the open is allowed. */
  openLimit(client, ownerKey, seat, settings) {
    const group = client.groups.find(g => g.ownerKey === ownerKey);
    const pending = this.pendingOpens.get(ownerKey) ?? 0;
    if (!group && !pending) {
      // Seats with an open in flight but no group (right now) will create one. Worked
      // out from live state each time: a group can vanish or appear mid-open.
      const owners = new Set([...this.clients.values()].flatMap(c => c.groups.map(g => g.ownerKey)));
      const pendingGroups = [...this.pendingOpens.keys()].filter(k => !owners.has(k)).length;
      const totalGroups = [...this.clients.values()].reduce((acc, c) => acc + c.groups.length, 0) + pendingGroups;
      return totalGroups >= settings.maxGroups
        ? { code: 'group_limit_reached', message: `Max concurrent agent tab groups (${settings.maxGroups}) reached.`, limit: settings.maxGroups }
        : null;
    }
    const maxTabs = settings.maxTabsPerGroup ?? 5;
    const own = group?.tabs.filter(t => !t.shared) ?? [];
    return own.length + pending >= maxTabs
      ? {
          code: 'tab_limit_reached',
          message: `${seat}'s tab group already has ${own.length} tabs (limit ${maxTabs}).`,
          limit: maxTabs,
          context: { openTabIds: own.map(t => t.tabId) },
        }
      : null;
  }

  /** Self-healing error payload: message + hint + exact recovery command + small context. */
  describeError(
    code,
    message,
    ctx,
    override = {},
  ) {
    const base = browserErrorRecovery(code, ctx);
    const context = { tool: ctx.tool || null };
    if (ctx.tabId !== undefined && ctx.tabId !== null) context.tabId = ctx.tabId;
    if (ctx.limit !== undefined) context.limit = ctx.limit;
    if (ctx.mode === 'slim') context.mode = 'slim';
    return {
      code,
      message: sanitizeForModel(redactSensitiveText(message), 1000),
      hint: override.hint ?? base.hint,
      recovery: override.recovery ?? base.recovery,
      context: sanitizeModelResult({ ...context, ...(override.context ?? {}) }),
    };
  }

  normalizeToolArgs(tool, tabId, args) {
    switch (tool) {
      case 'browser_read_page':
        if (args.compact !== undefined && typeof args.compact !== 'boolean') throw new ToolArgError('compact must be a boolean.');
        return args;
      case 'browser_find':
        if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolArgError('A nonempty find query is required.');
        if (args.waitMs !== undefined && (!Number.isInteger(args.waitMs) || Number(args.waitMs) < 0 || Number(args.waitMs) > 10000)) {
          throw new ToolArgError('waitMs must be an integer from 0 to 10000.');
        }
        return args;
      case 'browser_press':
        if (typeof args.ref !== 'string' || !/^e[0-9]+$/.test(args.ref) || typeof args.key !== 'string' || !CONTROL_KEYS.includes(args.key)) {
          throw new ToolArgError('Provide a control ref and one supported key without modifiers.');
        }
        return { tabId, ref: args.ref, key: args.key };
      case 'browser_emulate':
        return { ...normalizeEmulate(tabId, args) };
      case 'browser_mock_network':
        return { ...normalizeMockNetwork(tabId, args) };
      case 'browser_perf_trace':
        return { ...normalizePerfTrace(tabId, args) };
      case 'browser_lighthouse':
        return { ...normalizeAudit(tabId, args) };
      case 'browser_heapsnapshot':
        return { tabId: tabId };
      case 'browser_extension_info':
        return {};
      case 'browser_extension_reload':
        return {};
      default:
        return args;
    }
  }

  /**
   * Shape a successful tool result for MCP/HTTP/CLI. Large outputs are written to
   * the artifact path and the reply carries the path plus a short summary.
   */
  present(
    tool,
    data,
    streamedArtifact,
    artifactPath,
    options,
  ) {
    const d = isRecord(data) ? data : {};
    const text = (structured) => {
      const safe = safeForModel(structured ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(safe, null, 2) }], structuredContent: safe };
    };
    const json = (v) => JSON.stringify(safeForModel(v), null, 2);

    switch (tool) {
      case 'browser_screenshot': {
        if (typeof d.data !== 'string' || !artifactPath) return text(data);
        const { data: base64Png, ...meta } = d;
        const artifact = this.artifacts.write(artifactPath, Buffer.from(base64Png, 'base64'));
        const structured = { ...meta, artifact, summary: `Screenshot saved to ${artifact.path} (${Math.round(artifact.bytes / 1024)} KB). Open it with your file reader.` };
        const out = text(structured);
        if (options.inline) out.content.unshift({ type: 'image', data: base64Png, mimeType: 'image/png' });
        return out;
      }
      case 'browser_read_page': {
        const serialized = JSON.stringify(data ?? {});
        if (!artifactPath || (!options.outPath && serialized.length <= READ_PAGE_INLINE_CHARS)) return text(data);
        const artifact = this.artifacts.write(artifactPath, json(data));
        const elements = Array.isArray(d.elements) ? d.elements : [];
        const pageText = typeof d.text === 'string' ? d.text : '';
        return text({
          tabId: d.tabId,
          url: d.url,
          title: d.title,
          artifact,
          elementCount: elements.length,
          elements: elements.slice(0, 40),
          textPreview: pageText.slice(0, 2000),
          summary: `Full page (${serialized.length} chars, ${elements.length} elements) saved to ${artifact.path}; first 40 elements and 2,000 text chars shown.`,
        });
      }
      case 'browser_console':
      case 'browser_network': {
        const entries = Array.isArray(d.entries) ? d.entries : [];
        if (!artifactPath || (!options.outPath && entries.length <= LOG_INLINE_ENTRIES)) return text(data);
        const artifact = this.artifacts.write(artifactPath, json(entries));
        const stats = tool === 'browser_console' ? summarizeConsole(entries) : summarizeNetwork(entries);
        return text({
          tabId: d.tabId,
          artifact,
          ...stats,
          recent: entries.slice(-10),
          summary: `${entries.length} ${tool === 'browser_console' ? 'console entries' : 'requests'} saved to ${artifact.path}; counts and the last 10 shown.`,
        });
      }
      case 'browser_perf_trace': {
        if (d.tracing === true || !artifactPath || d.action === 'start' || (!streamedArtifact && d.vitals === undefined)) return text(data);
        let artifact = streamedArtifact;
        let events = [];
        let note;
        if (artifact && artifact.bytes > SUMMARY_PARSE_MAX_BYTES) {
          // Too large to parse and redact safely on the server thread: keep nothing raw.
          discardArtifact(artifact.path);
          note = `Raw trace (${Math.round(artifact.bytes / 1024 / 1024)} MB) was too large to redact and was discarded; trace a shorter window for bottlenecks.`;
          artifact = this.artifacts.write(artifactPath, json({ engine: d.engine, vitals: d.vitals, longTasks: d.longTasks, note }));
        } else if (artifact && artifact.bytes > TRACE_KEEP_RAW_MAX_BYTES) {
          // Sanitizing every string of a big trace blocks the server for seconds: keep
          // the summary only (bottlenecks still come from the parsed events).
          events = parseTraceEvents(readArtifact(artifact.path));
          discardArtifact(artifact.path);
          note = `Raw trace (${Math.round(artifact.bytes / 1024 / 1024)} MB) is over ${TRACE_KEEP_RAW_MAX_BYTES / 1024 / 1024} MB, so only this summary is kept; trace a shorter window to keep the raw events.`;
          artifact = this.artifacts.write(artifactPath, json({ engine: d.engine, vitals: d.vitals, longTasks: d.longTasks, note }));
        } else if (artifact) {
          events = parseTraceEvents(readArtifact(artifact.path));
          // Trace events carry request URLs (query tokens etc.): rewrite the file redacted.
          artifact = this.artifacts.write(artifact.path, JSON.stringify({ traceEvents: safeForModel(events) }));
        } else {
          artifact = this.artifacts.write(artifactPath, json({ engine: d.engine, vitals: d.vitals, longTasks: d.longTasks }));
        }
        const summary = summarizeTrace(events, d);
        return text({ tabId: d.tabId, artifact, ...summary, ...(note ? { note } : {}) });
      }
      case 'browser_lighthouse': {
        if (!artifactPath) return text(data);
        const scorecard = scoreAudit(d);
        const artifact = this.artifacts.write(artifactPath, json({ ...d, scores: scorecard.scores }));
        return text({ tabId: d.tabId, title: d.title, ...scorecard, artifact, metrics: d.metrics });
      }
      case 'browser_heapsnapshot': {
        // A raw V8 snapshot holds every JS string on the page (tokens, cookie copies,
        // form values), so only the redacted summary is ever kept on disk.
        let raw = JSON.stringify(d);
        let tooBig;
        if (streamedArtifact) {
          if (streamedArtifact.bytes > SUMMARY_PARSE_MAX_BYTES) {
            raw = '';
            tooBig = `Heap snapshot (${Math.round(streamedArtifact.bytes / 1024 / 1024)} MB) is too large to analyse on the server; only the extension's heap totals are shown.`;
          } else {
            raw = readArtifact(streamedArtifact.path);
          }
          discardArtifact(streamedArtifact.path);
        }
        // Parse once; the reply shows the top entries, the file keeps up to 500.
        const full = summarizeHeap(raw, d, 500);
        if (tooBig) full.note = [tooBig, full.note].filter(Boolean).join(' ');
        const summary = { ...full, topConstructors: full.topConstructors.slice(0, 15) };
        const target = streamedArtifact?.path ?? artifactPath;
        const artifact = target
          ? this.artifacts.write(target, json({ ...full, note: [full.note, 'Raw heap data is not retained (it contains page secrets).'].filter(Boolean).join(' ') }))
          : null;
        return text({ tabId: d.tabId, artifact, ...summary });
      }
      default:
        // Small inline results share the exported formatter (covered by model-facing.spec).
        return formatBrowserResult(tool, data ?? {});
    }
  }

  pickClient(ownerKey) {
    const openClients = [...this.clients.values()].filter(c => c.ws.isOpen());
    if (openClients.length === 0) return null;
    const ownerClient = openClients.find(c => c.groups.some(g => g.ownerKey === ownerKey));
    if (ownerClient) return ownerClient;
    return openClients.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0];
  }

  enqueue(key, task) {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tail = run.then(
      () => { if (this.queues.get(key) === tail) this.queues.delete(key); },
      () => { if (this.queues.get(key) === tail) this.queues.delete(key); },
    );
    this.queues.set(key, tail);
    return run;
  }

  dispatch(
    client,
    payload,
    timeoutMs,
    streamPath = null,
  ) {
    if (!client.ws.isOpen()) {
      return Promise.resolve({ ok: false, error: { code: 'not_connected', message: 'Browser extension disconnected.' } });
    }
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      const onTimeout = () => {
        const pending = this.pending.get(id);
        this.pending.delete(id);
        pending?.stream?.discard();
        resolve({ ok: false, error: { code: 'timeout', message: `${payload.tool} timed out after ${timeoutMs}ms.` } });
      };
      const entry = {
        id,
        browserId: client.browserId,
        ws: client.ws,
        ownerKey: payload.ownerKey,
        resolve,
        timer: setTimeout(onTimeout, timeoutMs),
        rearm: () => {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(onTimeout, timeoutMs);
          entry.timer.unref();
        },
        streamPath,
        stream: null,
      };
      entry.timer.unref();
      this.pending.set(id, entry);
      const sent = this.send(client.ws, { type: 'invoke', id, ...payload });
      if (!sent) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        resolve({ ok: false, error: { code: 'not_connected', message: 'Failed to send command to browser extension.' } });
      }
    });
  }

  applyOptimisticState(
    client,
    ownerKey,
    sessionId,
    seat,
    tool,
    tabId,
    data,
  ) {
    const now = new Date().toISOString();
    if (tool === 'browser_tab_open' && isRecord(data) && typeof data.tabId === 'number') {
      const groupId = typeof data.groupId === 'number' ? data.groupId : -1;
      const tab = {
        tabId: data.tabId,
        groupId,
        url: typeof data.url === 'string' ? data.url : 'about:blank',
        title: typeof data.title === 'string' ? data.title : '',
      };
      let group = client.groups.find(g => g.ownerKey === ownerKey);
      if (!group) {
        group = {
          sessionId,
          seat,
          ownerKey,
          groupId,
          title: makeGroupTitle(sessionId, seat, this.groupPrefix),
          color: colorForSeat(seat),
          browserId: client.browserId,
          tabs: [],
          sharedTabIds: [],
          lastActiveAt: now,
        };
        client.groups.push(group);
      } else {
        if (groupId > 0) group.groupId = groupId;
        group.lastActiveAt = now;
      }
      if (!group.tabs.some(t => t.tabId === tab.tabId)) group.tabs.push(tab);
      return;
    }

    if (tool === 'browser_navigate' && tabId !== null && isRecord(data)) {
      const group = client.groups.find(g => g.ownerKey === ownerKey);
      const tab = group?.tabs.find(t => t.tabId === tabId);
      if (tab) {
        if (typeof data.url === 'string') tab.url = data.url;
        if (typeof data.title === 'string') tab.title = data.title;
      }
      if (group) group.lastActiveAt = now;
      return;
    }

    if (tool === 'browser_tab_close' && tabId !== null) {
      const group = client.groups.find(g => g.ownerKey === ownerKey);
      if (group) {
        group.tabs = group.tabs.filter(t => t.tabId !== tabId);
        group.sharedTabIds = group.sharedTabIds.filter(id => id !== tabId);
        group.lastActiveAt = now;
        if (group.tabs.length === 0 && group.sharedTabIds.length === 0) {
          client.groups = client.groups.filter(g => g.ownerKey !== ownerKey);
        }
      }
      return;
    }

    if (tool === 'browser_group_close') {
      client.groups = client.groups.filter(g => g.ownerKey !== ownerKey);
    }
  }

  resolveResultHost(fallback, data) {
    if (isRecord(data) && typeof data.url === 'string') {
      try {
        return new URL(data.url).hostname.toLowerCase() || fallback;
      } catch {
        return fallback;
      }
    }
    return fallback;
  }

  normalizeGroups(browserId, raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!isRecord(item) || typeof item.ownerKey !== 'string') continue;
      const tabs = Array.isArray(item.tabs)
        ? item.tabs
            .filter((t) => isRecord(t) && typeof t.tabId === 'number')
            .map(t => ({
              tabId: Number(t.tabId),
              groupId: typeof t.groupId === 'number' ? t.groupId : -1,
              url: typeof t.url === 'string' ? t.url : '',
              title: typeof t.title === 'string' ? t.title : '',
              status: typeof t.status === 'string' ? t.status : undefined,
              shared: t.shared === true,
            }))
        : [];
      out.push({
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : 'adhoc',
        seat: typeof item.seat === 'string' ? item.seat : 'agent',
        ownerKey: item.ownerKey,
        groupId: typeof item.groupId === 'number' ? item.groupId : -1,
        title: typeof item.title === 'string' ? item.title : item.ownerKey,
        color: (typeof item.color === 'string' ? item.color : 'pink'),
        browserId,
        tabs,
        sharedTabIds: Array.isArray(item.sharedTabIds)
          ? item.sharedTabIds.filter((n) => typeof n === 'number')
          : [],
        lastActiveAt: typeof item.lastActiveAt === 'string' ? item.lastActiveAt : new Date().toISOString(),
      });
    }
    return out;
  }

  send(ws, msg) {
    return ws.send(JSON.stringify(msg));
  }
}

/**
 * Everything an agent can read (replies and saved files): main's model-output
 * sanitizer withholds secret-looking lines and keys, then redactDeep catches
 * header/query tokens the line check lets through.
 */
export function safeForModel(value) {
  return redactDeep(sanitizeModelResult(value));
}

export function formatBrowserResult(tool, data) {
  const screenshot = tool === 'browser_screenshot' && isRecord(data) && typeof data.data === 'string' && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(data.data);
  const structured = screenshot && isRecord(data)
    ? { ...safeForModel({ ...data, data: undefined }), data: data.data }
    : safeForModel(data);
  if (screenshot && isRecord(structured) && typeof structured.data === 'string') {
    const { data: base64Png, ...meta } = structured;
    return {
      content: [
        { type: 'image', data: base64Png, mimeType: 'image/png' },
        { type: 'text', text: JSON.stringify(meta, null, 2) },
      ],
      structuredContent: meta,
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(structured ?? {}, null, 2) }],
    structuredContent: structured,
  };
}
