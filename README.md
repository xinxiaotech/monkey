# Monkey

**Website: https://monkey-patches.h0st.cloud** · MIT licensed

A Chrome extension that lets you rewrite any website with an AI agent. The agent inspects the live page (DOM + network), writes a patch, and persists it keyed to the origin — so on every future visit the rewrite is reapplied at `document_start`, before you see the original.

## Status

v0.1 prototype. Manifest V3, no build step, plain JS.

## Install (unpacked)

1. Open `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked**, pick this folder (`monkey/`).
3. **Enable "Allow User Scripts"** on the Monkey extension card (the toggle appears once Developer mode is on). This is Chrome's deliberate gate for `chrome.userScripts`, the API Monkey uses to run patches that bypass page CSP on sites like x.com, GitHub, and banks.
4. Click the extension icon → **Options**. Choose an auth mode:
   - **API key** — paste your Anthropic key. Pay-per-token.
   - **Local companion** — run the Node companion (see `companion/README.md`). Pick a runtime: **Codex CLI** (via `codex login`, with per-site history), **pi** (any provider you've signed into in the pi CLI — Anthropic, OpenAI, Google, OpenRouter, Groq, …), **Claude Code** (Pro/Max via `claude /login`), or **Cursor SDK** (paste your Cursor API key in Options).
5. Open any `http://` / `https://` site, click the Monkey icon → side panel opens.

## Two auth modes

| Mode      | Where the LLM call happens         | Billing                          | Setup                            |
|-----------|------------------------------------|----------------------------------|----------------------------------|
| API key   | Extension service worker → Claude  | Per-token, your API key          | Paste key in Options             |
| Companion | Local Node process → Codex CLI, pi, Claude Agent SDK, or Cursor SDK | Your Codex login, pi providers (`/login` in the pi CLI), Claude Pro/Max, or Cursor usage | `cd companion && pnpm install && pnpm start` — see `companion/README.md` for auth setup |

In companion mode the **same browser tools** are exposed to the agent (as MCP for Codex / Claude Code / Cursor, or native SDK tools for pi). Tool handlers call back into the extension over SSE, so all DOM/network inspection and patch storage still happens inside the browser — the companion is purely the agent loop + auth.

## How it works

```
┌───────────────────────────────────────────────────────────────┐
│  Side panel (chat UI)                                         │
│           │                                                   │
│           ▼   long-lived port                                 │
│  Background service worker                                    │
│           │   Claude API (tool use loop)                      │
│           │                                                   │
│           ├── chrome.storage.local: patches keyed by origin   │
│           │                                                   │
│           ▼   chrome.tabs.sendMessage                         │
│  Content script (isolated world, document_start)              │
│   • hides page until patches apply                            │
│   • injects hooks.js into MAIN world                          │
│   • applies saved patches: style / script / net / overlay     │
└───────────────────────────────────────────────────────────────┘
```

### Patch kinds

| kind     | where it runs                      | use it for                                  |
|----------|------------------------------------|---------------------------------------------|
| `style`  | `<style>` at document_start        | visual tweaks, hide/show elements           |
| `script` | MAIN world after DOM parses        | DOM rewrites, new features, event handlers  |
| `net`    | wraps `fetch` in MAIN world        | intercept/modify the site's API calls       |
| `overlay`| iframe (extension origin) over page| full UI replacement, calling site APIs      |

### Agent tools

Monkey exposes 26 browser tools (usable both from the built-in side panel and via standalone MCP):

- **Tab & navigation control**: `list_tabs`, `get_active_tab`, `open_tab`, `navigate`, `switch_tab`, `close_tab`, `go_back`, `go_forward`, `reload_tab`
- **Page interaction**: `click`, `type`, `press_key`, `scroll`, `wait_for`
- **Page inspection**: `inspect_dom`, `query_selector`, `get_network_log`, `screenshot`, `evaluate_js`
- **Page changing (persistent & ephemeral patches)**: `list_patches`, `get_patch`, `save_patch`, `test_patch`, `delete_patch`, `toggle_patch`, `verify_patch`

Most tools accept an optional `tabId` parameter (from `list_tabs`) and default to the currently active tab.

## Standalone MCP Server (Control & Change Web Pages from Any Agent)

External MCP clients (Claude Code, Claude Desktop, Cursor, Codex, Antigravity, etc.) can connect to Monkey directly to control your real Chrome browser and apply persistent or ephemeral web page changes — even when the side panel is closed.

The extension auto-connects to the local MCP bridge (`http://127.0.0.1:7878`) by default (configurable in **Options → MCP Bridge**).

### Option A: Stdio MCP (zero extra daemon needed)

Point your MCP client at `companion/mcp-browser.js`. If `companion/server.js` is already running it proxies to it; otherwise it starts an embedded local bridge on port `7878` automatically:

```json
{
  "mcpServers": {
    "monkey": {
      "command": "node",
      "args": ["/absolute/path/to/monkey/companion/mcp-browser.js"]
    }
  }
}
```

### Option B: Streamable HTTP MCP (shared daemon)

Start the companion server (`cd companion && pnpm start`), then point any Streamable HTTP MCP client at:

```
http://127.0.0.1:7878/mcp
```

Example (Claude Code CLI):

```bash
claude mcp add --transport http monkey http://127.0.0.1:7878/mcp
# or stdio:
claude mcp add monkey -- node /absolute/path/to/monkey/companion/mcp-browser.js
```

## Files

```
manifest.json
background.js              service worker, agent loop, message router
content/
  early.js                 isolated world @ document_start
  hooks.js                 MAIN world @ document_start (fetch/XHR capture)
overlay/
  overlay.{html,js,css}    iframe runtime for overlay-kind patches
sidepanel/
  sidepanel.{html,js,css}  chat UI
options/
  options.{html,js}        auth mode, provider, model
lib/
  storage.js               chrome.storage.local CRUD
  claude.js                Anthropic Messages API client
  models.js                model selector logic per provider
  tools.js                 agent tool definitions + dispatch
companion/
  server.js                local agent host (Codex / pi / Claude Code / Cursor)
  pi-turn.js               pi SDK agent loop
  browser-tools.js         shared browser-tool spec for all runtimes
  ...
icons/                     placeholder icons
```

## Known limitations

- "Load our code instead" is implemented as **inject-on-load**, not actual response replacement. The original site still loads; the patch runs at `document_start` and the page is held invisible until patches finish (4s safety cap). Visually indistinguishable from a real rewrite for almost all uses, but heavy SPAs may render briefly before a `script` patch can rearrange them — prefer `style` to hide things early and `script` for the rewrite.
- `chrome://`, `file://`, and the Web Store are off-limits (Chrome policy).
- Patches are sandboxed per origin, not per path. If you want different behaviour on `news.ycombinator.com/item` vs the front page, the patch code has to branch on `location.pathname` itself.
- API key is stored in `chrome.storage.local`, unencrypted. Don't share your browser profile.

## Sharing patches (Monkey Hub)

Open a patch in the side panel and click **Publish** to share it on [Monkey Hub](https://monkey-patches.h0st.cloud) (source: [xinxiaotech/monkey-hub](https://github.com/xinxiaotech/monkey-hub)). Only the site, kind, description and code/CSS are sent, after you confirm, and the patch must fit in 10 KB. The hub's edit token is kept on the local patch so **Update on Hub** works later.

On the hub, **Install in Monkey** opens an install page inside the extension that shows the full code and target site; nothing is saved until you click Install there. Installed patches get a fresh local id. Patches never run on the hub site itself.

## License

MIT. See [LICENSE](LICENSE).
