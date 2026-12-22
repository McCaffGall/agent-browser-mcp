import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBrowserServer } from '../src/server.mjs';

const BIN_PATH = fileURLToPath(new URL('../bin/agent-browser-mcp.mjs', import.meta.url));

test('stdio bridge initializes with clientInfo seat detection, lists 23 tools, and opens tab in blue cursor group', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-stdio-'));
  const srv = createBrowserServer({ port: 0, homeDir: dir });
  const info = await srv.start();
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const observedInvokes = [];
  const ws = new WebSocket(`${info.wsUrl}?token=${encodeURIComponent(srv.vault.token())}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', err => reject(err), { once: true });
  });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === 'invoke') {
      observedInvokes.push(msg);
      ws.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        ok: true,
        data: { tabId: 42, groupId: 7, url: msg.args?.url || 'about:blank', title: 'Cursor Tab' },
      }));
    }
  });
  ws.send(JSON.stringify({
    type: 'hello',
    browserId: 'fake-brave',
    browserName: 'Brave',
    version: '158.0',
    extensionVersion: '0.2.0',
    groups: [],
  }));
  await new Promise(r => setTimeout(r, 40));
  t.after(() => ws.close());

  const cleanEnv = { ...process.env };
  delete cleanEnv.AGENT_BROWSER_SEAT;
  delete cleanEnv.AGENT_BROWSER_SESSION;

  const child = spawn(process.execPath, [BIN_PATH, 'stdio', '--no-autostart', '--url', info.mcpUrl], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cleanEnv,
  });
  t.after(() => child.kill());

  const rl = readline.createInterface({ input: child.stdout });
  const responses = [];
  const waiters = [];
  rl.on('line', line => {
    if (!line.trim()) return;
    const obj = JSON.parse(line);
    responses.push(obj);
    const w = waiters.shift();
    if (w) w(obj);
  });

  const rpc = msg => new Promise(resolve => {
    waiters.push(resolve);
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  });

  const initRes = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Cursor', version: '1.0' } },
  });
  assert.equal(initRes.result.serverInfo.name, 'agent-browser-mcp');

  // Notification returns nothing (HTTP 202)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const listRes = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listRes.result.tools.length, 23);

  const openRes = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'browser_tab_open', arguments: { url: 'https://example.com' } },
  });
  assert.equal(openRes.result.structuredContent.tabId, 42);
  assert.equal(observedInvokes[0].seat, 'cursor');
  assert.equal(observedInvokes[0].groupColor, 'blue');

  child.stdin.end();
  await new Promise(resolve => child.once('exit', resolve));
});

test('pair CLI generates vault token in AGENT_BROWSER_HOME without running server', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-pair-'));
  try {
    const out = execFileSync(process.execPath, [BIN_PATH, 'pair', '--port', '19999'], {
      env: { ...process.env, AGENT_BROWSER_HOME: homeDir },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.wsUrl, 'ws://127.0.0.1:19999/ws');
    assert.equal(parsed.mcpUrl, 'http://127.0.0.1:19999/mcp');
    assert.equal(parsed.token.length, 64);
    const stat = fs.statSync(path.join(homeDir, 'vault.json'));
    assert.equal(stat.mode & 0o077, 0);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CLI verbs send the DevTools and upload arguments the broker expects', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-cli-'));
  const srv = createBrowserServer({ port: 0, homeDir: dir });
  const info = await srv.start();
  const invokes = [];
  const ws = new WebSocket(`${info.wsUrl}?token=${encodeURIComponent(srv.vault.token())}`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', err => reject(err), { once: true });
  });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type !== 'invoke') return;
    invokes.push(msg);
    const data = msg.tool === 'browser_screenshot'
      ? { tabId: 5, data: 'iVBORw0KGgo=' }
      : { tabId: 5, groupId: 3, url: 'https://example.com/', title: 'T' };
    ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, data }));
  });
  ws.send(JSON.stringify({ type: 'hello', browserId: 'fake', browserName: 'Chrome', version: '1', extensionVersion: '0.5.1', controlsVersion: 1, groups: [] }));
  await new Promise(r => setTimeout(r, 40));
  t.after(async () => {
    ws.close();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cli = async (...argv) => {
    const child = spawn(process.execPath, [BIN_PATH, ...argv, '--port', String(info.port), '--session', 's', '--seat', 'claude'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const code = await new Promise(resolve => child.once('close', resolve));
    return { code, out, args: invokes.at(-1)?.args, tool: invokes.at(-1)?.tool };
  };

  assert.equal((await cli('open', 'https://example.com/')).code, 0);

  const emu = await cli('emulate', '5', '--device', 'iphone-15', '--network', 'slow-3g', '--cpu', '4', '--geo', '-33.8,151.2');
  assert.equal(emu.code, 0, emu.out);
  assert.equal(emu.args.viewport.width, 393);
  assert.equal(emu.args.cpuThrottlingRate, 4);
  assert.deepEqual(emu.args.geolocation, { latitude: -33.8, longitude: 151.2, accuracy: 100 });

  const mock = await cli('mock', '5', 'add', 'https://api.example.com/v1/*', '--status', '503', '--header', 'X-A: 1', '--header', 'X-B: 2', '--body', 'down');
  assert.equal(mock.code, 0, mock.out);
  assert.equal(mock.args.rules[0].status, 503);
  assert.deepEqual(mock.args.rules[0].headers, { 'X-A': '1', 'X-B': '2' });

  const press = await cli('press', '5', 'e2', 'Enter');
  assert.deepEqual(press.args, { tabId: 5, ref: 'e2', key: 'Enter' }, press.out);

  assert.deepEqual((await cli('trace', '5', 'start', '--reload')).args, { tabId: 5, action: 'start', reload: true });
  assert.deepEqual((await cli('audit', '5', '--categories', 'a11y,seo')).args, { tabId: 5, categories: ['accessibility', 'seo'] });

  // A boolean flag before a positional no longer swallows it.
  const typed = await cli('type', '5', '--clear', 'e1', 'hello');
  assert.deepEqual([typed.args.ref, typed.args.text, typed.args.clear], ['e1', 'hello', true]);

  const seatDir = path.join(dir, 'artifacts', 's', 'claude');
  fs.mkdirSync(seatDir, { recursive: true });
  const pdf = path.join(seatDir, 'a.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4');
  const up = await cli('upload', '5', pdf, '--selector', 'input[type=file]');
  assert.equal(up.code, 0, up.out);
  assert.equal(up.tool, 'browser_upload');
  assert.equal(up.args.files[0].name, 'a.pdf');

  const shot = path.join(dir, 'shot.png');
  assert.equal((await cli('screenshot', '5', '--out', shot)).code, 0);
  assert.equal(fs.readFileSync(shot).subarray(1, 4).toString(), 'PNG');

  const before = invokes.length;
  const badTab = await cli('navigate', 't5', 'https://example.com/');
  assert.equal(badTab.code, 1, badTab.out);
  assert.match(badTab.out, /numeric tabId/);
  assert.equal(invokes.length, before, 'a bad tab id never falls back to another tab');
  assert.equal((await cli('read', '5', '--timeout', '999999')).code, 2, '--timeout reaches the broker range check');

  const refused = await cli('upload', '5', BIN_PATH);
  assert.equal(refused.code, 4, 'policy refusals exit 4');
  assert.match(refused.out, /policy_blocked/);
});

test('stdio --slim exposes only the three slim tools', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-slim-'));
  const srv = createBrowserServer({ port: 0, homeDir: dir });
  const info = await srv.start();
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, [BIN_PATH, 'stdio', '--slim', '--url', info.mcpUrl], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  await new Promise(resolve => child.once('close', resolve));
  assert.deepEqual(JSON.parse(out).result.tools.map(x => x.name).sort(), ['browser_navigate', 'browser_read_page', 'browser_screenshot']);
});
