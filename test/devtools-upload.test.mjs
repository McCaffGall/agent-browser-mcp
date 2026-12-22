// DevTools and upload tools end to end through the standalone server: slim MCP
// mode, artifacts, self-healing errors, tab ownership, limits, streaming, and
// uploads. Uses a fake extension on the real WebSocket.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ArtifactPathError, ArtifactStore, ArtifactTooLargeError } from '../src/artifacts.mjs';
import { TAB_SCOPED_TOOL_NAMES } from '../src/broker.mjs';
import { DEFAULT_SETTINGS, SettingsStore, evaluateUrl, validateSettings } from '../src/policy.mjs';
import { BROWSER_TOOLS, SLIM_BROWSER_TOOLS, VERSION, browserErrorRecovery } from '../src/protocol.mjs';
import { sanitizeModelResult } from '../src/model-output.mjs';
import { createBrowserServer } from '../src/server.mjs';
import { parseTraceEvents, redactDeep, scoreAudit, summarizeHeap, summarizeTrace } from '../src/summarize.mjs';
import { MAX_MOCK_RULES, normalizeMockNetwork } from '../src/tool-args.mjs';

async function startHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-devtools-'));
  const srv = createBrowserServer({ port: 0, homeDir: dir });
  const info = await srv.start();
  return {
    dir,
    rt: srv,
    store: srv.settings,
    base: `http://127.0.0.1:${info.port}`,
    wsUrl: info.wsUrl,
    async close() {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Fake MV3 extension: opens tabs, records every invoke, and lets a test override per-tool replies. */
async function fakeExtension(
  wsUrl,
  token,
  reply = () => false,
) {
  const invokes = [];
  let nextTab = 100;
  const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', err => reject(err), { once: true });
  });
  const send = (frame) => ws.send(JSON.stringify(frame));
  ws.addEventListener('message', async ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type !== 'invoke') return;
    invokes.push(msg);
    if (await reply(msg, send)) return;
    if (msg.tool === 'browser_tab_open') {
      send({ type: 'result', id: msg.id, ok: true, data: { tabId: ++nextTab, groupId: 7, url: msg.args.url || 'about:blank', title: 'T' } });
      return;
    }
    send({ type: 'result', id: msg.id, ok: true, data: { tabId: msg.args.tabId, echo: msg.args } });
  });
  send({ type: 'hello', browserId: 'fake-chrome', browserName: 'Chrome', version: '158', extensionVersion: '0.3.0', groups: [] });
  await new Promise(r => setTimeout(r, 40));
  return { ws, invokes, send };
}

const call = (h, seat, tool, args = {}, extra = {}) =>
  h.rt.broker.call({ tool, args, sessionId: 'task-p2', seat, via: 'http', ...extra });

const openTab = async (h, seat, url = 'https://example.com/') => {
  const res = await call(h, seat, 'browser_tab_open', { url });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  return (res.result).structuredContent.tabId;
};

test('slim MCP mode lists exactly the 3 slim tools and rejects others with a recovery hint', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const mcp = async (query, body) =>
    (await fetch(`${h.base}/mcp${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Session': 's', 'X-Agent-Seat': 'claude' },
      body: JSON.stringify(body),
    })).json();

  const slim = await mcp('?mode=slim', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(slim.result.tools.map((x) => x.name).sort(), [...SLIM_BROWSER_TOOLS].sort());
  const full = await mcp('', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(full.result.tools.length, 23);
  const slimBytes = JSON.stringify(slim.result.tools).length;
  const fullBytes = JSON.stringify(full.result.tools).length;
  assert.ok(slimBytes * 5 < fullBytes, `slim schema ${slimBytes}B should be far smaller than full ${fullBytes}B`);

  const init = await mcp('?mode=slim', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(init.result.instructions, /Slim browser surface/);

  const rejected = await mcp('?mode=slim', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_click', arguments: { tabId: 1 } } });
  assert.equal(rejected.result.isError, true);
  assert.match(rejected.result.content[0].text, /^slim_mode:/);
  assert.match(rejected.result.content[0].text, /Recovery: .*without slim mode for browser_click/);

  const httpTools = await (await fetch(`${h.base}/tools?mode=slim`)).json();
  assert.equal(httpTools.mode, 'slim');
  assert.equal(httpTools.tools.length, 3);
});

test('every tab-scoped tool (old and new) refuses another seat\'s tab with tab_not_owned', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const claudeTab = await openTab(h, 'claude');
  await openTab(h, 'codex');
  for (const tool of ['browser_press', 'browser_emulate', 'browser_mock_network', 'browser_perf_trace', 'browser_lighthouse', 'browser_heapsnapshot']) {
    assert.ok(TAB_SCOPED_TOOL_NAMES.includes(tool), `${tool} must be tab-scoped`);
  }
  const before = ext.invokes.length;
  for (const tool of TAB_SCOPED_TOOL_NAMES) {
    const res = await call(h, 'codex', tool, { tabId: claudeTab, url: 'https://example.com/', action: 'list', device: 'laptop', text: 'x', query: 'x', fields: [] });
    assert.equal(res.ok, false, tool);
    assert.equal(res.httpStatus, 403, tool);
    assert.equal(res.error?.code, 'tab_not_owned', tool);
    assert.ok(res.error?.hint && res.error.recovery?.includes('agent-browser-mcp tabs'), tool);
  }
  assert.equal(ext.invokes.length, before, 'no tab_not_owned call may reach the extension');
});

test('self-healing errors: every code has a hint and a recovery command', async t => {
  const codes = [
    'bad_request', 'browser_disabled', 'kill_switch_active', 'not_connected', 'policy_blocked', 'tab_not_owned',
    'group_limit_reached', 'tab_limit_reached', 'extension_busy', 'slim_mode', 'artifact_too_large', 'not_supported', 'timeout', 'tool_error', 'target_blocked', 'stale_ref',
  ];
  for (const code of codes) {
    const r = browserErrorRecovery(code, { tool: 'browser_emulate', tabId: 5 });
    assert.ok(r.hint.length > 10 && r.recovery.length > 10, code);
  }
  const h = await startHarness();
  t.after(() => h.close());
  const res = await call(h, 'claude', 'browser_emulate', { tabId: 1, device: 'laptop' });
  assert.equal(res.error?.code, 'not_connected');
  assert.match(res.error.recovery, /agent-browser-mcp status/);
  assert.deepEqual(res.error.context, { tool: 'browser_emulate', tabId: 1 });
});

test('tab limit: the 6th tab in one group is refused; navigate without tabId reuses the newest tab', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());

  const first = await call(h, 'claude', 'browser_navigate', { url: 'https://example.com/a' });
  assert.equal(first.ok, true);
  assert.equal(ext.invokes.at(-1).tool, 'browser_tab_open', 'no tab yet: navigate opens one');
  const firstTab = (first.result).structuredContent.tabId;
  const second = await call(h, 'claude', 'browser_navigate', { url: 'https://example.com/b' });
  assert.equal(second.ok, true);
  assert.equal(ext.invokes.at(-1).tool, 'browser_navigate');
  assert.equal(ext.invokes.at(-1).args.tabId, firstTab);

  const blank = await call(h, 'codex', 'browser_navigate', { url: 'about:blank' });
  assert.equal(blank.error?.code, 'policy_blocked', 'navigate rewritten to tab_open keeps navigate URL rules');

  for (let i = 0; i < 3; i++) await openTab(h, 'claude');
  // 4 tabs open; 3 parallel opens race for the last slot: exactly one may win.
  const racers = await Promise.all([1, 2, 3].map(() => call(h, 'claude', 'browser_tab_open', { url: 'https://example.com/' })));
  assert.equal(racers.filter(r => r.ok).length, 1);
  assert.deepEqual(racers.filter(r => !r.ok).map(r => [r.httpStatus, r.error?.code]), [[429, 'tab_limit_reached'], [429, 'tab_limit_reached']]);
  const sixth = await call(h, 'claude', 'browser_tab_open', { url: 'https://example.com/' });
  assert.equal(sixth.httpStatus, 429);
  assert.equal(sixth.error?.code, 'tab_limit_reached');
  assert.match(sixth.error.recovery, /agent-browser-mcp close/);
  assert.equal((sixth.error.context).openTabIds.length, 5);

  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, maxTabsPerGroup: undefined }).maxTabsPerGroup, 5);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, maxTabsPerGroup: 99 }), /Max tabs/);
});

test('emulate and mock_network send only normalized, validated args to the extension', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');

  const emu = await call(h, 'claude', 'browser_emulate', { tabId: tab, device: 'iphone-15', network: 'slow-3g', cpuThrottlingRate: 4 });
  assert.equal(emu.ok, true);
  const sent = ext.invokes.at(-1).args;
  assert.equal(sent.viewport.width, 393);
  assert.equal(sent.viewport.mobile, true);
  assert.equal(sent.network.latency, 2000);
  assert.equal(sent.cpuThrottlingRate, 4);
  assert.equal(sent.device, undefined);

  const badDevice = await call(h, 'claude', 'browser_emulate', { tabId: tab, device: 'nokia' });
  assert.equal(badDevice.error?.code, 'bad_request');
  assert.match(badDevice.error.message, /iphone-15/);

  const mock = await call(h, 'claude', 'browser_mock_network', { tabId: tab, action: 'add', rules: [{ urlPattern: 'https://api.test/*', body: { users: [] } }] });
  assert.equal(mock.ok, true);
  const rule = ext.invokes.at(-1).args.rules[0];
  assert.equal(rule.status, 200);
  assert.equal(rule.headers['Content-Type'], 'application/json');
  assert.equal(rule.body, '{"users":[]}');
  assert.match(rule.id, /^mock-/);

  assert.throws(() => normalizeMockNetwork(1, { action: 'add', rules: [{ urlPattern: 'chrome://settings/*' }] }), /blocked scheme/);
  assert.throws(() => normalizeMockNetwork(1, { action: 'add', rules: Array.from({ length: MAX_MOCK_RULES + 1 }, () => ({ urlPattern: '*' })) }), /At most/);
  assert.throws(() => normalizeMockNetwork(1, { action: 'add', rules: [{ urlPattern: '*', body: 'x'.repeat(1024 * 1024 + 1) }] }), /exceeds/);
  assert.throws(() => normalizeMockNetwork(1, { action: 'add', rules: [{ urlPattern: '*', failReason: 'Nope' }] }), /failReason/);
});

test('extension reload is refused while other seats have active groups, with no force bypass', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  await openTab(h, 'codex');
  const refused = await call(h, 'claude', 'browser_extension_reload', {});
  assert.equal(refused.httpStatus, 409);
  assert.equal(refused.error?.code, 'extension_busy');
  assert.doesNotMatch(refused.error.recovery, /force/);
  const forced = await call(h, 'claude', 'browser_extension_reload', { force: true });
  assert.equal(forced.error?.code, 'extension_busy');
  assert.ok(!ext.invokes.some(i => i.tool === 'browser_extension_reload'));
  // Once the other seat's group is gone, reload goes through.
  await call(h, 'codex', 'browser_group_close', {});
  const ok = await call(h, 'claude', 'browser_extension_reload', {});
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
  assert.equal(ext.invokes.at(-1).tool, 'browser_extension_reload');
});

test('streamed heap snapshot: chunks go to a file, each chunk re-arms the timeout, reply is a summary', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const snapshot = JSON.stringify({
    snapshot: { meta: { node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'], node_types: [['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native']] }, node_count: 3 },
    nodes: [3, 0, 1, 500, 0, 0, 0, 3, 0, 2, 300, 0, 0, 0, 8, 1, 3, 40, 0, 0, 2],
    strings: ['LeakyCache', 'Detached HTMLDivElement', 'sessionCookie=SUPERSECRETVALUE'],
  });
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), async (msg, send) => {
    if (msg.tool !== 'browser_heapsnapshot') return false;
    assert.ok(msg.stream?.maxBytes > 0 && msg.stream?.chunkBytes > 0);
    const parts = [snapshot.slice(0, 40), snapshot.slice(40, 120), snapshot.slice(120)];
    for (const [seq, data] of parts.entries()) {
      await new Promise(r => setTimeout(r, 450)); // 3 x 450ms > 1000ms timeout: passes only if chunks re-arm it
      send({ type: 'chunk', id: msg.id, seq, encoding: 'utf8', data });
    }
    send({ type: 'result', id: msg.id, ok: true, streamed: true, totalBytes: snapshot.length, chunks: 3, data: { tabId: msg.args.tabId, engine: 'heap-profiler', jsHeapUsedBytes: 1234 } });
    return true;
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const res = await call(h, 'claude', 'browser_heapsnapshot', { tabId: tab, timeoutMs: 1000 });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const out = (res.result).structuredContent;
  const saved = fs.readFileSync(out.artifact.path, 'utf8');
  assert.ok(!saved.includes('SUPERSECRETVALUE'), 'raw heap strings are never kept on disk');
  assert.ok(!saved.includes('"nodes"'));
  assert.equal(JSON.parse(saved).topConstructors[0].name, 'LeakyCache');
  assert.equal(out.engine, 'heap-profiler');
  assert.equal(out.topConstructors[0].name, 'LeakyCache');
  assert.equal(out.detachedDomNodes, 1);
  assert.equal(out.jsHeapUsedBytes, 1234);
  assert.ok(!(res.result).content[0].text.includes('"nodes"'), 'raw snapshot never enters the reply');
});

test('empty chunks do not keep a call alive; a replaced socket fails its own pending calls', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), async (msg, send) => {
    if (msg.tool === 'browser_heapsnapshot') {
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, 250));
        send({ type: 'chunk', id: msg.id, seq: i, encoding: 'utf8', data: '' });
      }
      return true;
    }
    return msg.tool === 'browser_lighthouse'; // never answers
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const started = Date.now();
  const stalled = await call(h, 'claude', 'browser_heapsnapshot', { tabId: tab, timeoutMs: 1000 });
  assert.equal(stalled.error?.code, 'timeout');
  assert.ok(Date.now() - started < 1400, 'empty chunks must not re-arm the timer');

  const pending = call(h, 'claude', 'browser_lighthouse', { tabId: tab, timeoutMs: 30000 });
  await new Promise(r => setTimeout(r, 80));
  const replacement = await fakeExtension(h.wsUrl, h.rt.vault.token()); // same browserId replaces the old socket
  t.after(() => replacement.ws.close());
  const res = await pending;
  assert.equal(res.error?.code, 'not_connected');
});

test('kill switch mid-stream discards the partial artifact', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  let streamId = '';
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_perf_trace' || msg.args.action !== 'stop') return false;
    streamId = msg.id;
    send({ type: 'chunk', id: msg.id, seq: 0, encoding: 'utf8', data: '{"traceEvents":[' });
    return true;
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const outPath = path.join(h.dir, 'trace-kill.json');
  const pending = call(h, 'claude', 'browser_perf_trace', { tabId: tab, action: 'stop', outPath });
  await new Promise(r => setTimeout(r, 120));
  assert.ok(streamId);
  assert.ok(fs.existsSync(outPath), 'chunk was being written');
  h.rt.broker.killAll(false);
  const res = await pending;
  assert.equal(res.error?.code, 'kill_switch_active');
  assert.equal(fs.existsSync(outPath), false);
});

test('perf trace, audit, console: Reference over Value replies with path + semantic summary', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const trace = JSON.stringify({
    traceEvents: [
      { ph: 'M', name: 'thread_name', pid: 1, tid: 2, args: { name: 'CrRendererMain' } },
      { name: 'navigationStart', ph: 'R', ts: 1_000_000, pid: 1, tid: 2 },
      { name: 'largestContentfulPaint::Candidate', ph: 'R', ts: 4_200_000, pid: 1, tid: 2 },
      { name: 'LayoutShift', ph: 'I', ts: 2_000_000, pid: 1, tid: 2, args: { data: { weighted_score_delta: 0.3, had_recent_input: false } } },
      { name: 'RunTask', ph: 'X', ts: 2_000_000, dur: 180_000, pid: 1, tid: 2 },
      { name: 'EvaluateScript', ph: 'X', ts: 2_000_000, dur: 150_000, pid: 1, tid: 2, args: { data: { url: 'https://cdn.example.com/app.js' } } },
    ],
  });
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool === 'browser_perf_trace' && msg.args.action === 'stop') {
      send({ type: 'chunk', id: msg.id, seq: 0, encoding: 'base64', data: Buffer.from(trace).toString('base64') });
      send({ type: 'result', id: msg.id, ok: true, streamed: true, data: { tabId: msg.args.tabId, durationMs: 3000, engine: 'tracing', vitals: { inpMs: 320 } } });
      return true;
    }
    if (msg.tool === 'browser_lighthouse') {
      send({ type: 'result', id: msg.id, ok: true, data: { tabId: msg.args.tabId, url: 'https://example.com/', engine: 'cdp-audit', checks: [
        { category: 'accessibility', id: 'image-alt', title: 'Images have alt text', pass: false, weight: 10, fix: 'Add alt', items: ['img.hero'] },
        { category: 'accessibility', id: 'lang', title: 'html has lang', pass: true, weight: 10 },
        { category: 'seo', id: 'title', title: 'Has title', pass: true, weight: 5 },
      ] } });
      return true;
    }
    if (msg.tool === 'browser_console') {
      const entries = Array.from({ length: 30 }, (_, i) => ({ at: 'now', level: i % 10 === 0 ? 'error' : 'log', text: `line ${i} token=abc123secret` }));
      send({ type: 'result', id: msg.id, ok: true, data: { tabId: msg.args.tabId, entries } });
      return true;
    }
    return false;
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');

  const traced = (await call(h, 'claude', 'browser_perf_trace', { tabId: tab, action: 'stop' })).result;
  const ts = traced.structuredContent;
  assert.ok(fs.existsSync(ts.artifact.path));
  assert.equal(ts.vitals.lcpMs, 3200);
  assert.equal(ts.vitals.cls, 0.3);
  assert.equal(ts.vitals.inpMs, 320, 'extension-measured INP wins');
  assert.equal(ts.ratings.lcp, 'needs-improvement');
  assert.equal(ts.longTasks.count, 1);
  assert.match(ts.bottlenecks[0].label, /app\.js/);
  assert.ok(ts.insights.length >= 3);

  const audited = (await call(h, 'claude', 'browser_lighthouse', { tabId: tab })).result;
  assert.equal(ext.invokes.at(-1).args.categories.length, 4);
  assert.equal(audited.structuredContent.engine, 'cdp-audit');
  assert.equal(audited.structuredContent.scores.accessibility, 50);
  assert.equal(audited.structuredContent.topFixes[0].id, 'image-alt');
  assert.ok(fs.existsSync(audited.structuredContent.artifact.path));

  const logs = (await call(h, 'claude', 'browser_console', { tabId: tab })).result;
  assert.equal(logs.structuredContent.total, 30);
  assert.equal(logs.structuredContent.byLevel.error, 3);
  assert.equal(logs.structuredContent.recent.length, 10);
  const saved = fs.readFileSync(logs.structuredContent.artifact.path, 'utf8');
  assert.ok(!saved.includes('abc123secret'), 'logs are redacted before they are written');

  const escaped = await call(h, 'claude', 'browser_lighthouse', { tabId: tab, outPath: '/etc/agent-browser-audit.json' });
  assert.equal(escaped.error?.code, 'bad_request');
  assert.match(escaped.error.message, /outPath must be inside/);
  const noFile = await call(h, 'claude', 'browser_emulate', { tabId: tab, reset: true, outPath: path.join(h.dir, 'x.json') });
  assert.match(noFile.error.message, /does not write files/);
});

test('artifact store: path guard, symlink escape, size cap, pruning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-artifacts-'));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-wt-'));
  try {
    const store = new ArtifactStore({ root, maxBytes: 64, allowedRoots: () => [worktree] });
    const def = store.resolvePath({ sessionId: '../evil', seat: 'claude', tool: 'browser_screenshot', ext: '.png' });
    assert.ok(def.startsWith(root) && def.endsWith('.png'));
    assert.ok(store.resolvePath({ sessionId: 's', seat: 'c', tool: 't', ext: '.png', outPath: path.join(worktree, 'shot.png') }).startsWith(worktree));
    assert.throws(() => store.resolvePath({ sessionId: 's', seat: 'c', tool: 't', ext: '.png', outPath: 'relative.png' }), ArtifactPathError);
    assert.throws(() => store.resolvePath({ sessionId: 's', seat: 'c', tool: 't', ext: '.png', outPath: '/etc/x.png' }), ArtifactPathError);
    const link = path.join(worktree, 'escape');
    fs.symlinkSync('/etc', link);
    assert.throws(() => store.resolvePath({ sessionId: 's', seat: 'c', tool: 't', ext: '.png', outPath: path.join(link, 'x.png') }), ArtifactPathError);
    // Dangling symlink inside an allowed root pointing outside it must not be followed.
    const outside = fs.mkdtempSync(path.join(os.homedir(), '.agent-browser-outside-'));
    try {
      const dangling = path.join(worktree, 'dangling.png');
      fs.symlinkSync(path.join(outside, 'created.png'), dangling);
      assert.throws(() => store.resolvePath({ sessionId: 's', seat: 'c', tool: 't', ext: '.png', outPath: dangling }), ArtifactPathError);
      assert.throws(() => store.write(dangling, 'x'), /ELOOP|symbolic/);
      assert.equal(fs.existsSync(path.join(outside, 'created.png')), false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }

    assert.throws(() => store.write(path.join(root, 'big.json'), 'x'.repeat(65)), ArtifactTooLargeError);
    const stream = store.openStream(path.join(root, 'stream.json'));
    stream.append('x'.repeat(40), 'utf8');
    assert.throws(() => stream.append('x'.repeat(40), 'utf8'), ArtifactTooLargeError);
    assert.equal(fs.existsSync(path.join(root, 'stream.json')), false);

    const old = store.write(path.join(root, 's', 'c', 'old.json'), '{}').path;
    const fresh = store.write(path.join(root, 's', 'c', 'fresh.json'), '{}').path;
    const eightDaysAgo = (Date.now() - 8 * 86_400_000) / 1000;
    fs.utimesSync(old, eightDaysAgo, eightDaysAgo);
    assert.equal(store.prune(), 1);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('summarizers: performance-query heap census, observer trace, bare-array trace', () => {
  const live = summarizeHeap(JSON.stringify({ engine: 'performance-query', metrics: { jsHeapUsedBytes: 5e6, jsHeapTotalBytes: 8e6, domNodes: 1200 }, constructors: [] }));
  assert.deepEqual([live.jsHeapUsedBytes, live.jsHeapTotalBytes, live.nodeCount], [5e6, 8e6, 1200], 'extension metric names');
  const census = summarizeHeap(JSON.stringify({ engine: 'performance-query', metrics: { JSHeapUsedSize: 9e6, Nodes: 4000 }, constructors: [{ name: 'Array', count: 10 }, { name: 'Leak', count: 900 }] }));
  assert.equal(census.engine, 'performance-query');
  assert.equal(census.topConstructors[0].name, 'Leak');
  assert.equal(census.jsHeapUsedBytes, 9e6);
  assert.equal(census.nodeCount, 4000);
  assert.match(census.note, /census/);

  const observer = summarizeTrace([], { engine: 'observer', vitals: { lcpMs: 1200, cls: 0.02, inpMs: null }, longTasks: [{ durationMs: 120 }] });
  assert.equal(observer.ratings.lcp, 'good');
  assert.equal(observer.longTasks.count, 1);
  assert.ok(observer.insights.some(s => /INP needs a user interaction/.test(s)));

  assert.equal(parseTraceEvents('[{"name":"a"},{"name":"b"},').length, 2, 'unterminated streamed array is repaired');
  assert.deepEqual(scoreAudit({ checks: [] }).scores, {});
});

test('review fixes: mock host policy, extension_info scoping, trace redaction, new-group race, seat-scoped outPath', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const trace = JSON.stringify({ traceEvents: [
    { name: 'ResourceSendRequest', ph: 'I', ts: 1, pid: 1, tid: 2, args: { data: { url: 'https://api.example.com/v1?access_token=LEAKME123' } } },
    { name: 'ResourceSendRequest', ph: 'I', ts: 2, pid: 1, tid: 2, args: { data: { url: 'https://api.example.com/x', key: 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234', db: 'postgres://u:pa55word@db/x' } } },
  ] });
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool === 'browser_extension_info') {
      send({ type: 'result', id: msg.id, ok: true, data: {
        extensionId: 'abc', version: '0.3.0', installType: 'development', groupsCount: 2,
        attachedTabs: [101, 102], mockedTabs: [102], emulatedTabs: [], activeTraces: [102],
        recentErrors: [{ tool: 'browser_click', code: 'x', ownerKey: 'task-p2::claude' }, { tool: 'browser_type', code: 'y', ownerKey: 'task-p2::codex' }],
      } });
      return true;
    }
    if (msg.tool === 'browser_perf_trace' && msg.args.action === 'stop') {
      send({ type: 'chunk', id: msg.id, seq: 0, encoding: 'utf8', data: trace });
      send({ type: 'result', id: msg.id, ok: true, streamed: true, data: { tabId: msg.args.tabId, engine: 'tracing', vitals: {} } });
      return true;
    }
    return false;
  });
  t.after(() => ext.ws.close());
  const mine = await openTab(h, 'claude'); // 101
  await openTab(h, 'codex'); // 102

  // Mock rules need one exact host, and that host must pass the site policy.
  // Each of these could reach a host other than the one the policy check sees.
  for (const urlPattern of ['*', '*://*/*', '*.example.com/*', '*://example.com/*', 'https://ban?.com/*', 'https://example.com?x', 'https://example.com*/x', 'https://user@example.com/']) {
    const res = await call(h, 'claude', 'browser_mock_network', { tabId: mine, action: 'add', rules: [{ urlPattern }] });
    assert.equal(res.error?.code, 'bad_request', urlPattern);
  }
  const denied = await call(h, 'claude', 'browser_mock_network', { tabId: mine, action: 'add', rules: [{ urlPattern: 'https://vault.bitwarden.com/api/*' }] });
  assert.equal(denied.error?.code, 'policy_blocked');
  const dotted = await call(h, 'claude', 'browser_mock_network', { tabId: mine, action: 'add', rules: [{ urlPattern: 'https://vault.bitwarden.com./api/*' }] });
  assert.equal(dotted.error?.code, 'bad_request');
  // A trailing-dot hostname is the same site and stays denied.
  assert.equal(evaluateUrl('https://vault.bitwarden.com./', DEFAULT_SETTINGS).allowed, false);
  assert.equal(evaluateUrl('https://x.1password.com../', DEFAULT_SETTINGS).allowed, false);
  assert.throws(() => normalizeMockNetwork(1, { action: 'add', rules: [{ urlPattern: 'https://a.test/' + '*/'.repeat(9) }] }), /wildcards/);

  // extension_info shows only the caller's own tabs and errors.
  const info = (await call(h, 'claude', 'browser_extension_info', {})).result;
  assert.deepEqual(info.structuredContent.attachedTabs, [mine]);
  assert.deepEqual(info.structuredContent.mockedTabs, []);
  assert.deepEqual(info.structuredContent.recentErrors, [{ tool: 'browser_click', code: 'x' }]);

  // Raw trace files are rewritten with secrets redacted.
  const traced = (await call(h, 'claude', 'browser_perf_trace', { tabId: mine, action: 'stop' })).result;
  const raw = fs.readFileSync(traced.structuredContent.artifact.path, 'utf8');
  assert.ok(!raw.includes('LEAKME123'));
  assert.equal(JSON.parse(raw).traceEvents.length, 2, 'trace structure is kept');
  assert.ok(!raw.includes('sk-proj-ABCDEFGH') && !raw.includes('pa55word'), 'main model-output sanitizer also runs on trace files');

  // A seat cannot point outPath into another seat's artifact folder (unless it is also under temp).
  const store = new ArtifactStore({ root: path.join(h.dir, 'artifacts') });
  assert.ok(store.rootsFor('task-p2', 'claude').includes(store.seatDir('task-p2', 'claude')));
  assert.ok(!store.rootsFor('task-p2', 'claude').includes(store.seatDir('task-p2', 'codex')));
  assert.ok(!store.rootsFor('task-p2', 'claude').includes(store.root));

  // Two brand-new seats racing for the last group slot: exactly one wins.
  h.store.patch({ maxGroups: 3 });
  const [a, b] = await Promise.all([call(h, 'gem', 'browser_tab_open', { url: 'https://example.com/' }), call(h, 'agy', 'browser_tab_open', { url: 'https://example.com/' })]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  assert.equal((a.ok ? b : a).error?.code, 'group_limit_reached');
});

test('second review: redactDeep redacts by key, seat folders never collide, extension_busy re-checked in queue', async t => {
  const red = redactDeep({ password: 'hunter2', token: 'abc123', api_key: 'k1', nested: { Authorization: 'x', ok: 'fine', 'https://a.test/?token=zz': 1 }, flag: true });
  assert.equal(red.password, '[redacted]');
  assert.equal(red.token, '[redacted]');
  assert.equal(red.api_key, '[redacted]');
  assert.equal((red.nested).Authorization, '[redacted]');
  assert.equal((red.nested).ok, 'fine');
  assert.ok(!JSON.stringify(red).includes('zz'), 'object keys are redacted too');
  assert.equal(red.flag, true);

  const store = new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-seat-')) });
  t.after(() => fs.rmSync(store.root, { recursive: true, force: true }));
  assert.notEqual(store.seatDir('s', 'a/b'), store.seatDir('s', 'a_b'));
  assert.equal(path.basename(store.seatDir('s', 'claude')), 'claude');

  // Reload queued behind a new seat's first tab open sees that group and refuses.
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), async (msg, send) => {
    if (msg.tool !== 'browser_tab_open') return false;
    await new Promise(r => setTimeout(r, 100));
    send({ type: 'result', id: msg.id, ok: true, data: { tabId: 555, groupId: 9, url: msg.args.url, title: 'T' } });
    return true;
  });
  t.after(() => ext.ws.close());
  const [opened, reload] = await Promise.all([
    call(h, 'codex', 'browser_tab_open', { url: 'https://example.com/' }),
    new Promise(r => setTimeout(r, 20)).then(() => call(h, 'claude', 'browser_extension_reload', {})),
  ]);
  assert.equal(opened.ok, true);
  assert.equal(reload.error?.code, 'extension_busy');
  assert.equal(reload.httpStatus, 409);
  assert.ok(!ext.invokes.some(i => i.tool === 'browser_extension_reload'));
});

test('third review: short bearer tokens in extension errors are redacted', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_click') return false;
    send({ type: 'result', id: msg.id, ok: false, error: { code: 'tool_error', message: 'Bearer abcdefgh failed' } });
    return true;
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const res = await call(h, 'claude', 'browser_click', { tabId: tab, ref: 'e1' });
  assert.equal(res.ok, false);
  assert.ok(!res.error.message.includes('abcdefgh'), res.error.message);
});

test('final review: a slow open never blocks other seats; reservations keep limits exact; big traces keep a summary only', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  let nextTab = 900;
  const big = JSON.stringify({ traceEvents: [
    { name: 'RunTask', ph: 'X', ts: 1, dur: 200_000, pid: 1, tid: 2 },
    { name: 'Pad', ph: 'I', ts: 2, pid: 1, tid: 2, args: { pad: 'x'.repeat(9 * 1024 * 1024) } },
  ] });
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), async (msg, send) => {
    if (msg.tool === 'browser_tab_open') {
      if (msg.ownerKey.endsWith('::slow')) await new Promise(r => setTimeout(r, 400));
      send({ type: 'result', id: msg.id, ok: true, data: { tabId: ++nextTab, groupId: 3, url: msg.args.url, title: 'T' } });
      return true;
    }
    if (msg.tool === 'browser_perf_trace' && msg.args.action === 'stop') {
      for (let i = 0; i < big.length; i += 1024 * 1024) send({ type: 'chunk', id: msg.id, seq: i, encoding: 'utf8', data: big.slice(i, i + 1024 * 1024) });
      send({ type: 'result', id: msg.id, ok: true, streamed: true, data: { tabId: msg.args.tabId, engine: 'tracing', vitals: { lcpMs: 900 } } });
      return true;
    }
    return false;
  });
  t.after(() => ext.ws.close());

  const order = [];
  const slow = call(h, 'slow', 'browser_tab_open', { url: 'https://example.com/' }).then(r => { order.push('slow'); return r; });
  await new Promise(r => setTimeout(r, 20));
  const fast = call(h, 'fast', 'browser_tab_open', { url: 'https://example.com/' }).then(r => { order.push('fast'); return r; });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ['fast', 'slow'], 'the fast seat does not wait for the slow page load');

  // One seat firing 7 parallel opens with the default limit of 5: exactly 5 succeed.
  const burst = await Promise.all(Array.from({ length: 7 }, () => call(h, 'burst', 'browser_tab_open', { url: 'https://example.com/' })));
  assert.equal(burst.filter(r => r.ok).length, 5);
  assert.ok(burst.filter(r => !r.ok).every(r => r.error?.code === 'tab_limit_reached'));

  // Deny rules written with a trailing dot still match both forms.
  const dotted = { ...DEFAULT_SETTINGS, denyDomains: ['trail.com.'] };
  assert.equal(evaluateUrl('https://trail.com/', dotted).allowed, false);
  assert.equal(evaluateUrl('https://trail.com./', dotted).allowed, false);
  assert.equal(evaluateUrl('https://ok.com/', { ...DEFAULT_SETTINGS, defaultPolicy: 'deny', allowDomains: ['ok.com.'] }).allowed, true);

  const tab = ((await fast).result).structuredContent.tabId;
  const traced = await call(h, 'fast', 'browser_perf_trace', { tabId: tab, action: 'stop' });
  assert.equal(traced.ok, true, JSON.stringify(traced.error));
  const ts = (traced.result).structuredContent;
  assert.match(ts.note, /only this summary is kept/);
  assert.ok(fs.statSync(ts.artifact.path).size < 100_000, 'raw 9 MB trace is not kept');
});

test('a seat whose group vanishes mid-open is counted as a new group (maxGroups stays exact)', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  let nextTab = 700;
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), async (msg, send) => {
    if (msg.tool !== 'browser_tab_open') return false;
    if (msg.ownerKey.endsWith('::a') && nextTab > 700) await new Promise(r => setTimeout(r, 300));
    send({ type: 'result', id: msg.id, ok: true, data: { tabId: ++nextTab, groupId: 4, url: msg.args.url, title: 'T' } });
    return true;
  });
  t.after(() => ext.ws.close());
  h.store.patch({ maxGroups: 2 });
  const first = await openTab(h, 'a');
  const slowOpen = call(h, 'a', 'browser_tab_open', { url: 'https://example.com/' }); // reserved while a still has a group
  await new Promise(r => setTimeout(r, 30));
  const closed = await call(h, 'a', 'browser_tab_close', { tabId: first }); // a's group disappears mid-open
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  const b = await call(h, 'b', 'browser_tab_open', { url: 'https://example.com/' });
  const c = await call(h, 'c', 'browser_tab_open', { url: 'https://example.com/' });
  await slowOpen;
  assert.equal(b.ok, true);
  assert.equal(c.error?.code, 'group_limit_reached', 'a\'s in-flight open still holds a group slot');
});

test('browser_upload: broker reads sanctioned files once and sends paths, sizes, hashes and bytes', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude', 'https://chat.example.com/');

  const fixtures = path.join(h.dir, 'artifacts', 'task-p2', 'claude', 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  const a = path.join(fixtures, 'synthetic-a.pdf');
  const b = path.join(fixtures, 'synthetic-b.pdf');
  fs.writeFileSync(a, '%PDF-1.4\n% synthetic fixture A\n%%EOF\n');
  fs.writeFileSync(b, '%PDF-1.4\n% synthetic fixture B, longer\n%%EOF\n');

  const res = await call(h, 'claude', 'browser_upload', { tabId: tab, files: [a, { path: b, name: 'Renamed B.pdf' }], selector: 'input[type=file]' });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const sent = ext.invokes.at(-1);
  assert.equal(sent.tool, 'browser_upload');
  assert.equal(sent.args.selector, 'input[type=file]');
  assert.equal(sent.args.chooserTimeoutMs, 5000);
  assert.equal(sent.args.files.length, 2);
  const [fa, fb] = sent.args.files;
  // The browser gets broker-owned staged copies, never the agent's own path.
  assert.notEqual(fa.path, fs.realpathSync(a));
  assert.match(fa.path, /[\\/]\.upload-staging[\\/]/);
  assert.equal(fs.readFileSync(fa.path, 'utf8'), fs.readFileSync(a, 'utf8'));
  assert.equal(fs.statSync(fa.path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(fa.path)).mode & 0o777, 0o700);
  assert.equal(path.basename(fb.path), 'Renamed B.pdf');
  assert.equal(fa.name, 'synthetic-a.pdf');
  assert.equal(fa.mimeType, 'application/pdf');
  assert.equal(fa.size, fs.statSync(a).size);
  assert.equal(Buffer.from(fa.base64, 'base64').toString(), fs.readFileSync(a, 'utf8'));
  assert.match(fa.sha256, /^[0-9a-f]{64}$/);
  assert.equal(fb.name, 'Renamed B.pdf');
  fs.writeFileSync(a, 'changed after the call');
  assert.match(fs.readFileSync(fa.path, 'utf8'), /synthetic fixture A/, 'later edits to the source never reach the staged copy');
});

test('browser_upload: paths outside the seat roots, secrets, symlink escapes and bad args never reach the extension', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const before = ext.invokes.length;

  const fixtures = path.join(h.dir, 'artifacts', 'task-p2', 'claude', 'guard');
  fs.mkdirSync(fixtures, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-upload-tmp-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const inTmp = path.join(tmpDir, 'other-seat.log');
  fs.writeFileSync(inTmp, 'x');
  const mcpJson = path.join(fixtures, '.mcp.json');
  fs.writeFileSync(mcpJson, '{}');
  fs.mkdirSync(path.join(fixtures, '.claude'));
  const claudeSettings = path.join(fixtures, '.claude', 'settings.local.json');
  fs.writeFileSync(claudeSettings, '{}');
  const outside = fileURLToPath(new URL('../package.json', import.meta.url));
  const link = path.join(fixtures, 'innocent.pdf');
  fs.symlinkSync(outside, link);
  const envFile = path.join(fixtures, '.env');
  fs.writeFileSync(envFile, 'X=1');
  fs.mkdirSync(path.join(fixtures, '.ssh'));
  const sshFile = path.join(fixtures, '.ssh', 'notes.txt');
  fs.writeFileSync(sshFile, 'x');
  const keyFile = path.join(fixtures, 'server.pem');
  fs.writeFileSync(keyFile, 'x');
  const ok = path.join(fixtures, 'ok.pdf');
  fs.writeFileSync(ok, '%PDF-1.4');
  const big = path.join(fixtures, 'big.pdf');
  fs.writeFileSync(big, Buffer.alloc(8 * 1024 * 1024 + 1));

  for (const p of [outside, inTmp, link, envFile, sshFile, keyFile, mcpJson, claudeSettings]) {
    const res = await call(h, 'claude', 'browser_upload', { tabId: tab, files: [p] });
    assert.equal(res.error?.code, 'policy_blocked', p);
    assert.equal(res.httpStatus, 403);
    assert.match(res.error.recovery, /artifact folder/);
  }
  const badArgs = [
    [{ files: [] }, /needs files/],
    [{ files: ['relative.pdf'] }, /absolute/],
    [{ files: [path.join(fixtures, 'missing.pdf')] }, /not found/],
    [{ files: [fixtures] }, /not a regular file/],
    [{ files: [ok, ok] }, /twice/],
    [{ files: Array.from({ length: 11 }, () => ok) }, /At most 10/],
    [{ files: [big] }, /per-file limit/],
    [{ files: [ok], ref: 'e1', selector: 'input' }, /not both/],
    [{ files: [ok], chooserTimeoutMs: 99 }, /chooserTimeoutMs/],
  ];
  for (const [args, re] of badArgs) {
    const res = await call(h, 'claude', 'browser_upload', { tabId: tab, ...args });
    assert.equal(res.error?.code, 'bad_request', JSON.stringify(args).slice(0, 80));
    assert.match(res.error.message, re);
  }
  assert.equal(ext.invokes.length, before, 'no rejected upload reached the extension');

  const other = await call(h, 'codex', 'browser_upload', { tabId: tab, files: [ok] });
  assert.equal(other.error?.code, 'tab_not_owned');
});

test('browser_upload waits at least the chooser wait plus a margin, so a slow upload is not retried into a double send', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_upload') return false;
    setTimeout(() => send({ type: 'result', id: msg.id, ok: true, data: { tabId: msg.args.tabId, uploaded: true } }), 1500);
    return true;
  });
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const dir = path.join(h.dir, 'artifacts', 'task-p2', 'claude');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'slow.pdf');
  fs.writeFileSync(f, '%PDF-1.4');
  const res = await call(h, 'claude', 'browser_upload', { tabId: tab, files: [f], chooserTimeoutMs: 500, timeoutMs: 1000 });
  assert.equal(res.ok, true, JSON.stringify(res.error));
});

test('compact reads strip values and page text before writing files, including for a legacy extension', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_read_page') return false;
    send({ type: 'result', id: msg.id, ok: true, data: {
      tabId: msg.args.tabId, title: 'Example', text: 'omit-body', url: 'https://example.com/',
      elements: [
        { ref: 'e1', tag: 'input', type: 'password', label: 'Account', value: 'omit-password', rect: { x: 2 } },
        { ref: 'e2', tag: 'input', type: 'checkbox', label: 'Remember', checked: false, disabled: true },
        { ref: 'e3', tag: 'a', label: 'Bearer QWERTY1234567890', href: 'omit-link' },
      ],
    } });
    return true;
  });
  t.after(() => ext.ws.close());
  const tabId = await openTab(h, 'codex');
  const outPath = path.join(h.dir, 'compact.json');
  const result = await call(h, 'codex', 'browser_read_page', { tabId, compact: true, outPath }, { mode: 'slim' });
  assert.equal(result.ok, true);
  assert.deepEqual(ext.invokes.at(-1)?.args, { tabId });
  const saved = fs.readFileSync(outPath, 'utf8');
  assert.doesNotMatch(saved + JSON.stringify(result), /omit-|QWERTY1234567890|"rect"/);
  assert.deepEqual(JSON.parse(saved).elements[1], { ref: 'e2', role: 'checkbox', label: 'Remember', type: 'checkbox', checked: false, disabled: true });
  assert.equal((await call(h, 'codex', 'browser_read_page', { tabId, compact: 'true' })).error?.code, 'bad_request');
});

test('a bounded find repeats only empty reads, stops on success, and never retries a failure or action', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  let probe = 0;
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool === 'browser_find') {
      probe++;
      if (msg.args.query === 'fail') send({ type: 'result', id: msg.id, ok: false, error: { code: 'tool_error', message: 'fixture' } });
      else send({ type: 'result', id: msg.id, ok: true, data: { matches: probe === 2 ? [{ ref: 'e5' }] : [] } });
      return true;
    }
    return false;
  });
  t.after(() => ext.ws.close());
  const tabId = await openTab(h, 'agy');
  const find = (query, waitMs) => call(h, 'agy', 'browser_find', { tabId, query, waitMs });
  const res = await find('Ready', 1000);
  assert.equal((res.result).structuredContent.matches[0].ref, 'e5');
  assert.equal(probe, 2);
  assert.deepEqual(ext.invokes.at(-1)?.args, { tabId, query: 'Ready' });
  assert.equal((await find('fail', 500)).error?.code, 'tool_error');
  assert.equal(probe, 3);
  assert.equal((await find('missing', 120)).error?.code, 'timeout');
  const count = ext.invokes.length;
  for (const value of [-1, 1.5, 10001, '400', null]) assert.equal((await find('Q', value)).error?.code, 'bad_request');
  assert.equal(ext.invokes.length, count);
  await call(h, 'agy', 'browser_click', { tabId, ref: 'e5', waitMs: 200 });
  assert.equal(ext.invokes.filter(i => i.tool === 'browser_click').length, 1);
});

test('wait stops on a denied redirect, group revocation or kill switch, including between probes', async t => {
  for (const reason of ['policy_blocked', 'tab_not_owned', 'kill_switch_active']) {
    const h = await startHarness();
    t.after(() => h.close());
    const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
      if (msg.tool !== 'browser_find') return false;
      send({ type: 'result', id: msg.id, ok: true, data: { matches: [] } });
      if (reason === 'kill_switch_active') h.store.patch({ killSwitch: true });
      else send({ type: 'state_sync', browserId: 'fake-chrome', groups: reason === 'tab_not_owned' ? [] : [{
        ownerKey: msg.ownerKey, sessionId: 'task-p2', seat: 'agy', groupId: 7, sharedTabIds: [],
        tabs: [{ tabId: msg.args.tabId, groupId: 7, url: 'https://blocked.example/', title: 'Blocked' }],
      }] });
      return true;
    });
    t.after(() => ext.ws.close());
    const tabId = await openTab(h, 'agy');
    h.store.patch({ denyDomains: ['blocked.example'] });
    const result = await call(h, 'agy', 'browser_find', { tabId, query: '#ready', waitMs: 600 });
    assert.equal(result.error?.code, reason);
    assert.equal(result.httpStatus, 403);
    assert.equal(ext.invokes.filter(i => i.tool === 'browser_find').length, 1);
  }
});

test('targeted keys require positive runtime support, an owned tab and a single unmodified key', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const tabId = await openTab(h, 'claude');
  const press = (ref, key) => call(h, 'claude', 'browser_press', { tabId, ref, key });
  for (const [ref, key] of [['e2', 'Control+L'], ['e2', 'F12'], ['e2', 'Tab'], ['', 'Enter'], ['#other', 'Escape']]) {
    assert.equal((await press(ref, key)).error?.code, 'bad_request');
  }
  assert.equal((await press('e2', 'Enter')).error?.code, 'not_supported');
  assert.equal((await call(h, 'claude', 'browser_press', { tabId, ref: 'e2', key: 'Enter' }, { mode: 'slim' })).error?.code, 'slim_mode');
  assert.equal(ext.invokes.length, 1);
});

test('find checks the evaluated origin before tab sync and keeps it out of public results', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_find') return false;
    const url = msg.args.query === 'allowed' ? 'https://allowed.example' : 'https://blocked.example';
    const matches = msg.args.query === 'empty' ? [] : [{ ref: 'e1', text: 'fixture match' }];
    send({ type: 'result', id: msg.id, ok: true, data: { tabId: msg.args.tabId, url, matches } });
    return true;
  });
  t.after(() => ext.ws.close());
  const tabId = await openTab(h, 'codex');
  h.store.patch({ denyDomains: ['blocked.example'] });
  for (const query of ['blocked', 'empty']) {
    const result = await call(h, 'codex', 'browser_find', { tabId, query, waitMs: 600 });
    assert.equal(result.error?.code, 'policy_blocked');
    assert.equal(result.httpStatus, 403);
    assert.doesNotMatch(JSON.stringify(result), /fixture match/);
  }
  assert.equal(ext.invokes.filter(i => i.tool === 'browser_find').length, 2);
  const ok = await call(h, 'codex', 'browser_find', { tabId, query: 'allowed' });
  assert.equal((ok.result).structuredContent.matches[0].ref, 'e1');
  assert.doesNotMatch(JSON.stringify(ok.result), /allowed\.example/);
});

test('a denied final read URL is blocked before any preview or file is returned', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token(), (msg, send) => {
    if (msg.tool !== 'browser_read_page') return false;
    send({ type: 'result', id: msg.id, ok: true, data: {
      tabId: msg.args.tabId, url: 'https://blocked.example/landing', text: 'restricted fixture', elements: [],
    } });
    return true;
  });
  t.after(() => ext.ws.close());
  const tabId = await openTab(h, 'codex');
  h.store.patch({ denyDomains: ['blocked.example'] });
  const outPath = path.join(h.dir, 'redirect.json');
  const result = await call(h, 'codex', 'browser_read_page', { tabId, outPath });
  assert.equal(result.error?.code, 'policy_blocked');
  assert.doesNotMatch(JSON.stringify(result), /restricted fixture/);
  assert.equal(fs.existsSync(outPath), false);
});

test('fileRoots from config.json lets the owner approve an extra upload and output folder', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const tab = await openTab(h, 'claude');
  const project = fs.mkdtempSync(path.join(os.homedir(), '.agent-browser-root-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const pdf = path.join(project, 'report.pdf');
  const env = path.join(project, '.env');
  fs.writeFileSync(pdf, '%PDF-1.4');
  fs.writeFileSync(env, 'X=1');
  const upload = file => call(h, 'claude', 'browser_upload', { tabId: tab, files: [file] });

  assert.equal((await upload(pdf)).error?.code, 'policy_blocked', 'not approved yet');
  h.store.patch({ fileRoots: [project] });
  assert.equal((await upload(pdf)).ok, true);
  assert.equal((await upload(env)).error?.code, 'policy_blocked', 'secret-looking files stay refused inside an approved root');
  const read = await call(h, 'claude', 'browser_read_page', { tabId: tab, outPath: path.join(project, 'page.json') });
  assert.equal(read.ok, true, JSON.stringify(read.error));
  assert.ok(fs.existsSync(path.join(project, 'page.json')));

  // A relative path or the filesystem root never becomes an approved folder.
  assert.deepEqual(validateSettings({ fileRoots: ['/', 'relative', 7, `${project}/`] }).fileRoots, [project]);
  assert.deepEqual(validateSettings({ fileRoots: 'nope' }).fileRoots, []);
});

test('the MCP tool list and the extension handlers name exactly the same tools', () => {
  const handlers = fs.readFileSync(new URL('../extension/lib/cdp-actions.js', import.meta.url), 'utf8');
  const execute = handlers.slice(handlers.indexOf("if (tool === 'browser_tabs_list')"));
  const handled = new Set([...execute.matchAll(/(?:case |tool === )'(browser_[a-z_]+)'/g)].map(m => m[1]));
  assert.deepEqual([...handled].sort(), BROWSER_TOOLS.map(tool => tool.name).sort());
});

test('package, server and extension versions are in step', () => {
  const json = rel => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
  assert.equal(json('../package.json').version, VERSION);
  assert.equal(json('../extension/manifest.json').version, VERSION);
});

test('one out-of-range number in config.json never discards the rest of the policy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ enabled: false, denyDomains: ['bank.example'], maxTabsPerGroup: 25, maxGroups: 3 }));
  const read = new SettingsStore(file).read();
  assert.equal(read.enabled, false);
  assert.deepEqual(read.denyDomains, ['bank.example']);
  assert.equal(read.maxGroups, 3);
  assert.equal(read.maxTabsPerGroup, 5);
});

test('MCP errors recover with tool calls, because the CLI session cannot reach an MCP client\'s tabs', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const ext = await fakeExtension(h.wsUrl, h.rt.vault.token());
  t.after(() => ext.ws.close());
  const mcp = await call(h, 'claude', 'browser_click', { tabId: 9, ref: 'e1' }, { via: 'mcp' });
  assert.match(mcp.error.recovery, /browser_tabs_list/);
  assert.doesNotMatch(mcp.error.recovery, /agent-browser-mcp/);
});

test('sanitizing JSON text keeps large integer ids on every supported Node version', () => {
  assert.equal(sanitizeModelResult('{"id":1234567890123456789}'), '{"id":1234567890123456789}');
  assert.doesNotMatch(String(sanitizeModelResult('{"id":1234567890123456789,"password":"hunter2"}')), /hunter2/);
});
