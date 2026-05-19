// Monkey companion — runs the Claude Agent SDK locally and proxies it to the Chrome extension.
//
// Protocol with the extension (HTTP on localhost):
//   GET  /events                  SSE stream from companion to extension
//   POST /chat   { text, origin, url, reset? }   start an agent turn
//   POST /tool-result { id, result }             extension delivers a tool's output
//   POST /reset                                  drop the session
//   GET  /health                                 returns { ok, model, hasSession }
//
// Events the companion emits on /events:
//   ready          { model }
//   assistant-text { text }
//   tool-request   { id, name, input }
//   session        { sessionId }
//   turn-end       { result?: string }
//   error          { message }

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const PORT = Number(process.env.MONKEY_PORT || 7878);
const MODEL = process.env.MONKEY_MODEL || "sonnet";

// ---- logging ----
const LOG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "monkey.log");
// Append, but mark the boundary so it's easy to spot the latest session.
fs.appendFileSync(
  LOG_PATH,
  `\n===== companion start ${new Date().toISOString()} pid=${process.pid} =====\n`
);

function log(level, source, msg, data) {
  const line =
    `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ` +
    `${source.padEnd(10)} ${msg}` +
    (data !== undefined ? " " + safeStringify(data) : "") + "\n";
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_PATH, line); } catch {}
}
function safeStringify(v) {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 2000 ? s.slice(0, 2000) + `…(+${s.length - 2000})` : s;
  } catch (e) { return `<unstringifiable: ${e.message}>`; }
}
process.on("uncaughtException", (e) => log("error", "process", "uncaughtException", { msg: e.message, stack: e.stack }));
process.on("unhandledRejection", (e) => log("error", "process", "unhandledRejection", { msg: String(e), stack: e && e.stack }));

if (process.env.ANTHROPIC_API_KEY) {
  log("warn", "boot", "ANTHROPIC_API_KEY is set — usage will bill to API key, not subscription. Unset it and re-run `claude /login`.");
}

// ---- single-client state ----
// Session ids are owned by the extension (one per origin) — the companion is
// stateless. Each /chat request specifies sessionId (or omits it for a fresh
// session) and reset=true forces a brand new one.
/** @type {http.ServerResponse | null} */
let sseClient = null;
/** @type {Map<number, (val:any)=>void>} */
const pendingTools = new Map();
let toolSeq = 0;
let currentTurnActive = false;
/** @type {{origin?:string, url?:string, sessionId?:string|null}} */
let activeContext = {};

function sseSend(event, data) {
  if (!sseClient) {
    log("warn", "sse", `drop ${event} (no client)`, data);
    return;
  }
  log("debug", "sse->", event, data);
  try {
    sseClient.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (e) {
    log("error", "sse", "write failed", { msg: e.message });
  }
}

// ---- agent tools (proxied to the extension) ----

function browserTool(name, description, schema) {
  return tool(name, description, schema, async (input) => {
    log("info", "tool", `called ${name}`, input);
    if (!sseClient) {
      log("error", "tool", `${name}: no extension connected`);
      return { content: [{ type: "text", text: JSON.stringify({ error: "no extension connected" }) }] };
    }
    const id = ++toolSeq;
    const result = await new Promise((resolve) => {
      pendingTools.set(id, resolve);
      sseSend("tool-request", { id, name, input });
    });
    // Image-bearing results (e.g. screenshot) become an MCP image content
    // block so the model's vision can read them. Don't log the full base64.
    if (result && result.__image) {
      log("info", "tool", `result ${name} (image bytes=${result.__image.base64.length})`);
      return {
        content: [
          { type: "image", data: result.__image.base64, mimeType: result.__image.mediaType },
          { type: "text", text: result.note || "screenshot" },
        ],
      };
    }
    log("info", "tool", `result ${name}`, result);
    return { content: [{ type: "text", text: JSON.stringify(result).slice(0, 30000) }] };
  });
}

const tools = [
  browserTool(
    "inspect_dom",
    "Compact snapshot of the visible DOM in the active tab.",
    { maxNodes: z.number().int().optional() }
  ),
  browserTool(
    "query_selector",
    "Run a CSS selector against the active tab.",
    { selector: z.string(), limit: z.number().int().optional() }
  ),
  browserTool(
    "get_network_log",
    "Recent fetch/XHR calls captured on the active tab.",
    { limit: z.number().int().optional() }
  ),
  browserTool(
    "list_patches",
    "List saved patches for the current origin.",
    {}
  ),
  browserTool(
    "save_patch",
    'Save a patch for the current origin. kind: "style"|"scriptMain"|"script"|"net"|"overlay". Prefer scriptMain over script — it bypasses page CSP via privileged Chrome injection and runs on every page load and SPA navigation.',
    {
      id: z.string().optional(),
      kind: z.enum(["script", "scriptMain", "style", "net", "overlay"]),
      description: z.string(),
      code: z.string().optional(),
      css: z.string().optional(),
      enabled: z.boolean().optional(),
    }
  ),
  browserTool(
    "test_patch",
    "Apply a patch ephemerally without saving (reverts on reload). scriptMain runs immediately in MAIN world bypassing page CSP.",
    {
      kind: z.enum(["script", "scriptMain", "style", "net", "overlay"]),
      code: z.string().optional(),
      css: z.string().optional(),
    }
  ),
  browserTool("delete_patch", "Delete a saved patch by id.", { id: z.string() }),
  browserTool("toggle_patch", "Enable/disable a saved patch.", {
    id: z.string(),
    enabled: z.boolean(),
  }),
  browserTool("reload_tab", "Reload the active tab.", {}),
  browserTool("get_patch", "Return the full code/css of a saved patch by id.", { id: z.string() }),
  browserTool(
    "screenshot",
    "Capture a PNG of the active tab's visible viewport and return it as an image you can SEE directly. Use this whenever you need to know what the page actually looks like — after save_patch + verify_patch, after applying an overlay, when the user says 'doesn't look right'. This is your primary way to verify visual outcomes.",
    {}
  ),
  browserTool(
    "evaluate_js",
    "Run arbitrary JavaScript in the active tab's MAIN world and return the value (JSON-serialized). Supports `await`. Use this for direct introspection — e.g. `document.readyState`, `document.querySelectorAll('.foo').length`, `getComputedStyle(document.body).backgroundColor`. Faster than save_patch+verify_patch when you just want to inspect something.",
    { code: z.string() }
  ),
  browserTool(
    "verify_patch",
    "Verify saved patches on a fresh load. Reloads the tab, waits for it to finish, and returns title/URL, any patch-load errors, recent console errors, and (if expectSelector given) match count + sample. Call this after save_patch.",
    {
      expectSelector: z.string().optional(),
      expectTextContains: z.string().optional(),
      skipReload: z.boolean().optional(),
    }
  ),
];

const monkeyMcp = createSdkMcpServer({
  name: "monkey-browser",
  version: "0.1.0",
  tools,
});

const SYSTEM_PROMPT = `You are Monkey, an agent that rewrites websites at the user's request via a Chrome extension.

You work on ONE origin at a time (the user's currently active tab). Use the mcp__monkey-browser__* tools to inspect the live page and save patches. Saved patches reapply on every future visit to the origin.

Patch kinds:
- "style": pure CSS injected at document_start. Best for visual tweaks.
- "scriptMain": **The right answer for almost every interactive patch on real sites.** JS in \`code\`, injected via \`chrome.userScripts\` (the official Chrome API used by Tampermonkey). Because Chrome injects it as a first-class userscript, **page CSP does not apply** — works on x.com, GitHub, banks, anywhere normal "script" patches fail. Including Trusted Types. **REQUIREMENT:** the user must one-time enable "Allow User Scripts" in chrome://extensions for the Monkey extension (Developer mode → toggle the extension). If \`test_patch\` with kind=scriptMain returns \`{ error: "chrome.userScripts.execute is unavailable..." }\`, tell the user to enable that toggle. Runs at document_idle. **Make the code idempotent** — set a marker (e.g. \`if (el.dataset.monkeyDone) return;\`) so repeated SPA navigations don't duplicate work. For lazily-rendered content, attach a MutationObserver. \`document.body\` is non-null when this runs.
- "script": JS in the page's MAIN world via inline <script> injection. CSP-blocked on strict sites (use scriptMain instead). On non-CSP sites it runs at document_start, BEFORE the DOM is parsed — \`document.body\` is null and \`document.querySelectorAll('anything')\` returns []. You MUST wait for the DOM:
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run);
    } else {
      run();
    }
  Or use a MutationObserver for dynamically-added content. Console output is captured — \`console.log\` lines come back inside \`verify_patch\` (consoleLogs field).
- "net": JS body of (req, info) => Response|undefined. Return a Response to short-circuit a fetch.
- "overlay": full-page iframe replacement. Inside the overlay call site APIs via window.parent.postMessage({tag:"monkey:overlay", type:"siteFetch", patchId, id, req:{url, init}}, "*") and listen for the matching reply, or use the helper monkey.siteFetchJson(url, init).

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
   b. Inside your overlay code, call \`monkey.siteFetchJson(url, init)\` — requests run from the page's origin so cookies/auth carry through.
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

const ALLOWED_MCP_TOOLS = tools.map((t) => `mcp__monkey-browser__${t.name}`);
// Block all built-in Claude Code tools — we only want browser tools.
const BUILTIN_TOOLS_TO_BLOCK = [
  "Read", "Write", "Edit", "Bash", "Glob", "Grep",
  "WebFetch", "WebSearch", "Monitor", "Agent",
  "NotebookEdit", "AskUserQuestion",
];

function sdkShape(msg) {
  const out = { type: msg.type };
  if (msg.subtype) out.subtype = msg.subtype;
  if (msg.message) {
    out.role = msg.message.role;
    if (Array.isArray(msg.message.content)) {
      out.blocks = msg.message.content.map((b) => b.type + (b.name ? `:${b.name}` : ""));
    }
    if (msg.message.stop_reason) out.stop_reason = msg.message.stop_reason;
  }
  if (msg.session_id) out.session_id = msg.session_id;
  if (typeof msg.is_error !== "undefined") out.is_error = msg.is_error;
  if (typeof msg.num_turns !== "undefined") out.num_turns = msg.num_turns;
  return out;
}

async function runChatTurn(userText, resumeSessionId, modelOverride) {
  const effectiveModel = modelOverride || MODEL;
  log("info", "turn", "start", {
    text: userText.slice(0, 200),
    origin: activeContext.origin,
    resume: resumeSessionId || null,
    model: effectiveModel,
  });
  if (currentTurnActive) {
    sseSend("error", { message: "another turn is already running" });
    return;
  }
  currentTurnActive = true;
  try {
    const ctxLine = activeContext.origin
      ? `\n\nActive origin: ${activeContext.origin}\nActive URL: ${activeContext.url || activeContext.origin}`
      : "";

    const iterator = query({
      prompt: userText,
      options: {
        model: effectiveModel,
        mcpServers: { "monkey-browser": monkeyMcp },
        allowedTools: ALLOWED_MCP_TOOLS,
        disallowedTools: BUILTIN_TOOLS_TO_BLOCK,
        permissionMode: "bypassPermissions",
        systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT + ctxLine },
        resume: resumeSessionId || undefined,
      },
    });

    for await (const msg of iterator) {
      // Log a compact view of every SDK message — this is invaluable when the loop
      // stops unexpectedly. We don't dump full payloads, just shape.
      log("debug", "sdk<-", `type=${msg.type}${msg.subtype ? "/" + msg.subtype : ""}`, sdkShape(msg));

      if (msg.type === "system" && msg.subtype === "init") {
        // Echo session id so the extension can store it for the current origin.
        sseSend("session", { sessionId: msg.session_id, origin: activeContext.origin });
      } else if (msg.type === "assistant" && msg.message && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text) {
            sseSend("assistant-text", { text: block.text });
          } else if (block.type === "tool_use") {
            log("info", "sdk", `model wants tool ${block.name}`, block.input);
          }
        }
        if (msg.message.stop_reason) {
          log("info", "sdk", `assistant stop_reason=${msg.message.stop_reason}`);
        }
      } else if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block.type === "tool_result") {
            log("debug", "sdk", `tool_result id=${block.tool_use_id} isErr=${!!block.is_error}`);
          }
        }
      } else if (msg.type === "result") {
        log("info", "sdk", `result subtype=${msg.subtype} isErr=${!!msg.is_error} numTurns=${msg.num_turns}`);
        sseSend("turn-end", { result: msg.result, isError: !!msg.is_error });
      }
    }
    log("info", "turn", "iterator finished");
    sseSend("turn-end", {});
  } catch (e) {
    log("error", "turn", "failed", { msg: e && e.message, stack: e && e.stack });
    sseSend("error", { message: String((e && e.message) || e) });
  } finally {
    currentTurnActive = false;
    log("info", "turn", "end");
  }
}

// ---- HTTP server ----

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
}

async function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== "/events") {
    log("debug", "http", `${req.method} ${url.pathname}`);
  }

  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, model: MODEL, connected: !!sseClient }));
  }

  if (url.pathname === "/events" && req.method === "GET") {
    log("info", "sse", "client connected");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    res.write(": connected\n\n");
    if (sseClient) {
      log("warn", "sse", "replacing existing client");
      try { sseClient.end(); } catch {}
    }
    sseClient = res;
    sseSend("ready", { model: MODEL });
    const heartbeat = setInterval(() => {
      try { res.write(": hb\n\n"); } catch {}
    }, 15000);
    req.on("close", () => {
      log("info", "sse", "client disconnected");
      clearInterval(heartbeat);
      if (sseClient === res) sseClient = null;
      for (const [id, resolve] of pendingTools) {
        log("warn", "tool", `aborting pending tool id=${id} due to disconnect`);
        resolve({ error: "extension disconnected" });
        pendingTools.delete(id);
      }
    });
    return;
  }

  if (url.pathname === "/log" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    log(body.level || "info", body.source || "ext", body.message || "", body.data);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === "/chat" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    activeContext = { origin: body.origin, url: body.url };
    const resume = body.reset ? null : (body.sessionId || null);
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    runChatTurn(body.text || "", resume, body.model || null).catch((e) => log("error", "turn", "runChatTurn rejected", { msg: e.message }));
    return;
  }

  if (url.pathname === "/tool-result" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    const resolver = pendingTools.get(body.id);
    if (resolver) {
      pendingTools.delete(body.id);
      resolver(body.result);
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === "/reset" && req.method === "POST") {
    // No-op kept for compatibility. Sessions are owned by the extension now —
    // resetting means simply not passing sessionId on the next /chat.
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, "127.0.0.1", () => {
  log("info", "boot", `listening on http://127.0.0.1:${PORT} model=${MODEL} log=${LOG_PATH}`);
});
