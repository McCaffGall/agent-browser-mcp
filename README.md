# Agent Browser MCP

A standalone, zero-dependency Chrome/Brave MV3 browser extension and universal MCP server that lets **any** AI coding agent (Claude Code, Claude Desktop, Codex, Cursor, Windsurf, Copilot, Antigravity) drive your real browser inside **isolated, colored tab groups** using your existing sign-ins — without stealing your mouse, keyboard, active tab, or window focus.

## Why This Exists

Desktop/computer-use automation hijacks your OS cursor and keyboard, so you cannot work while your agent clicks around. **Agent Browser** dispatches every action directly into a specific background tab via Chrome DevTools Protocol (`chrome.debugger` / `Input.dispatch*` / `Page.captureScreenshot`) inside that agent's own colored tab group.

- **Zero OS-input interference:** Background tabs (`active: false`), no focus stealing.
- **Per-agent isolation:** Every agent gets its own named, colored tab group (`claude` = orange, `codex` = green, `cursor` = blue, `agy` = purple, `copilot`/`windsurf` = cyan).
- **Drag-out revocation:** Dragging a tab out of an agent's group immediately revokes its access and detaches the debugger.
- **Real browser profile:** Reuses your signed-in sessions in Chrome, Brave (including Flatpak), or Edge.
- **Zero dependencies:** Pure Node.js ESM (`>=18.18.0`) + vanilla MV3 JavaScript. No `npm install`, no build step, no native messaging host binary.
- **Safety built in:** Loopback-only server with 256-bit pairing token, CSWSH origin checks, hard-blocked `chrome://`/`file://`/`javascript:` schemes, configurable domain allow/deny rules, redaction of passwords/cookies/tokens, and a 1-click **Kill Switch** in the extension popup and local dashboard (`http://127.0.0.1:17788`).

---

## 3-Step Quickstart

### 1. Clone the repo
```bash
git clone https://github.com/McCaffGall/agent-browser-mcp.git
cd agent-browser-mcp
```

### 2. Load the extension in Chrome or Brave
1. Open `chrome://extensions` or `brave://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder inside this repository.

### 3. Pair & reload once
```bash
node bin/agent-browser-mcp.mjs pair --write-local
```
Then click the **Reload (`↻`)** button on the **Agent Browser** extension card in `chrome://extensions` / `brave://extensions`.

---

## Connect Your AI Agent (Universal MCP)

The `stdio` bridge automatically starts one shared background broker on `http://127.0.0.1:17788` (if not already running) and detects the client name (`claude`, `codex`, `cursor`, etc.) so multiple agents can work in parallel in separate colored tab groups against the same browser session.

### Claude Code
```bash
claude mcp add agent-browser -- node /ABS/PATH/TO/agent-browser-mcp/bin/agent-browser-mcp.mjs stdio --seat claude
```
Or via Streamable HTTP (after running `node bin/agent-browser-mcp.mjs serve`):
```bash
claude mcp add --transport http agent-browser http://127.0.0.1:17788/mcp
```

### Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "agent-browser": {
      "command": "node",
      "args": ["/ABS/PATH/TO/agent-browser-mcp/bin/agent-browser-mcp.mjs", "stdio", "--seat", "claude"]
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.agent_browser]
command = "node"
args = ["/ABS/PATH/TO/agent-browser-mcp/bin/agent-browser-mcp.mjs", "stdio", "--seat", "codex"]
```
Or over HTTP (`http://127.0.0.1:17788/mcp` with header `X-Agent-Seat: codex`).

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "agent-browser": {
      "command": "node",
      "args": ["/ABS/PATH/TO/agent-browser-mcp/bin/agent-browser-mcp.mjs", "stdio", "--seat", "cursor"]
    }
  }
}
```

### Windsurf / VS Code Copilot / Antigravity
Point any MCP client at the stdio command:
```text
node /ABS/PATH/TO/agent-browser-mcp/bin/agent-browser-mcp.mjs stdio
```
or Streamable HTTP endpoint:
```text
http://127.0.0.1:17788/mcp
```

---

## MCP Tools (23)

**Tabs**
- `browser_tabs_list`: List tabs in your own group (plus owner-shared tabs)
- `browser_tab_open`: Open a background tab (`active: false`) in your named, colored group
- `browser_tab_close`: Close an agent tab (or unshare an owner-shared tab without closing it)
- `browser_group_close`: Close your tab group and detach debuggers

**Pages**
- `browser_navigate`: Navigate an owned tab to an `http://` or `https://` URL. Omit `tabId` to reuse your newest tab or open one
- `browser_read_page`: Read text and indexed interactive refs (`e1`, `e2`, ...). `compact: true` returns controls only
- `browser_find`: Search elements by text, role, label, or CSS selector. `waitMs` (0 to 10000) waits for a match
- `browser_press`: Send one unmodified key to a control by ref
- `browser_click`: Click via ref, CSS selector, or `(x, y)` using CDP mouse events
- `browser_type`: Type via CDP `Input.insertText` (supports `clear` and `pressEnter`)
- `browser_fill`: Fill multiple form fields in one call
- `browser_scroll`: Scroll via CDP `mouseWheel` or element selector/ref

**Evidence**
- `browser_screenshot`: Save a PNG without focusing the tab. The reply has the file path; `inline: true` also returns the image
- `browser_console`: Read redacted console logs and page errors
- `browser_network`: Read redacted network metadata (cookies/auth headers stripped)

**DevTools**
- `browser_emulate`: Device presets, viewport, user agent, geolocation, network and CPU throttling
- `browser_mock_network`: Stub or fail matching XHR/`fetch()` requests. Each rule names one exact host
- `browser_perf_trace`: Record a trace; returns LCP/CLS/INP, long tasks, and top bottlenecks
- `browser_lighthouse`: Lighthouse-style audit (0-100 scores and top fixes) built from CDP data, not the Lighthouse CLI
- `browser_heapsnapshot`: JS memory summary (heap totals, DOM nodes, top constructors)

**Files**
- `browser_upload`: Select local files into a file input, its label, or a button that opens a file chooser. This only stages the files; submitting is a separate click

**Extension development**
- `browser_extension_info`: Loaded version, install type, and your own tabs' DevTools state
- `browser_extension_reload`: Reload the unpacked extension. Refused while other agents have tab groups open. Keep **Developer mode** on, or the browser disables the extension instead of restarting it

### Slim mode

For agents that only look at pages, use `http://127.0.0.1:17788/mcp?mode=slim`, the header `X-Agent-Browser-Mode: slim`, or `stdio --slim`. The tool list is then `browser_navigate`, `browser_read_page`, and `browser_screenshot`.

### Large outputs are files

Screenshots, traces, audits, memory summaries, large page reads, and long logs are written to `~/.config/agent-browser-mcp/artifacts/<session>/<seat>/`. The reply has the path and a short summary. Text output is redacted. Screenshots are saved as captured. Raw traces and heap data stream to disk first, then are redacted or deleted when the call finishes. Files are removed after 7 days. `outPath` must be inside that folder, a `fileRoots` folder, or the system temp folder.

### Uploading files

Agents can upload only from their own artifact folder or a folder you list in `fileRoots`:

```json
{ "fileRoots": ["/home/me/project"] }
```

Secret-looking files (`.env`, keys, credentials, and files under `.ssh`, `.git`, `.aws`, and similar) are always refused. The limits are 10 files, 8 MB each, and 10 MB total. If your browser is sandboxed (Flatpak or Snap), give it read access to the artifacts folder, because it reads the staged copies there.

### Voice sharing in the popup

The extension popup also has **Share with voice (read-only)** for brokers that support voice context. This broker does not read shared voice tabs, so the button has no effect here.

## Upgrading from 0.2.0

- Stop the running broker (it keeps running after its client exits), then start it again with `serve` or your MCP client. An old broker still lists 14 tools.
- Reload the extension once after updating the files.
- `browser_screenshot` returns a file path by default. Pass `inline: true` to get the image in the reply. `screenshot --out` on the CLI works as before.
- Each agent group is limited to 5 tabs (`maxTabsPerGroup`).
- Text that looks like a secret is replaced by the whole line, not only the value.

## Safety & Configuration

Runtime state lives under `~/.config/agent-browser-mcp/` (override with `AGENT_BROWSER_HOME`):
- `vault.json` (`0600`) — 256-bit pairing token
- `config.json` (`0600`) — `enabled`, `killSwitch`, `defaultPolicy` (`allow` or `deny`), `allowDomains`, `denyDomains`, `actionTimeoutMs`, `maxGroups` (1 to 50), `maxTabsPerGroup` (1 to 20), `fileRoots`. Restart the broker after editing it by hand
- `artifacts/`: Screenshots, traces, reports, and staged uploads (7-day retention)
- `audit.jsonl` (`0600`) — Redacted action audit log

Open `http://127.0.0.1:17788` while `serve` is running (or click the **Agent Browser** extension icon) to inspect active groups, stop a single group, share your current tab with an agent, or trigger the global **Kill Switch**.

## Testing

```bash
npm test
```
