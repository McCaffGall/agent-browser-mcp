#!/usr/bin/env node
// Universal CLI, HTTP/WS broker daemon, and stdio MCP entrypoint for Agent Browser.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserServer } from '../src/server.mjs';
import { runStdioBridge } from '../src/stdio.mjs';
import { PairingVault } from '../src/vault.mjs';

const ENTRY_PATH = fileURLToPath(import.meta.url);
const EXTENSION_DIR = fileURLToPath(new URL('../extension', import.meta.url));

// Flags that never take a value, so `type 5 --clear e1 hi` keeps e1 as a positional.
const BOOLEAN_FLAGS = new Set([
  'clear', 'close-tabs', 'compact', 'enter', 'full-page', 'help', 'inline', 'mobile', 'reload', 'reset',
  'rotate', 'slim', 'touch', 'write-local',
]);
const REPEATABLE_FLAGS = new Set(['header']);
const CATEGORY_ALIASES = { a11y: 'accessibility', bp: 'best-practices', perf: 'performance' };

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  const setFlag = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) flags[key] = [...(flags[key] ?? []), value];
    else flags[key] = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      setFlag(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const key = arg.slice(2);
    if (key.startsWith('no-')) {
      flags[key.slice(3)] = false;
      continue;
    }
    const next = argv[i + 1];
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
      setFlag(key, next);
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function getPort(flags) {
  const p = Number(flags.port || process.env.AGENT_BROWSER_PORT || 17788);
  if (!Number.isInteger(p) || p < 0 || p > 65535) {
    throw new Error(`Invalid port: ${flags.port}`);
  }
  return p;
}

function getBaseUrl(flags) {
  if (typeof flags.url === 'string' && flags.url.trim()) {
    return flags.url.replace(/\/mcp\/?$/, '').replace(/\/+$/, '');
  }
  return `http://127.0.0.1:${getPort(flags)}`;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

function outPathArg(flags) {
  if (flags.out === undefined) return {};
  if (typeof flags.out !== 'string' || !flags.out.trim()) throw new Error('--out requires a file path.');
  return { outPath: path.resolve(flags.out) };
}

// Reject a bad id here: JSON turns NaN into null, which navigate reads as "use my newest tab".
function tabIdArg(raw) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) throw new Error(`Expected a numeric tabId, got ${raw === undefined ? 'nothing' : `"${raw}"`}.`);
  return Number(raw);
}

function numFlag(flags, name) {
  const n = Number(flags[name]);
  if (typeof flags[name] === 'boolean' || !Number.isFinite(n)) throw new Error(`--${name} must be a number.`);
  return n;
}

function emulateArgs(flags) {
  const args = {};
  if (flags.reset) args.reset = true;
  if (flags.device !== undefined) args.device = String(flags.device);
  const viewport = {};
  if (flags.viewport !== undefined) {
    const m = /^(\d+)x(\d+)$/i.exec(String(flags.viewport));
    if (!m) throw new Error('--viewport must be <width>x<height>, for example 390x844.');
    viewport.width = Number(m[1]);
    viewport.height = Number(m[2]);
  }
  if (flags.dpr !== undefined) viewport.deviceScaleFactor = numFlag(flags, 'dpr');
  if (flags.mobile) viewport.mobile = true;
  if (flags.touch) viewport.hasTouch = true;
  if (Object.keys(viewport).length) args.viewport = viewport;
  if (flags.ua !== undefined) args.userAgent = String(flags.ua);
  if (flags.geo !== undefined) {
    const parts = String(flags.geo).split(',').map(Number);
    if (parts.length < 2 || parts.length > 3 || !parts.every(Number.isFinite)) throw new Error('--geo must be <lat>,<lng>[,<accuracy>].');
    args.geolocation = { latitude: parts[0], longitude: parts[1], ...(parts.length === 3 ? { accuracy: parts[2] } : {}) };
  }
  if (flags.network !== undefined) args.network = String(flags.network);
  if (flags.cpu !== undefined) args.cpuThrottlingRate = numFlag(flags, 'cpu');
  return args;
}

function mockRule(urlPattern, flags) {
  if (!urlPattern) throw new Error('mock add requires a <urlPattern>.');
  const rule = { urlPattern };
  if (flags.id !== undefined) rule.id = String(flags.id);
  if (flags.method !== undefined) rule.method = String(flags.method);
  if (flags.status !== undefined) rule.status = numFlag(flags, 'status');
  if (flags.header !== undefined) {
    rule.headers = {};
    for (const raw of [].concat(flags.header).map(String)) {
      const i = raw.indexOf(':');
      if (i < 1) throw new Error("--header must be 'Name: Value'.");
      rule.headers[raw.slice(0, i).trim()] = raw.slice(i + 1).trim();
    }
  }
  if (flags.body !== undefined) rule.body = String(flags.body);
  if (flags['body-file'] !== undefined) {
    const bytes = fs.readFileSync(String(flags['body-file']));
    const text = bytes.toString('utf8');
    const isText = Buffer.from(text, 'utf8').equals(bytes);
    rule.body = isText ? text : bytes.toString('base64');
    if (!isText) rule.bodyEncoding = 'base64';
  }
  if (flags.delay !== undefined) rule.delayMs = numFlag(flags, 'delay');
  if (flags.fail !== undefined) rule.failReason = String(flags.fail);
  if (flags.times !== undefined) rule.times = numFlag(flags, 'times');
  return rule;
}

function printHelp() {
  process.stdout.write(`agent-browser-mcp — Universal MV3 browser extension & MCP broker

Usage:
  agent-browser-mcp serve [--port 17788]
  agent-browser-mcp stdio [--port 17788] [--url <mcpUrl>] [--seat <name>] [--session <id>] [--slim] [--no-autostart]
  agent-browser-mcp pair [--port 17788] [--write-local] [--rotate]
  agent-browser-mcp status [--port 17788]
  agent-browser-mcp tools [--slim] [--port 17788]
  agent-browser-mcp extension-path

Browser Tool CLI:
  agent-browser-mcp open [url] [--seat <name>] [--session <id>]
  agent-browser-mcp tabs [--seat <name>] [--session <id>]
  agent-browser-mcp navigate [<tabId>] <url> [--wait load|domcontentloaded|none]
  agent-browser-mcp read <tabId> [--compact] [--max-chars N] [--out file.json]
  agent-browser-mcp find <tabId> <query> [--wait-ms 0..10000]
  agent-browser-mcp press <tabId> <ref> <ArrowDown|ArrowUp|ArrowLeft|ArrowRight|Home|End|Escape|Enter|Space>
  agent-browser-mcp click <tabId> <ref-or-selector>
  agent-browser-mcp type <tabId> <ref-or-selector> <text> [--clear] [--enter]
  agent-browser-mcp fill <tabId> '<json-fields-array>'
  agent-browser-mcp scroll <tabId> [deltaY]
  agent-browser-mcp screenshot <tabId> [--out file.png] [--full-page]
  agent-browser-mcp console <tabId> [--clear] [--out file.json]
  agent-browser-mcp network <tabId> [--clear] [--out file.json]
  agent-browser-mcp upload <tabId> <path>... [--ref <ref> | --selector <css>] [--chooser-timeout <ms>]
  agent-browser-mcp close <tabId>
  agent-browser-mcp stop
  agent-browser-mcp call <tool> '<json-args>'
  agent-browser-mcp kill [--close-tabs]
  agent-browser-mcp resume

DevTools CLI:
  agent-browser-mcp emulate <tabId> [--device iphone-15|iphone-se|pixel-8|ipad|laptop|desktop] [--viewport WxH]
                    [--dpr N] [--mobile] [--touch] [--ua <ua>] [--geo lat,lng[,acc]]
                    [--network offline|slow-3g|fast-3g|slow-4g|fast-4g|none] [--cpu 1..20] [--reset]
  agent-browser-mcp mock <tabId> add <urlPattern> [--method M] [--status N] [--header 'K: V']... [--body <text>]
                    [--body-file <path>] [--delay ms] [--fail <reason>] [--times N] [--id <id>]
  agent-browser-mcp mock <tabId> list | clear [<id>...]
  agent-browser-mcp trace <tabId> start [--reload] | stop [--out file.json]
  agent-browser-mcp audit <tabId> [--categories a11y,seo,best-practices,performance] [--out file.json]
  agent-browser-mcp heap <tabId> [--out file.json]
  agent-browser-mcp extension info | reload

Every tool command also takes --timeout <ms> (1000 to 120000).
--out paths must be inside your artifact folder, a fileRoots folder, or the temp folder (screenshot --out: anywhere).
Uploads must come from your artifact folder or a fileRoots folder (config.json).
`);
}

async function callTool(baseUrl, flags, tool, toolArgs) {
  const args = flags.timeout !== undefined ? { ...toolArgs, timeoutMs: numFlag(flags, 'timeout') } : toolArgs;
  const sessionId = String(flags.session || process.env.AGENT_BROWSER_SESSION || 'cli');
  const seat = String(flags.seat || process.env.AGENT_BROWSER_SEAT || 'agent');
  const { status, data } = await fetchJson(`${baseUrl}/call`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Via': 'cli',
      'X-Agent-Session': sessionId,
      'X-Agent-Seat': seat,
    },
    body: JSON.stringify({ tool, args, sessionId, seat }),
  });
  if (!data.ok) {
    process.stderr.write(`${JSON.stringify(data, null, 2)}\n`);
    const code = data?.error?.code;
    if (code === 'not_connected') process.exit(3);
    if (code === 'kill_switch_active' || code === 'browser_disabled' || code === 'policy_blocked' || code === 'tab_not_owned'
      || code === 'tab_limit_reached' || code === 'group_limit_reached' || code === 'extension_busy') process.exit(4);
    process.exit(status >= 400 ? 2 : 1);
  }
  return data;
}

async function main() {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const cmd = positionals[0] || 'help';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'extension-path') {
    process.stdout.write(`${EXTENSION_DIR}\n`);
    return;
  }

  if (cmd === 'serve') {
    const port = getPort(flags);
    const srv = createBrowserServer({
      port,
      extensionPath: EXTENSION_DIR,
    });
    const info = await srv.start();
    process.stdout.write(`Agent Browser MCP listening at http://127.0.0.1:${info.port}\n`);
    process.stdout.write(`  MCP HTTP:  ${info.mcpUrl}\n`);
    process.stdout.write(`  Ext WS:    ${info.wsUrl}\n`);
    process.stdout.write(`  Extension: ${info.extensionPath}\n`);
    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'stdio') {
    await runStdioBridge({
      port: getPort(flags),
      mcpUrl: typeof flags.url === 'string' ? flags.url : '',
      seat: typeof flags.seat === 'string' ? flags.seat : '',
      session: typeof flags.session === 'string' ? flags.session : '',
      autoStart: flags.autostart !== false,
      slim: Boolean(flags.slim),
      serverEntry: ENTRY_PATH,
    });
    return;
  }

  if (cmd === 'pair') {
    const port = getPort(flags);
    const baseUrl = getBaseUrl(flags);
    const rotate = Boolean(flags.rotate);
    let payload;
    try {
      const res = await fetchJson(`${baseUrl}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rotate }),
      });
      if (res.ok && res.data?.token) {
        payload = res.data;
      }
    } catch {
      // Broker not running yet; mint/read directly from PairingVault.
    }
    if (!payload) {
      const vault = new PairingVault();
      const token = rotate ? vault.rotate() : vault.token();
      payload = {
        wsUrl: `ws://127.0.0.1:${port}/ws`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        pairingHint: vault.hint(),
        extensionPath: EXTENSION_DIR,
        token,
      };
    }
    if (flags['write-local']) {
      const target = path.join(EXTENSION_DIR, 'pairing.local.json');
      fs.writeFileSync(target, `${JSON.stringify({ wsUrl: payload.wsUrl, token: payload.token }, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      payload.wroteLocal = target;
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  const baseUrl = getBaseUrl(flags);

  if (cmd === 'status') {
    const { data } = await fetchJson(`${baseUrl}/status`);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (cmd === 'tools') {
    const { data } = await fetchJson(`${baseUrl}/tools${flags.slim ? '?mode=slim' : ''}`);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (cmd === 'kill') {
    const { data } = await fetchJson(`${baseUrl}/kill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closeTabs: Boolean(flags['close-tabs']) }),
    });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (cmd === 'resume') {
    const { data } = await fetchJson(`${baseUrl}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  let out;
  switch (cmd) {
    case 'tabs':
      out = await callTool(baseUrl, flags, 'browser_tabs_list', {});
      break;
    case 'open':
      out = await callTool(baseUrl, flags, 'browser_tab_open', {
        ...(positionals[1] ? { url: positionals[1] } : {}),
        ...(typeof flags.wait === 'string' ? { wait: flags.wait } : {}),
      });
      break;
    case 'navigate':
      out = await callTool(baseUrl, flags, 'browser_navigate', {
        ...(positionals.length > 2 ? { tabId: tabIdArg(positionals[1]) } : {}),
        url: positionals.length > 2 ? positionals[2] : positionals[1],
        ...(typeof flags.wait === 'string' ? { wait: flags.wait } : {}),
      });
      break;
    case 'read':
      out = await callTool(baseUrl, flags, 'browser_read_page', {
        tabId: tabIdArg(positionals[1]),
        ...(flags.compact ? { compact: true } : {}),
        ...(flags['max-chars'] !== undefined ? { maxTextChars: Number(flags['max-chars']) } : {}),
        ...outPathArg(flags),
      });
      break;
    case 'find':
      out = await callTool(baseUrl, flags, 'browser_find', {
        tabId: tabIdArg(positionals[1]),
        query: positionals.slice(2).join(' '),
        ...(flags['wait-ms'] !== undefined ? { waitMs: Number(flags['wait-ms']) } : {}),
      });
      break;
    case 'press':
      out = await callTool(baseUrl, flags, 'browser_press', {
        tabId: tabIdArg(positionals[1]),
        ref: positionals[2],
        key: positionals[3],
      });
      break;
    case 'click': {
      const target = positionals[2] || '';
      const isRef = /^e\d+$/.test(target);
      out = await callTool(baseUrl, flags, 'browser_click', {
        tabId: tabIdArg(positionals[1]),
        ...(isRef ? { ref: target } : { selector: target }),
      });
      break;
    }
    case 'type': {
      const target = positionals[2] || '';
      const isRef = /^e\d+$/.test(target);
      out = await callTool(baseUrl, flags, 'browser_type', {
        tabId: tabIdArg(positionals[1]),
        ...(isRef ? { ref: target } : { selector: target }),
        text: positionals[3] ?? '',
        clear: Boolean(flags.clear),
        pressEnter: Boolean(flags.enter),
      });
      break;
    }
    case 'fill':
      out = await callTool(baseUrl, flags, 'browser_fill', {
        tabId: tabIdArg(positionals[1]),
        fields: JSON.parse(positionals[2] || '[]'),
      });
      break;
    case 'scroll':
      out = await callTool(baseUrl, flags, 'browser_scroll', {
        tabId: tabIdArg(positionals[1]),
        deltaY: Number(positionals[2] ?? 400),
      });
      break;
    case 'screenshot': {
      out = await callTool(baseUrl, flags, 'browser_screenshot', {
        tabId: tabIdArg(positionals[1]),
        fullPage: Boolean(flags['full-page']),
        // --out is written here, by the CLI user, so it is not limited to the broker's roots.
        ...(typeof flags.out === 'string' || flags.inline ? { inline: true } : {}),
      });
      const img = out?.result?.content?.find(c => c.type === 'image');
      if (typeof flags.out === 'string' && img?.data) {
        fs.writeFileSync(flags.out, Buffer.from(img.data, 'base64'));
        process.stdout.write(`Saved screenshot to ${flags.out}\n`);
        return;
      }
      break;
    }
    case 'console':
      out = await callTool(baseUrl, flags, 'browser_console', {
        tabId: tabIdArg(positionals[1]),
        clear: Boolean(flags.clear),
        ...outPathArg(flags),
      });
      break;
    case 'network':
      out = await callTool(baseUrl, flags, 'browser_network', {
        tabId: tabIdArg(positionals[1]),
        clear: Boolean(flags.clear),
        ...outPathArg(flags),
      });
      break;
    case 'upload':
      out = await callTool(baseUrl, flags, 'browser_upload', {
        tabId: tabIdArg(positionals[1]),
        files: positionals.slice(2).map(p => path.resolve(p)),
        ...(flags.ref !== undefined ? { ref: String(flags.ref) } : {}),
        ...(flags.selector !== undefined ? { selector: String(flags.selector) } : {}),
        ...(flags['chooser-timeout'] !== undefined ? { chooserTimeoutMs: numFlag(flags, 'chooser-timeout') } : {}),
      });
      break;
    case 'emulate':
      out = await callTool(baseUrl, flags, 'browser_emulate', { tabId: tabIdArg(positionals[1]), ...emulateArgs(flags) });
      break;
    case 'mock': {
      const action = positionals[2] || 'list';
      out = await callTool(baseUrl, flags, 'browser_mock_network', {
        tabId: tabIdArg(positionals[1]),
        action,
        ...(action === 'add' ? { rules: [mockRule(positionals[3], flags)] } : {}),
        ...(action === 'clear' && positionals.length > 3 ? { ruleIds: positionals.slice(3) } : {}),
      });
      break;
    }
    case 'trace':
      out = await callTool(baseUrl, flags, 'browser_perf_trace', {
        tabId: tabIdArg(positionals[1]),
        action: positionals[2],
        ...(flags.reload ? { reload: true } : {}),
        ...outPathArg(flags),
      });
      break;
    case 'audit':
      out = await callTool(baseUrl, flags, 'browser_lighthouse', {
        tabId: tabIdArg(positionals[1]),
        ...(typeof flags.categories === 'string'
          ? { categories: flags.categories.split(',').map(c => CATEGORY_ALIASES[c.trim().toLowerCase()] ?? c.trim()).filter(Boolean) }
          : {}),
        ...outPathArg(flags),
      });
      break;
    case 'heap':
      out = await callTool(baseUrl, flags, 'browser_heapsnapshot', { tabId: tabIdArg(positionals[1]), ...outPathArg(flags) });
      break;
    case 'extension':
      if (positionals[1] !== 'info' && positionals[1] !== 'reload') throw new Error('Usage: agent-browser-mcp extension info | reload');
      out = await callTool(baseUrl, flags, `browser_extension_${positionals[1]}`, {});
      break;
    case 'call':
      out = await callTool(baseUrl, flags, positionals[1], JSON.parse(positionals[2] || '{}'));
      break;
    case 'close':
      out = await callTool(baseUrl, flags, 'browser_tab_close', {
        tabId: tabIdArg(positionals[1]),
      });
      break;
    case 'stop':
      out = await callTool(baseUrl, flags, 'browser_group_close', {});
      break;
    default:
      process.stderr.write(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exit(1);
  }

  process.stdout.write(`${JSON.stringify(out.result?.structuredContent ?? out.result ?? out, null, 2)}\n`);
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
