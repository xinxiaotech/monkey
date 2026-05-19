# Monkey

A Chrome extension that lets you rewrite any website with an AI agent. The agent inspects the live page (DOM + network), writes a patch, and persists it keyed to the origin — so on every future visit the rewrite is reapplied at `document_start`, before you see the original.

## Status

v0.1 prototype. Manifest V3, no build step, plain JS.

## Install (unpacked)

1. Open `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked**, pick this folder (`monkey/`).
3. **Enable "Allow User Scripts"** on the Monkey extension card (the toggle appears once Developer mode is on). This is Chrome's deliberate gate for `chrome.userScripts`, the API Monkey uses to run patches that bypass page CSP on sites like x.com, GitHub, and banks.
4. Click the extension icon → **Options**. Choose an auth mode:
   - **API key** — paste your Anthropic key. Pay-per-token.
   - **Local Agent SDK companion** — run the Node companion (see `companion/README.md`) and Monkey draws from your Claude Pro/Max plan's Agent SDK credit instead.
5. Open any `http://` / `https://` site, click the Monkey icon → side panel opens.

## Two auth modes

| Mode      | Where the LLM call happens         | Billing                          | Setup                            |
|-----------|------------------------------------|----------------------------------|----------------------------------|
| API key   | Extension service worker → Claude  | Per-token, your API key          | Paste key in Options             |
| Companion | Local Node process → Claude Agent SDK → Claude | Pro/Max plan's Agent SDK credit | `cd companion && pnpm install && pnpm start` (after one-time `claude /login` with the globally installed Claude Code CLI) |

In companion mode the **same 9 browser tools** are exposed to the SDK as an in-process MCP server. The SDK's tool handlers call back into the extension over SSE, so all DOM/network inspection and patch storage still happens inside the browser — the companion is purely the agent loop + auth.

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

The agent has: `inspect_dom`, `query_selector`, `get_network_log`, `list_patches`, `save_patch`, `test_patch`, `delete_patch`, `toggle_patch`, `reload_tab`.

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
  options.{html,js}        API key + model
lib/
  storage.js               chrome.storage.local CRUD
  claude.js                Anthropic Messages API client
  tools.js                 agent tool definitions + dispatch
icons/                     placeholder icons
```

## Known limitations

- "Load our code instead" is implemented as **inject-on-load**, not actual response replacement. The original site still loads; the patch runs at `document_start` and the page is held invisible until patches finish (4s safety cap). Visually indistinguishable from a real rewrite for almost all uses, but heavy SPAs may render briefly before a `script` patch can rearrange them — prefer `style` to hide things early and `script` for the rewrite.
- `chrome://`, `file://`, and the Web Store are off-limits (Chrome policy).
- Patches are sandboxed per origin, not per path. If you want different behaviour on `news.ycombinator.com/item` vs the front page, the patch code has to branch on `location.pathname` itself.
- API key is stored in `chrome.storage.local`, unencrypted. Don't share your browser profile.
