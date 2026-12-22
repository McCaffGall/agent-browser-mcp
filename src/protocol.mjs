// Shared protocol constants, tool schemas, tab-group naming, error recovery, and
// redaction helpers for Agent Browser MCP. Tool names and argument shapes match
// the handlers in extension/lib/cdp-actions.js.

export const VERSION = '0.5.1';

export const SEAT_GROUP_COLORS = {
  claude: 'orange',
  codex: 'green',
  agy: 'purple',
  antigravity: 'purple',
  cursor: 'blue',
  copilot: 'cyan',
  windsurf: 'cyan',
  hermes: 'yellow',
};

export function colorForSeat(seat) {
  const base = String(seat || '').trim().toLowerCase().replace(/-\d+$/, '');
  return SEAT_GROUP_COLORS[base] ?? 'pink';
}

export function makeOwnerKey(sessionId, seat) {
  const cleanSession = String(sessionId || '').trim() || 'adhoc';
  const cleanSeat = String(seat || '').trim() || 'agent';
  return `${cleanSession}::${cleanSeat}`;
}

export function makeGroupTitle(sessionId, seat, prefix = 'Agent') {
  const cleanPrefix = (String(prefix || 'Agent').trim() || 'Agent').slice(0, 10);
  const cleanSeat = (String(seat || '').trim() || 'agent').slice(0, 12);
  const cleanSession = String(sessionId || '').trim() || 'adhoc';
  const overhead = cleanPrefix.length + 6 + cleanSeat.length; // "<prefix> · <session> · <seat>"
  const maxSession = Math.max(4, 36 - overhead);
  const shortSession =
    cleanSession.length > maxSession ? `${cleanSession.slice(0, maxSession - 1)}…` : cleanSession;
  return `${cleanPrefix} · ${shortSession} · ${cleanSeat}`.slice(0, 36);
}

/** Scrub bearer tokens, cookies, auth headers, and secret query/key-value pairs. */
export function redactSensitiveText(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9._~+/=-]+/gi, 'Basic [redacted]')
    .replace(/\b(authorization|cookie|set-cookie|x-api-key)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(
      /\b(access_token|refresh_token|api[_-]?key|token|password|passwd|secret|auth)(["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi,
      '$1$2[redacted]',
    )
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, '[redacted]');
}

/**
 * Slim MCP surface (/mcp?mode=slim): enough to look at a page without
 * paying every full tool schema on every turn. No arbitrary JS eval by design:
 * it would bypass the extension's redaction of passwords, cookies and tokens.
 */
export const SLIM_BROWSER_TOOLS = [
  'browser_navigate',
  'browser_read_page',
  'browser_screenshot',
];


export function parseBrowserMcpMode(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'slim' ? 'slim' : 'full';
}

/** The same recoveries as MCP tool calls: the CLI has its own session, so it cannot reach an MCP client's tabs. */
function mcpRecovery(code, ctx) {
  const tab = ctx.tabId ?? '<tabId>';
  switch (code) {
    case 'bad_request': return `Check the input schema for ${ctx.tool || 'the tool'} and call it again.`;
    case 'not_connected': return 'Ask the owner to load the extension and pair it (agent-browser-mcp pair --write-local), then retry.';
    case 'tab_not_owned': return 'Call browser_tabs_list and use a tabId from your own group, or call browser_tab_open.';
    case 'group_limit_reached': return 'Call browser_group_close when your group is finished, or wait for another agent to finish.';
    case 'tab_limit_reached': return 'Call browser_tabs_list, then browser_tab_close, or navigate an existing tab instead.';
    case 'slim_mode': return `Use browser_navigate, browser_read_page, or browser_screenshot, or ask the owner to connect without slim mode for ${ctx.tool ?? 'this tool'}.`;
    case 'extension_busy': return 'Wait until the other groups close, or ask the owner to reload the extension from chrome://extensions.';
    case 'stale_ref':
    case 'target_blocked': return `Call browser_read_page with tabId ${tab} and compact: true.`;
    case 'not_supported': return 'Call browser_extension_info, then ask the owner to reload the extension.';
    case 'timeout': return `Call browser_read_page with tabId ${tab} to confirm the tab is alive, then retry (raise timeoutMs for traces, audits, and heap snapshots).`;
    case 'tool_error': return `Call browser_read_page with tabId ${tab} to check the page, or browser_console for page errors, then retry.`;
    default: return null;
  }
}

/** Hint + exact recovery command for each error code (shared by broker, CLI docs and tests). */
export function browserErrorRecovery(code, ctx = {}) {
  const base = cliRecovery(code, ctx);
  const recovery = ctx.via === 'mcp' ? mcpRecovery(code, ctx) : null;
  return recovery ? { ...base, recovery } : base;
}

function cliRecovery(code, ctx) {
  const tab = ctx.tabId ?? '<tabId>';
  switch (code) {
    case 'bad_request':
      return {
        hint: 'The tool name or its arguments are invalid.',
        recovery: ctx.tool ? `agent-browser-mcp help  # check the arguments for ${ctx.tool}` : 'agent-browser-mcp help',
      };
    case 'browser_disabled':
      return {
        hint: 'Agent browser access is turned off (enabled: false in config.json).',
        recovery: 'Owner: set enabled to true in config.json and restart the broker.',
      };
    case 'kill_switch_active':
      return {
        hint: 'The owner pressed the browser Kill Switch; every agent tab group is stopped.',
        recovery: 'Wait for the owner to resume it from the local control page; do not retry in a loop.',
      };
    case 'not_connected':
      return {
        hint: 'No paired browser extension is connected.',
        recovery: 'agent-browser-mcp status  # if disconnected, the owner loads the extension and runs agent-browser-mcp pair',
      };
    case 'policy_blocked':
      return {
        hint: 'The URL is blocked by the browser site policy (deny rules always win).',
        recovery: 'Use an allowed URL, or ask the owner to change allowDomains/denyDomains in config.json.',
      };
    case 'tab_not_owned':
      return {
        hint: `Tab ${tab} is not in your own tab group; agents may only drive their own tabs.`,
        recovery: 'agent-browser-mcp tabs  # use a tabId from your own group, or agent-browser-mcp open <url>',
      };
    case 'group_limit_reached':
      return {
        hint: `All ${ctx.limit ?? 'allowed'} concurrent agent tab groups are in use.`,
        recovery: 'agent-browser-mcp stop  # close your finished group, then retry',
      };
    case 'tab_limit_reached':
      return {
        hint: `Your tab group already has ${ctx.limit ?? 5} tabs open (tab hygiene limit).`,
        recovery: 'agent-browser-mcp tabs && agent-browser-mcp close <tabId>  # or navigate an existing tab instead',
      };
    case 'extension_busy':
      return {
        hint: 'Other agents are using the browser; reloading the extension would drop their debugger sessions, mocks and emulation.',
        recovery: 'Wait until the other groups close (agent-browser-mcp status shows them), or ask the owner to reload the extension from chrome://extensions.',
      };
    case 'slim_mode':
      return {
        hint: `${ctx.tool ?? 'This tool'} is not exposed on the slim MCP surface.`,
        recovery: `Use the full endpoint (/mcp without ?mode=slim) or the CLI: agent-browser-mcp ${cliVerbFor(ctx.tool)} ...`,
      };
    case 'artifact_too_large':
      return {
        hint: `The output exceeded the ${ctx.limit ? `${Math.round(ctx.limit / 1024 / 1024)} MB ` : ''}artifact cap and was not saved.`,
        recovery: 'Narrow the capture (shorter trace, smaller page, no fullPage) and retry.',
      };
    case 'stale_ref':
      return {
        hint: 'The page replaced or removed this control. Inspect the current refs and confirm the intended target before acting.',
        recovery: `agent-browser-mcp read ${tab} --compact`,
      };
    case 'target_blocked':
      return {
        hint: 'The control is hidden, disabled, covered, or lost focus. Inspect the page before proceeding.',
        recovery: `agent-browser-mcp read ${tab} --compact`,
      };
    case 'not_supported':
      return {
        hint: 'The running extension has not confirmed this capability. A manifest version alone does not verify the loaded code.',
        recovery: 'agent-browser-mcp status  # check runtime capabilities and coordinate any reload with the owner',
      };
    case 'timeout':
      return {
        hint: `${ctx.tool ?? 'The action'} did not finish in time (page busy, slow network, or the tab was closed).`,
        recovery: `agent-browser-mcp read ${tab}  # confirm the tab is alive, then retry (raise --timeout for traces/heap snapshots)`,
      };
    default:
      return {
        hint: 'The browser reported an error while running the tool.',
        recovery: `agent-browser-mcp read ${tab}  # check the page state, then retry; agent-browser-mcp console ${tab} for page errors`,
      };
  }
}

const CLI_VERBS = {
  browser_tabs_list: 'tabs',
  browser_tab_open: 'open',
  browser_tab_close: 'close',
  browser_navigate: 'navigate',
  browser_read_page: 'read',
  browser_find: 'find',
  browser_press: 'press',
  browser_click: 'click',
  browser_type: 'type',
  browser_fill: 'fill',
  browser_scroll: 'scroll',
  browser_screenshot: 'screenshot',
  browser_console: 'console',
  browser_network: 'network',
  browser_group_close: 'stop',
  browser_emulate: 'emulate',
  browser_mock_network: 'mock',
  browser_perf_trace: 'trace',
  browser_lighthouse: 'audit',
  browser_heapsnapshot: 'heap',
  browser_extension_info: 'extension info',
  browser_extension_reload: 'extension reload',
  browser_upload: 'upload',
};

export function cliVerbFor(tool) {
  return (tool && CLI_VERBS[tool]) || 'help';
}

/** Tools whose extension result may arrive as chunk frames before the final result. */
export const STREAMED_BROWSER_TOOLS = new Set([
  'browser_perf_trace',
  'browser_heapsnapshot',
]);

/** Per-chunk payload size the extension should target (well under the 16 MB WS frame cap). */
export const BROWSER_STREAM_CHUNK_BYTES = 1024 * 1024;

const OUT_PATH_SCHEMA = { type: 'string', description: 'Optional absolute file path (inside your artifact folder, a configured fileRoots folder, or the temp folder) to write the output to.' };
const TIMEOUT_SCHEMA = { type: 'integer', description: 'Optional timeout override in ms (1000-120000).' };
export const CONTROL_KEYS = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape', 'Enter', 'Space'];

export const BROWSER_TOOLS = [
  {
    name: 'browser_tabs_list',
    description: 'List tabs inside your own agent tab group (and any tabs the owner explicitly shared with you).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_tab_open',
    description: 'Open a new background tab inside your own named, colored tab group without stealing focus or switching the owner active tab.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target http:// or https:// URL (optional, defaults to about:blank).' },
        wait: { type: 'string', enum: ['load', 'domcontentloaded', 'none'], description: 'Wait mode after navigation (default load).' },
      },
    },
  },
  {
    name: 'browser_tab_close',
    description: 'Close a tab in your own tab group (owner-shared tabs are unshared rather than closed).',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: { tabId: { type: 'integer' } },
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate an owned tab to an http:// or https:// URL. Omit tabId to reuse your newest tab, or open one in your group if you have none.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        tabId: { type: 'integer' },
        url: { type: 'string' },
        wait: { type: 'string', enum: ['load', 'domcontentloaded', 'none'] },
      },
    },
  },
  {
    name: 'browser_read_page',
    description: 'Read page metadata, compact visible text, and indexed interactive elements (ref e1, e2, ...) from an owned tab. Password values are always redacted. Large pages are saved to a file and summarized.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        maxTextChars: { type: 'integer', description: 'Optional max visible text chars (default 8000).' },
        compact: { type: 'boolean', description: 'Return only control refs, labels, roles and state, omitting field values, coordinates and page text.' },
        outPath: OUT_PATH_SCHEMA,
      },
    },
  },
  {
    name: 'browser_find',
    description: 'Find controls by label, text, role or CSS (#id, .class, [attr]). Optionally wait for a match without repeating any action. Check the returned target before using its ref.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'query'],
      properties: {
        tabId: { type: 'integer' },
        query: { type: 'string' },
        limit: { type: 'integer' },
        waitMs: { type: 'integer', minimum: 0, maximum: 10000, description: 'Wait up to this long for a match (default 0). Never clicks.' },
      },
    },
  },
  {
    name: 'browser_press',
    description: 'Focus a current control by ref and send one unmodified key in its tab. Requires runtime controls v1. Enter and Space can activate controls, so the same approvals as clicking apply.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'ref', 'key'],
      properties: {
        tabId: { type: 'integer' },
        ref: { type: 'string', pattern: '^e[0-9]+$' },
        key: { type: 'string', enum: CONTROL_KEYS },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by ref (from browser_read_page / browser_find), CSS selector, or viewport coordinates (x, y) via CDP mouse events.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'integer' },
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input/textarea/contenteditable element inside an owned tab via CDP Input.insertText (no OS keyboard events).',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'text'],
      properties: {
        tabId: { type: 'integer' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
        pressEnter: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_fill',
    description: 'Fill multiple form fields (inputs, textareas, selects, checkboxes, contenteditable notes) in an owned tab in one step.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'fields'],
      properties: {
        tabId: { type: 'integer' },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string' },
              selector: { type: 'string' },
              value: { type: ['string', 'boolean', 'number'] },
            },
          },
        },
      },
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll inside an owned tab using CDP mouseWheel events or an element selector.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
        selector: { type: 'string' },
        ref: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of an owned tab without focusing it. Saves the PNG to a file and returns its path (open it with your file reader); inline:true also returns the image.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        fullPage: { type: 'boolean' },
        outPath: OUT_PATH_SCHEMA,
        inline: { type: 'boolean', description: 'Also return the image in the reply (costs tokens).' },
      },
    },
  },
  {
    name: 'browser_console',
    description: 'Read buffered console logs and page errors from an owned tab (tokens/secrets redacted). Returns counts by level plus recent errors; long logs are saved to a file.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        clear: { type: 'boolean' },
        limit: { type: 'integer' },
        outPath: OUT_PATH_SCHEMA,
      },
    },
  },
  {
    name: 'browser_network',
    description: 'Read buffered network requests/responses from an owned tab (headers/query secrets redacted, no cookies/tokens). Returns counts by status plus failures; long logs are saved to a file.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        clear: { type: 'boolean' },
        limit: { type: 'integer' },
        outPath: OUT_PATH_SCHEMA,
      },
    },
  },
  {
    name: 'browser_group_close',
    description: 'Close all agent-created tabs in your tab group, unshare owner-shared tabs, and detach debuggers.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_emulate',
    description: 'Emulate a device on an owned tab: preset (iphone-15, iphone-se, pixel-8, ipad, laptop, desktop) or custom viewport/DPR, user agent, geolocation, network throttling (offline, slow-3g, fast-3g, slow-4g, fast-4g, none) and CPU slowdown. reset:true clears everything. Cleared automatically when the tab closes.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        device: { type: 'string', enum: ['iphone-15', 'iphone-se', 'pixel-8', 'ipad', 'laptop', 'desktop'] },
        viewport: {
          type: 'object',
          properties: {
            width: { type: 'integer' },
            height: { type: 'integer' },
            deviceScaleFactor: { type: 'number' },
            mobile: { type: 'boolean' },
            hasTouch: { type: 'boolean' },
          },
        },
        userAgent: { type: 'string' },
        geolocation: {
          type: 'object',
          properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, accuracy: { type: 'number' } },
        },
        network: { type: 'string', enum: ['none', 'offline', 'slow-3g', 'fast-3g', 'slow-4g', 'fast-4g'] },
        cpuThrottlingRate: { type: 'number', description: '1 = no slowdown, 4 = 4x slower (max 20).' },
        reset: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_mock_network',
    description: 'Stub or fail network requests on an owned tab for deterministic QC (CDP Fetch interception). action add|list|clear. Rules match urlPattern globs (exact http(s) host, * in the path) and are removed automatically when the tab or group closes or the Kill Switch is pressed.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'action'],
      properties: {
        tabId: { type: 'integer' },
        action: { type: 'string', enum: ['add', 'list', 'clear'] },
        rules: {
          type: 'array',
          items: {
            type: 'object',
            required: ['urlPattern'],
            properties: {
              id: { type: 'string' },
              urlPattern: { type: 'string', description: 'Glob with an exact host, e.g. https://api.example.com/v1/users*' },
              method: { type: 'string' },
              status: { type: 'integer' },
              headers: { type: 'object' },
              body: { description: 'String body, or a JSON value (sent as application/json).' },
              bodyEncoding: { type: 'string', enum: ['utf8', 'base64'] },
              delayMs: { type: 'integer' },
              failReason: { type: 'string', description: 'Network error instead of a response, e.g. Failed, TimedOut, ConnectionRefused.' },
              times: { type: 'integer', description: 'Stop matching after this many hits.' },
            },
          },
        },
        ruleIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'browser_perf_trace',
    description: 'Record a performance trace on an owned tab. action start (reload:true for a page-load trace), then action stop. Stop saves the raw trace to a file and returns LCP/CLS/INP, long tasks and the top main-thread bottlenecks.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'action'],
      properties: {
        tabId: { type: 'integer' },
        action: { type: 'string', enum: ['start', 'stop'] },
        reload: { type: 'boolean' },
        outPath: OUT_PATH_SCHEMA,
        timeoutMs: TIMEOUT_SCHEMA,
      },
    },
  },
  {
    name: 'browser_lighthouse',
    description: 'Lighthouse-style audit of an owned tab built from Chrome DevTools data (engine cdp-audit, not the Lighthouse CLI): 0-100 scores for accessibility, SEO, best practices and performance plus the top fixes. Full report saved to a file.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        categories: { type: 'array', items: { type: 'string', enum: ['accessibility', 'seo', 'best-practices', 'performance'] } },
        outPath: OUT_PATH_SCHEMA,
        timeoutMs: TIMEOUT_SCHEMA,
      },
    },
  },
  {
    name: 'browser_heapsnapshot',
    description: 'Summarize JS memory on an owned tab: heap used/total, DOM node count and the top object constructors. Raw data saved to a file. Chrome blocks full V8 heap snapshots for extensions, so this usually returns a live object census.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'integer' },
        outPath: OUT_PATH_SCHEMA,
        timeoutMs: TIMEOUT_SCHEMA,
      },
    },
  },
  {
    name: 'browser_extension_info',
    description: 'Inspect the loaded browser extension: id, version, install type, recent errors, and tabs with debugger/mocks/emulation attached.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_extension_reload',
    description: 'Reload the unpacked extension after editing its files. Refused (extension_busy) while other agents have tab groups open; it reconnects within a few seconds.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_upload',
    description:
      'Select local files into a file input on an owned tab (DOM.setFileInputFiles, with a DataTransfer fallback), then read back each name and size to prove the input holds them. Target the input itself, a <label> for it, or a button that opens a file chooser (the chooser is intercepted, so no OS dialog opens). Omit ref/selector when the page has exactly one file input. Paths must be inside your artifact folder or a folder the owner listed in fileRoots (not temp); secret-looking files are refused; up to 10 files, 8 MB each, 10 MB total. This only stages the files in the page: sending or submitting is a separate click and still follows owner gates.',
    inputSchema: {
      type: 'object',
      required: ['tabId', 'files'],
      properties: {
        tabId: { type: 'integer' },
        files: {
          type: 'array',
          description: 'Absolute local paths, or {path, name?, mimeType?} objects.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['path'],
                properties: { path: { type: 'string' }, name: { type: 'string' }, mimeType: { type: 'string' } },
              },
            ],
          },
        },
        ref: { type: 'string', description: 'Element ref from browser_read_page / browser_find.' },
        selector: { type: 'string', description: 'CSS selector for the input, its label, or the upload button.' },
        chooserTimeoutMs: { type: 'integer', description: 'Wait for a clicked button to open a file chooser (500-15000, default 5000).' },
        timeoutMs: TIMEOUT_SCHEMA,
      },
    },
  },
];

const SLIM_DESCRIPTIONS = {
  browser_navigate: 'Open or navigate your tab to a URL (omit tabId to reuse/open your own tab). Returns tabId.',
  browser_read_page: 'Read visible text and clickable element refs from your tab.',
  browser_screenshot: 'Save a PNG of your tab and return its file path.',
};

export const SLIM_TOOLS = BROWSER_TOOLS
  .filter(t => SLIM_BROWSER_TOOLS.includes(t.name))
  .map(t => ({ ...t, description: SLIM_DESCRIPTIONS[t.name] ?? t.description }));
