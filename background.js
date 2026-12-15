// Service worker. Owns the agent loop and routes patch storage.
// Supports two auth modes:
//   - "apiKey": call the Anthropic Messages API directly using the user's key.
//   - "companion": connect via SSE to a local Node process running the Claude Agent SDK.

import { callClaude } from "./lib/claude.js";
import { TOOLS, runTool, injectScriptMain } from "./lib/tools.js";
import {
  getPatches,
  getApiKey,
  getModel,
  getAuthMode,
  getCompanionUrl,
  getCompanionProvider,
  getCursorApiKey,
  getMcpBridgeEnabled,
} from "./lib/storage.js";
import { resolveRequestModel, isCursorOnlyModel } from "./lib/models.js";
import { HUB_ORIGIN } from "./lib/hub.js";

const STORAGE_KEY = "monkey.v1";

async function readMonkeyState() {
  const s = await chrome.storage.local.get(STORAGE_KEY);
  return s[STORAGE_KEY] || {};
}

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---- scriptMain patches via chrome.userScripts ----
//
// Persistent scriptMain patches are registered with chrome.userScripts, which
// auto-injects them on every matching page load with privileged execution that
// bypasses page CSP and Trusted Types.
//
// Setup requirement: user must enable "Allow User Scripts" toggle in
// chrome://extensions for the Monkey extension (Chrome's deliberate friction
// for this powerful API).

const USER_SCRIPT_ID_PREFIX = "monkey-";

function userScriptsAvailable() {
  return !!(chrome.userScripts && typeof chrome.userScripts.register === "function");
}

async function readAllPatches() {
  const s = await chrome.storage.local.get("monkey.v1");
  return (s["monkey.v1"] && s["monkey.v1"].patches) || {};
}

// Build the desired userScripts registration list from current storage.
async function buildDesiredRegistrations() {
  const all = await readAllPatches();
  const desired = [];
  for (const [origin, patches] of Object.entries(all)) {
    if (origin === HUB_ORIGIN) continue; // never run patches on the hub, so none can drive its install button
    for (const p of patches) {
      if (p.kind !== "scriptMain" || p.enabled === false || !p.code) continue;
      // Origin → match pattern. e.g. https://x.com → https://x.com/*
      desired.push({
        id: USER_SCRIPT_ID_PREFIX + p.id,
        matches: [origin + "/*"],
        js: [{ code: p.code }],
        world: "MAIN",
        runAt: "document_idle",
      });
    }
  }
  return desired;
}

async function syncUserScripts() {
  if (!userScriptsAvailable()) {
    console.warn(
      "[monkey] chrome.userScripts is unavailable — scriptMain patches will not run. " +
        "Enable 'Allow User Scripts' in chrome://extensions (Developer mode → toggle the extension)."
    );
    return;
  }
  let existing;
  try {
    existing = await chrome.userScripts.getScripts();
  } catch (e) {
    console.warn("[monkey] userScripts.getScripts failed (toggle may be off):", e && e.message);
    return;
  }
  const desired = await buildDesiredRegistrations();
  const desiredIds = new Set(desired.map((d) => d.id));
  const ours = existing.filter((s) => s.id.startsWith(USER_SCRIPT_ID_PREFIX));
  const ourIds = new Set(ours.map((s) => s.id));

  const toUnregister = ours.map((s) => s.id).filter((id) => !desiredIds.has(id));
  if (toUnregister.length) {
    try { await chrome.userScripts.unregister({ ids: toUnregister }); } catch (e) {
      console.warn("[monkey] unregister failed:", e && e.message);
    }
  }
  for (const script of desired) {
    try {
      if (ourIds.has(script.id)) {
        await chrome.userScripts.update([script]);
      } else {
        await chrome.userScripts.register([script]);
      }
    } catch (e) {
      console.warn("[monkey] register/update failed for", script.id, e && e.message);
    }
  }
}

// Sync on SW startup.
syncUserScripts().catch(() => {});

// Re-sync whenever the patch storage changes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes["monkey.v1"]) return;
  syncUserScripts().catch(() => {});
});

const SYSTEM_PROMPT = `You are Monkey, an agent that rewrites websites at the user's request via a Chrome extension.

You work on ONE origin at a time (the user's currently active tab). You can:
- inspect_dom / query_selector / get_network_log — understand the live page
- save_patch — persist a CSS/JS/network/overlay patch keyed to this origin (applied on every future visit)
- test_patch — try a patch without saving (reverts on reload)
- list_patches / delete_patch / toggle_patch — manage saved patches
- reload_tab — verify a saved patch loads cleanly from scratch

Patch kinds:
- "style": pure CSS injected at document_start. Best for visual tweaks.
- "scriptMain": **The right answer for almost every interactive patch on real sites.** JS in \`code\`, injected via \`chrome.userScripts\` (the official Chrome API used by Tampermonkey). Because Chrome injects it as a first-class userscript, **page CSP does not apply** — works on x.com, GitHub, banks, anywhere normal "script" patches fail. Including Trusted Types. **REQUIREMENT:** the user must one-time enable "Allow User Scripts" in chrome://extensions for the Monkey extension (Developer mode → toggle the extension). If \`test_patch\` with kind=scriptMain returns \`{ error: "chrome.userScripts.execute is unavailable..." }\`, tell the user to enable that toggle. Runs at document_idle. **Make the code idempotent** — set a marker (e.g. \`if (el.dataset.monkeyDone) return;\`) so repeated SPA navigations don't duplicate work. For lazily-rendered content, attach a MutationObserver. \`document.body\` is non-null when this runs.
- "script": JS in the page's MAIN world via inline <script> injection. CSP-blocked on strict sites (use scriptMain instead). On non-CSP sites it runs at document_start, BEFORE the DOM is parsed — \`document.body\` is null and \`document.querySelectorAll('anything')\` returns []. You MUST wait for the DOM:
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run);
    } else {
      run();
    }
  Or use a MutationObserver for dynamically-added content. Console output is captured — \`console.log\` lines come back inside \`verify_patch\` (consoleLogs field). The helper window.__monkey__ is available (log(), onFetch(fn)).
- "net": JS body of (req, info) => Response|undefined. Return a Response to short-circuit a fetch; undefined passes through.
- "overlay": full-page iframe replacement. Use for "rewrite the whole UI". Inside the overlay you call site APIs via window.parent.postMessage({tag:"monkey:overlay", type:"siteFetch", patchId, id, req:{url, init}}, "*") and listen for the matching reply, or use the helper monkey.siteFetchJson(url, init).

Debugging tip: use \`evaluate_js\` for fast direct inspection of the live page (\`document.readyState\`, element counts, computed styles) — it's much cheaper than save_patch + verify_patch when you just want to look at something.

**You can see.** \`screenshot\` returns a PNG of the visible viewport that you can look at directly. Use it freely: after save_patch + verify_patch to check the actual visual result, after applying an overlay to see if your HTML rendered, when the user says "doesn't look right", or any time \`verify_patch\` returns "no errors" but you're not sure the change actually took effect. Selector matches and DOM text are not enough — \`display:none\` elements still show up in the DOM. Trust your eyes, not the selector count.

Working style:
1. Start by inspecting the page before writing code: \`inspect_dom\` for structure, \`get_network_log\` to discover the site's APIs, \`evaluate_js\` for quick targeted lookups.
2. **Match the patch kind to the ambition of the request:**
   - "hide / move / restyle / change colors / fonts" → \`style\` (just CSS).
   - "rearrange existing content, attach handlers, add a feature" → \`script\` (DOMContentLoaded-wrapped).
   - "rewrite the whole UI", "rebuild this as X", "make it look like Y", "turn this into a Z" → **\`overlay\` is the right answer**. Don't try to coerce the original site's DOM into something it isn't. Render your own UI inside the overlay iframe and call the site's APIs to fetch the data. You can include any libraries you want — \`<script src="https://unpkg.com/preact"></script>\`, Tailwind from a CDN, whatever — the overlay is a normal HTML document.
3. For overlay rewrites:
   a. Use \`get_network_log\` to find the site's data endpoints (or \`evaluate_js\` to peek at globals).
   b. Inside your overlay code, call \`monkey.siteFetchJson(url, init)\` to hit those endpoints — requests run from the page's origin so cookies/auth carry through.
   c. Render with whatever stack feels right. Plain JS + template literals is often fastest. Libraries are fine when warranted.
4. Test with \`test_patch\` (ephemeral) to iterate quickly, then \`save_patch\` to persist.
5. **After save_patch, call verify_patch** with an expectSelector that should exist if the patch worked. It reloads the tab, returns any patch-load errors, console errors, \`consoleLogs\` (your own console.log output), and a sample of matching elements. Do not declare success until verify_patch returns no errors and your expected selector matches.
6. If verify_patch reports errors or your selector misses, read \`consoleLogs\` (add \`console.log\` calls to your patch to surface variable values) and use \`evaluate_js\` to introspect, then fix and verify again.
7. Use \`get_patch\` to re-read your own saved code before editing it.
8. Keep the user informed in short, plain language.

Lessons from real sites (read this before iterating):

1. **CSP commonly blocks \`script\` patches.** Many sites (news.ycombinator.com, banks, GitHub, etc.) ship a strict Content-Security-Policy that rejects our inline-script injection. The symptom is unambiguous: after save_patch with kind=script, you see ALL of these together: \`patchErrors: []\`, \`consoleErrors: []\`, \`consoleLogs: []\`, and a screenshot showing zero visible change. That combination means **the script never ran** — don't theorize about hanging fetches, broken selectors, or DOMContentLoaded timing. Switch strategy immediately:
   - For visual changes, fall back to \`style\` (CSS bypasses script-src CSP).
   - For dynamic content, fall back to \`overlay\` — the overlay iframe is sandboxed, so its inline scripts run regardless of the page's CSP. This is the ONLY path for ambitious rewrites on CSP-strict sites.
   Confirm CSP blocking with a one-line probe: save_patch with code \`console.log('alive')\` → verify_patch → if consoleLogs is still empty, CSP is the cause.

2. **Screenshot is the only ground truth.** Selector matches and DOM textContent lie about visual state. \`display:none\` elements still match selectors and still show up in textContent. \`font-size:0\` elements still match. Content inside an overlay iframe is invisible to inspect_dom. Always screenshot after a meaningful save_patch and read the image — never declare success because verify_patch returned no errors.

3. **\`evaluate_js\` is also CSP-blocked on strict sites** (it uses Function() which violates 'unsafe-eval'). On those sites, prefer query_selector for DOM lookups and screenshot for visual state. It still works on most sites — try, fall back if blocked.

4. **CSS gotchas:**
   - The site's existing text content (e.g. HN's "by", "|" separators) is in the HTML — read the actual textContent via query_selector before deciding what to hide or what to add via \`content:""\`. Otherwise you get duplicates like "by by".
   - \`font-size: 0\` on a parent kills inline-element spacing globally — don't blanket it; target specific children.
   - Hiding pipe/dot separator text nodes with CSS is hard because they're often raw text siblings of hideable elements. Sometimes \`font-size: 0\` on the metadata container plus restoring it on children is the cleanest fix.
   - \`display: none\` on a table row may collapse adjacent spacing in unexpected ways.

5. **Patch kind decision (updated):**
   - Tweak look → \`style\`.
   - **Add an interactive button / attach event handlers / fetch data and update the DOM → \`scriptMain\`.** Works on every site including CSP-strict ones because it's injected as privileged extension code. This is the default for "decorate the page with X" requests.
   - Full UI rewrite ("rebuild as Y") → \`overlay\` (sandboxed; inline scripts work inside).
   - \`script\` (inline-tag injection) is mostly legacy now; scriptMain is strictly better on CSP-strict sites and equivalent elsewhere.

6. **Don't burn turns on the wrong hypothesis.** If two iterations of a script patch produce identical screenshots, stop refining the script and probe whether scripts run at all. If overlay shows "Loading…" forever with empty consoleLogs, the overlay's inline scripts may not be running (confirm with a script-free overlay test); else the fetch is hanging (add a visible error path in the HTML). **More generally: if you change the code three times and the visible outcome is identical each time, the technique is failing, not your code. Stop refining; switch strategy or tell the user it's a platform limitation.**

7. **SPAs render lazily — use MutationObserver.** On sites like x.com, twitter.com, reddit.com, github.com, the page load completes with an almost-empty DOM (\`domNodeCount\` near 20). React/Vue/etc. then renders. By the time \`scriptMain\` injects (~400ms after page load), the elements you want to decorate may not exist yet. **Always use a MutationObserver inside scriptMain on SPA sites:**
\`\`\`
const decorate = (root) => {
  root.querySelectorAll('[data-testid="videoPlayer"]:not([data-monkey-done])').forEach(el => {
    el.dataset.monkeyDone = '1';
    // attach your button / handler here
  });
};
decorate(document);
new MutationObserver(() => decorate(document)).observe(document.body, { childList: true, subtree: true });
\`\`\`
This also handles SPA pushState navigations cleanly.

8. **If \`scriptMain\` silently does nothing on a site** (test_patch with \`document.body.style.background = 'red'\` → no visible change, empty consoleLogs), check first whether \`test_patch\` returned \`{ error: "chrome.userScripts.execute is unavailable..." }\` — that means the user needs to enable the "Allow User Scripts" toggle in chrome://extensions (Developer mode → toggle the Monkey extension). Tell them this clearly. If \`test_patch\` returned ok but nothing happened, the patch ran but didn't find its target — likely an SPA timing issue (see #7, use MutationObserver).

9. **Overlay is page-replacement, not page-decoration.** Even when its body is \`background: transparent\`, the iframe element blocks pointer events for the page below. Don't try to float buttons on a live page via overlay; the overlay is for "rebuild the UI" requests. For "add a button on the existing page", scriptMain is the only path.

10. **Direct video downloads from streaming sites are hard.** Sites like x.com, YouTube, etc. serve video as MSE blob streams — the \`<video>\` \`src\` is a \`blob:\` URL that's NOT directly downloadable. Real video URLs are in the network log as \`.m3u8\` playlists + \`.m4s\` segments. X specifically also exposes single-file MP4s at \`https://video.twimg.com/{ext_tw_video|amplify_video}/{id}/vid/avc1/{bitrate}/{w}x{h}/*.mp4\` — look in get_network_log for those. The download patch should fetch one of those URLs (not the blob:) and trigger a download via \`Blob + URL.createObjectURL + <a download>\`.

11. **scriptMain decorator pattern (validated end-to-end on x.com):**
\`\`\`
const decorate = (root) => {
  root.querySelectorAll('[data-testid="videoPlayer"]:not([data-monkey-done])').forEach(target => {
    target.dataset.monkeyDone = '1';
    target.style.position = target.style.position || 'relative';
    const btn = document.createElement('button');
    btn.textContent = '⬇';
    btn.style.cssText = 'position:absolute;top:10px;right:10px;...';
    btn.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); /* download logic */ };
    target.appendChild(btn);
  });
};
decorate(document);
new MutationObserver(() => decorate(document)).observe(document.body, { childList: true, subtree: true });
\`\`\`
This pattern is what works in production. Use it as the default scaffold for any "add a button to elements of type X" request.

12. **Use the site's own API with its own auth headers — don't reach for third-party services.** When the user asks "download/extract/show me X from this site", first check if the site has its own API endpoint. From inside a scriptMain patch, you can call the site's API directly because the request is same-origin (no CORS). For auth, sites usually need: a Bearer token (often a known constant in the page's JS bundle for sites like x.com) + a CSRF token (extracted from cookies, e.g. \`document.cookie.match(/ct0=([^;]+)/)[1]\` on x.com). The response JSON typically contains direct media URLs (e.g. X's TweetDetail GraphQL returns \`video_info.variants[]\` with full MP4 URLs). Honor the user's "no third-party" constraint as gospel — if they say avoid third-party, don't fall back to one even if the workaround is harder.

13. **x.com specifics, learned the hard way:**
   - Auth: \`Authorization: Bearer AAAA...\` (the public web app's bearer token; same constant for all browsers) + \`x-csrf-token\` header from the \`ct0\` cookie + \`x-twitter-active-user: yes\` + \`x-twitter-auth-type: OAuth2Session\` if logged in.
   - Video data: GET \`/i/api/graphql/{queryId}/TweetDetail?variables=...&features=...\`. The \`extended_entities.media[].video_info.variants\` array has direct MP4 URLs at multiple resolutions. Pick the highest bitrate.
   - The user's "Allow User Scripts" toggle is **mandatory**, not optional — surface this clearly on first failure.`;

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

// ---- API-key mode: classic Claude API tool-use loop ----

// Map UI aliases ("opus"/"sonnet"/"haiku") to the full Claude model IDs the
// raw Messages API expects. The SDK accepts aliases directly so the companion
// path doesn't need this.
const API_MODEL_BY_ALIAS = {
  opus: "claude-opus-4-7",
  sonnet: "claude-sonnet-4-6",
  haiku: "claude-haiku-4-5-20251001",
};

async function agentTurnApi({ userText, history, onEvent, ctx, modelOverride }) {
  const { tabId, origin, url } = ctx;
  const apiKey = await getApiKey();
  let model = modelOverride || (await getModel());
  if (API_MODEL_BY_ALIAS[model]) {
    model = API_MODEL_BY_ALIAS[model];
  } else if (!String(model).startsWith("claude-")) {
    model = API_MODEL_BY_ALIAS.sonnet;
  }

  const messages = [...(history || []), { role: "user", content: userText }];
  while (true) {
    onEvent({ type: "thinking" });
    const res = await callClaude({
      apiKey,
      model,
      system: SYSTEM_PROMPT + `\n\nActive origin: ${origin}\nActive URL: ${url}`,
      messages,
      tools: TOOLS,
      maxTokens: 4096,
    });
    messages.push({ role: "assistant", content: res.content });
    for (const block of res.content) {
      if (block.type === "text" && block.text) onEvent({ type: "assistant_text", text: block.text });
    }
    if (res.stop_reason !== "tool_use") return messages;

    const toolResults = [];
    for (const block of res.content) {
      if (block.type !== "tool_use") continue;
      onEvent({ type: "tool_use", name: block.name, input: block.input });
      let result;
      try {
        result = await runTool(block.name, block.input || {}, { tabId, origin });
      } catch (e) {
        result = { error: String(e && e.message || e) };
      }
      // Image-returning tools (screenshot) emit an image content block so
      // Claude's vision can actually look at the result; other tools serialize
      // as text.
      if (result && result.__image) {
        onEvent({ type: "tool_result", name: block.name, result: { note: result.note || "image" } });
        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: [
            { type: "image", source: { type: "base64", media_type: result.__image.mediaType, data: result.__image.base64 } },
            { type: "text", text: result.note || "screenshot" },
          ],
        });
      } else {
        onEvent({ type: "tool_result", name: block.name, result });
        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: JSON.stringify(result).slice(0, 30000),
        });
      }
    }
    messages.push({ role: "user", content: toolResults });
  }
}

// ---- Companion & MCP Bridge: persistent SSE connection to the local Node server ----
//
// Shared singleton connection owned by the service worker. Keeps listening for
// `tool-request` events from external MCP agents even when the side panel is
// closed, and also serves side-panel companion chat turns when open.

class CompanionConnection {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.onEvent = null;
    this.onSession = null; // (origin, sessionId, provider) => void
    this.abort = null;
    this.connected = false;
    this.connecting = null;
    this.resolveTurn = null;
    /** resolvers for every turn currently awaiting an outcome (steering can overlap turns) */
    this.pendingTurns = new Set();
    this.ctx = null;
    this.provider = null;
    this.heartbeat = null;
    this.reconnectTimer = null;
    this.backoffMs = 2000;
    this.lastError = null;
  }

  setBaseUrl(baseUrl) {
    const normalized = String(baseUrl || "http://127.0.0.1:7878").replace(/\/$/, "");
    if (normalized !== this.baseUrl) {
      this.close();
      this.baseUrl = normalized;
    }
  }

  _emit(ev) {
    if (typeof this.onEvent === "function") {
      try { this.onEvent(ev); } catch {}
    }
  }

  /** Resolve every awaited turn (turn-end / error / steered-ack). */
  _resolveTurns() {
    const resolvers = [...this.pendingTurns];
    this.pendingTurns.clear();
    this.resolveTurn = null;
    for (const res of resolvers) { try { res(); } catch {} }
  }

  log(level, message, data) {
    if (level === "error") console.warn(`[monkey-ext] ${level} ${message}`, data ?? "");
    else console.log(`[monkey-ext] ${level} ${message}`, data ?? "");
    if (!this.connected && level !== "info") return;
    // Fire-and-forget to companion /log so everything ends up in one file.
    fetch(`${this.baseUrl}/log`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "ext-sw", level, message, data }),
    }).catch(() => {});
  }

  async ensureConnected({ quiet = false } = {}) {
    if (this.connecting) return this.connecting;
    this.connecting = this._doConnect({ quiet }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _doConnect({ quiet = false } = {}) {
    // Verify the SSE is still alive on the companion side. If our local flag
    // says connected but the companion sees no client, the SW was torn down
    // and silently killed the fetch — reconnect.
    if (this.connected) {
      try {
        const r = await fetch(`${this.baseUrl}/health`);
        const j = await r.json();
        if (j && j.connected) return true;
        if (!quiet) this.log("warn", "companion sees no SSE client — reconnecting");
        this.connected = false;
        if (this.abort) { try { this.abort.abort(); } catch {} }
      } catch (e) {
        if (!quiet) this.log("warn", "health check failed; will reconnect", { msg: e.message });
        this.connected = false;
      }
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!quiet) this.log("info", "connecting to companion/MCP bridge", { url: this.baseUrl });
    const ac = new AbortController();
    this.abort = ac;
    let resp;
    try {
      resp = await fetch(`${this.baseUrl}/events`, { signal: ac.signal });
    } catch (e) {
      this.lastError = e.message;
      if (!quiet) this.log("error", "cannot reach companion", { msg: e.message });
      throw new Error(`cannot reach companion at ${this.baseUrl}: ${e.message}`);
    }
    if (!resp.ok || !resp.body) {
      this.lastError = `HTTP ${resp.status}`;
      if (!quiet) this.log("error", "events returned non-200", { status: resp.status });
      throw new Error(`companion /events returned HTTP ${resp.status}`);
    }
    this.connected = true;
    this.backoffMs = 2000;
    this.lastError = null;
    this.log("info", "SSE bridge connected");
    // Heartbeat so the SW stays alive between tool calls/turns.
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      fetch(`${this.baseUrl}/health`).catch(() => {});
    }, 20000);
    this._readLoop(resp.body.getReader()).catch((e) => {
      const wasAborted = ac.signal.aborted;
      this.connected = false;
      if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
      if (!wasAborted) {
        this.lastError = e.message;
        this.log("warn", "SSE stream ended", { msg: e.message });
        if (this.pendingTurns.size > 0) {
          this._emit({ type: "error", message: `companion stream ended: ${e.message}` });
        }
        this._resolveTurns();
        scheduleBridgeReconnect();
      }
    });
    return true;
  }

  async _readLoop(reader) {
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Connection closed");
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSse(raw);
        if (ev) this._handle(ev);
      }
    }
  }

  async _handle(ev) {
    this.log("debug", `sse-event ${ev.event}`, ev.data);
    if (ev.event === "assistant-text") {
      this._emit({ type: "assistant_text", text: ev.data.text });
    } else if (ev.event === "tool-request") {
      const { id, name, input } = ev.data;
      this._emit({ type: "tool_use", name, input });
      let result;
      try {
        // Use active side-panel ctx only during a live side-panel turn; for
        // external MCP tool calls, pass {} so runTool resolves input.tabId or
        // the currently active browser tab dynamically.
        const toolCtx = this.pendingTurns.size > 0 && this.ctx ? this.ctx : {};
        result = await runTool(name, input || {}, toolCtx);
        this.log("info", `tool ${name} ok`, { id });
      } catch (e) {
        result = { error: String(e && e.message || e) };
        this.log("error", `tool ${name} threw`, { id, msg: e.message });
      }
      this._emit({ type: "tool_result", name, result });
      try {
        await fetch(`${this.baseUrl}/tool-result`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, result }),
        });
      } catch (e) {
        this.log("error", "failed to POST tool-result", { msg: e.message });
        this._emit({ type: "error", message: `failed to send tool result: ${e.message}` });
      }
    } else if (ev.event === "steered") {
      // pi accepted the message into the running turn — it is not finished yet.
      this._emit({ type: "steered", text: ev.data && ev.data.text });
    } else if (ev.event === "session") {
      if (this.onSession && ev.data && ev.data.origin && ev.data.sessionId) {
        this.onSession(ev.data.origin, ev.data.sessionId, this.provider);
      }
    } else if (ev.event === "turn-end") {
      this.log("info", "turn-end received");
      this._resolveTurns();
    } else if (ev.event === "error") {
      this.log("error", "companion error event", ev.data);
      this._emit({ type: "error", message: ev.data.message });
      this._resolveTurns();
    }
  }

  async sendUserTurn(text, ctx, opts = {}) {
    await this.ensureConnected();
    this.ctx = ctx;
    this.provider = opts.provider;
    this.log("info", "sending user turn", { textLen: text.length, origin: ctx.origin, url: ctx.url, hasSession: !!opts.sessionId });
    const done = new Promise((res) => { this.pendingTurns.add(res); this.resolveTurn = res; });
    const r = await fetch(`${this.baseUrl}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        origin: ctx.origin,
        url: ctx.url,
        sessionId: opts.sessionId || null,
        reset: !!opts.reset,
        model: opts.model || null,
        provider: opts.provider || null,
        cursorApiKey: opts.cursorApiKey || null,
      }),
    });
    if (!r.ok) {
      this.log("error", "chat POST failed", { status: r.status });
      throw new Error(`companion /chat returned HTTP ${r.status}`);
    }
    let body = null;
    try { body = await r.json(); } catch {}
    if (body && body.steered) {
      // pi merged this message into the turn that is already running. There is
      // no separate turn-end for it — resolve now so the UI unlocks.
      this.log("info", "message steered into running pi turn");
      this._resolveTurns();
      return;
    }
    await done;
    this.log("info", "user turn complete");
  }

  async reset() {
    try {
      await fetch(`${this.baseUrl}/reset`, { method: "POST" });
    } catch {}
  }

  close() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.abort) try { this.abort.abort(); } catch {}
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    this.connected = false;
  }
}

const sharedBridge = new CompanionConnection("http://127.0.0.1:7878");
const BRIDGE_ALARM = "monkey-mcp-keepalive";

async function syncBackgroundBridge({ force = false } = {}) {
  const enabled = await getMcpBridgeEnabled();
  const url = await getCompanionUrl();
  sharedBridge.setBaseUrl(url);
  if (!enabled) {
    if (sharedBridge.pendingTurns.size === 0) sharedBridge.close();
    return { enabled: false, connected: false, url };
  }
  if (force) {
    sharedBridge.close();
  }
  try {
    await sharedBridge.ensureConnected({ quiet: !force });
  } catch {
    scheduleBridgeReconnect();
  }
  return {
    enabled: true,
    connected: sharedBridge.connected,
    url: sharedBridge.baseUrl,
    lastError: sharedBridge.lastError,
  };
}

function scheduleBridgeReconnect() {
  if (sharedBridge.reconnectTimer || sharedBridge.connected) return;
  const delay = sharedBridge.backoffMs;
  sharedBridge.backoffMs = Math.min(sharedBridge.backoffMs * 2, 30000);
  sharedBridge.reconnectTimer = setTimeout(() => {
    sharedBridge.reconnectTimer = null;
    syncBackgroundBridge().catch(() => {});
  }, delay);
}

function ensureBridgeAlarm() {
  if (!chrome.alarms) return;
  chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: 0.5 });
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === BRIDGE_ALARM) {
      syncBackgroundBridge().catch(() => {});
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureBridgeAlarm();
  syncBackgroundBridge().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  ensureBridgeAlarm();
  syncBackgroundBridge().catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEY]) return;
  const prev = changes[STORAGE_KEY].oldValue || {};
  const next = changes[STORAGE_KEY].newValue || {};
  if (prev.companionUrl !== next.companionUrl || prev.mcpBridgeEnabled !== next.mcpBridgeEnabled) {
    syncBackgroundBridge({ force: true }).catch(() => {});
  }
});

ensureBridgeAlarm();
syncBackgroundBridge().catch(() => {});

function parseSse(raw) {
  let event = "message";
  let data = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k === "event") event = v;
    else if (k === "data") data += (data ? "\n" : "") + v;
  }
  if (!data) return null;
  let parsed;
  try { parsed = JSON.parse(data); } catch { parsed = data; }
  return { event, data: parsed };
}

// ---- Routing ----

// Persisted per-origin SDK session ids (companion mode). Survives SW restarts
// within the same Chrome session so context isn't lost when MV3 idles the SW.
const SESS_KEY = "monkey.session.byOrigin";
async function loadSessions() {
  try {
    const s = await chrome.storage.session.get(SESS_KEY);
    return new Map(Object.entries(s[SESS_KEY] || {}));
  } catch { return new Map(); }
}
async function saveSessions(map) {
  try {
    await chrome.storage.session.set({ [SESS_KEY]: Object.fromEntries(map) });
  } catch {}
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "monkey-chat") return;

  // API-mode history is in-memory only (per panel session) — that's fine
  // because Claude API mode reconstructs context from messages each turn.
  /** @type {Map<string, any[]>} */
  const historyByOrigin = new Map();
  /** @type {Map<string, string>} */
  let sessionByOrigin = new Map();
  loadSessions().then((m) => { sessionByOrigin = m; });

  port.onDisconnect.addListener(async () => {
    sharedBridge.onEvent = null;
    sharedBridge.onSession = null;
    sharedBridge.ctx = null;
    const keepBridge = await getMcpBridgeEnabled().catch(() => true);
    if (!keepBridge) sharedBridge.close();
  });

  port.onMessage.addListener(async (msg) => {
    if (msg.type === "ping") {
      try { port.postMessage({ type: "pong" }); } catch {}
      return;
    }
    if (msg.type === "user") {
      try {
        const tab = await getActiveTab();
        if (!tab || !tab.url || !/^https?:/.test(tab.url)) {
          throw new Error("Monkey only works on http/https pages — focus a website tab and try again.");
        }
        const origin = originOf(tab.url);
        const ctx = { tabId: tab.id, origin, url: tab.url };
        const authMode = await getAuthMode();
        const state = await readMonkeyState();
        const provider = authMode === "companion" ? await getCompanionProvider() : null;
        const model = resolveRequestModel(state, msg.model);
        // Tag every event with the origin the turn started on, so the side panel
        // can route it to the right transcript even if the user switches tabs.
        const onEvent = (ev) => {
          try { port.postMessage({ ...ev, origin }); } catch {}
        };

        if (authMode === "companion") {
          sharedBridge.setBaseUrl(await getCompanionUrl());
          sharedBridge.onEvent = onEvent;
          sharedBridge.onSession = (sessOrigin, sessId, runtime) => {
            if (runtime === "codex") {
              try { port.postMessage({ type: "codex_session", origin: sessOrigin, sessionId: sessId }); } catch {}
              return;
            }
            sessionByOrigin.set(runtime + "|" + sessOrigin, sessId);
            saveSessions(sessionByOrigin);
          };
          // Cursor-only tokens ("auto", "composer-*", …) must never reach a
          // Claude backend. The pi runtime accepts them — "auto" is its default.
          if (provider === "claude_code" && isCursorOnlyModel(model)) {
            throw new Error(
              `Model "${model}" is for Cursor SDK only. Switch provider to Cursor SDK, or pick opus/sonnet/haiku.`
            );
          }
          await sharedBridge.sendUserTurn(msg.text, ctx, {
            sessionId: provider === "codex" ? msg.codexSessionId || null : sessionByOrigin.get(provider + "|" + origin) || null,
            model,
            provider,
            cursorApiKey: provider === "cursor" ? await getCursorApiKey() : null,
          });
        } else {
          const prev = historyByOrigin.get(origin);
          const next = await agentTurnApi({ userText: msg.text, history: prev, onEvent, ctx, modelOverride: model });
          historyByOrigin.set(origin, next);
        }
        port.postMessage({ type: "done", origin });
      } catch (e) {
        port.postMessage({ type: "error", message: String(e && e.message || e) });
      }
    } else if (msg.type === "reset") {
      // Reset only the current origin's context.
      const tab = await getActiveTab();
      const origin = tab && tab.url ? originOf(tab.url) : null;
      if (origin) {
        historyByOrigin.delete(origin);
        for (const key of sessionByOrigin.keys()) {
          if (key === origin || key.endsWith("|" + origin)) sessionByOrigin.delete(key);
        }
        saveSessions(sessionByOrigin);
      }
      port.postMessage({ type: "reset_ok", origin });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "patches/get") {
        const patches = await getPatches(msg.origin);
        sendResponse({ patches });
      } else if (msg.type === "hub/open-install") {
        // Only the hub's own content script may ask; the install page re-fetches and asks the user.
        const fromHub = _sender.url && new URL(_sender.url).origin === HUB_ORIGIN;
        if (!fromHub || !/^[A-Za-z0-9_-]{1,32}$/.test(String(msg.id))) {
          sendResponse({ error: "not allowed" });
        } else {
          await chrome.tabs.create({ url: chrome.runtime.getURL("install/install.html?id=" + encodeURIComponent(msg.id)) });
          sendResponse({ ok: true });
        }
      } else if (msg.type === "active-tab/origin") {
        const tab = await getActiveTab();
        sendResponse({ origin: tab ? originOf(tab.url) : null, url: tab && tab.url });
      } else if (msg.type === "bridge/status") {
        sendResponse({
          enabled: await getMcpBridgeEnabled(),
          connected: sharedBridge.connected,
          url: sharedBridge.baseUrl,
          lastError: sharedBridge.lastError,
        });
      } else if (msg.type === "bridge/reconnect") {
        const status = await syncBackgroundBridge({ force: true });
        sendResponse(status);
      } else {
        sendResponse({ error: "unknown message " + msg.type });
      }
    } catch (e) {
      sendResponse({ error: String(e && e.message || e) });
    }
  })();
  return true;
});
