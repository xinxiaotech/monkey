// Agent tool definitions and dispatch.
// Tools that need to touch the page send messages to the active tab's content script.

import { getPatches, upsertPatch, deletePatch, togglePatch } from "./storage.js";

// Inject arbitrary user JS into the page's MAIN world via chrome.userScripts,
// the official Chrome API for userscript-style execution. Unlike
// chrome.scripting.executeScript + new Function (which Trusted Types blocks
// on sites like x.com), chrome.userScripts accepts code as a literal string
// and Chrome injects it as a first-class script — fully bypassing page CSP
// including Trusted Types.
//
// REQUIRES: the "userScripts" manifest permission AND the user has enabled the
// "Allow User Scripts" toggle in chrome://extensions for this extension.
// If unavailable, returns { error } describing how to enable it.
export async function injectScriptMain(tabId, code, patchId) {
  if (!chrome.userScripts || typeof chrome.userScripts.execute !== "function") {
    return {
      error:
        "chrome.userScripts.execute is unavailable. Enable 'Allow User Scripts' " +
        "in chrome://extensions (Developer mode → toggle on the Monkey extension) " +
        "and use Chrome 137+.",
    };
  }
  try {
    await chrome.userScripts.execute({
      target: { tabId },
      js: [{ code: code || "" }],
      world: "MAIN",
    });
    return { ok: true, patchId: patchId || "ephemeral" };
  } catch (e) {
    return { error: `userScripts.execute failed: ${e && e.message || e}` };
  }
}

export const TOOLS = [
  {
    name: "inspect_dom",
    description:
      "Get a compact snapshot of the visible DOM in the active tab. Returns a tree of {tag, id, class, text}. Use this to understand structure before writing a patch.",
    input_schema: {
      type: "object",
      properties: {
        maxNodes: { type: "integer", description: "Max nodes to return (default 400)" },
      },
    },
  },
  {
    name: "query_selector",
    description:
      "Run a CSS selector against the active tab's DOM and return matching elements with their attributes and text.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        limit: { type: "integer", description: "Max results (default 20)" },
      },
      required: ["selector"],
    },
  },
  {
    name: "get_network_log",
    description:
      "Return recent fetch/XHR calls captured on the active tab (url, method, status). Useful for discovering the site's APIs.",
    input_schema: {
      type: "object",
      properties: { limit: { type: "integer", description: "Default 50" } },
    },
  },
  {
    name: "list_patches",
    description: "List saved patches for the current origin.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "save_patch",
    description:
      "Save a patch for the current origin. It will be applied on every future visit. Pick the smallest 'kind' that fits the task.\n" +
      "- kind=style: pure CSS in `css` field.\n" +
      "- kind=script: JS in `code`, injected as a <script> tag in the page's MAIN world. BLOCKED BY STRICT CSP on many real sites (x.com, GitHub, banks). If your CSP probe came back empty consoleLogs, use scriptMain instead.\n" +
      "- kind=scriptMain: JS in `code`, injected via chrome.scripting.executeScript with world:'MAIN'. **Bypasses page CSP** because Chrome treats it as privileged extension code. Runs AFTER page load (and on SPA pushState navigations). Use this for clickable buttons, fetch calls, MutationObservers, and anything else dynamic on CSP-strict sites. The patch should be idempotent (check for an existing marker before adding decorations, since it may run multiple times on SPA navigation).\n" +
      "- kind=net: JS in `code` evaluating to a body for `(req, info) => Response|undefined`. Return a Response to short-circuit, or undefined to pass through.\n" +
      "- kind=overlay: full-page iframe replacement. `code` is HTML or JS run INSIDE the overlay iframe (sandboxed, so inline scripts work). It can call the site's API via window.parent.postMessage or the helper monkey.siteFetchJson.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Stable id to update an existing patch; omit for new." },
        kind: { type: "string", enum: ["script", "scriptMain", "style", "net", "overlay"] },
        description: { type: "string", description: "Short human description of what this patch does." },
        code: { type: "string" },
        css: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["kind", "description"],
    },
  },
  {
    name: "test_patch",
    description:
      "Apply a patch ephemerally to the current tab WITHOUT saving it. Use to validate before save_patch. Reverts on reload. scriptMain runs immediately via privileged injection (bypasses CSP).",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["script", "scriptMain", "style", "net", "overlay"] },
        code: { type: "string" },
        css: { type: "string" },
      },
      required: ["kind"],
    },
  },
  {
    name: "delete_patch",
    description: "Delete a saved patch by id from the current origin.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "toggle_patch",
    description: "Enable or disable a saved patch by id.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" }, enabled: { type: "boolean" } },
      required: ["id", "enabled"],
    },
  },
  {
    name: "reload_tab",
    description: "Reload the active tab to verify a saved patch applies cleanly from a fresh load.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_patch",
    description: "Return the full code/css of a saved patch by id so you can read your own previous work.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "screenshot",
    description:
      "Capture a PNG screenshot of the active tab's visible viewport and return it as an image you can SEE directly. Use this whenever you need to know what the page actually looks like — after save_patch + verify_patch, after applying an overlay, when the user says 'doesn't look right', or whenever you're uncertain whether a CSS change took effect. This is your primary way to verify visual outcomes. Captures whatever is currently rendered, including overlay iframe contents.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "evaluate_js",
    description:
      "Run arbitrary JavaScript in the active tab's MAIN world and return the value. Use this for direct introspection — e.g. `document.readyState`, `document.body && document.body.outerHTML.length`, `getComputedStyle(document.querySelector('.foo')).fontSize`. Supports `await`. Use this instead of speculating about what a patch did. The returned value is JSON-serialized; non-serializable values come back as their string form.",
    input_schema: {
      type: "object",
      properties: { code: { type: "string", description: "JS expression or body. Top-level await and top-level return both work." } },
      required: ["code"],
    },
  },
  {
    name: "verify_patch",
    description:
      "Verify that saved patches load and behave correctly. Reloads the active tab, waits for it to finish loading, then returns: the current title/URL, any errors thrown while patches applied, recent console errors, and (if `expectSelector` is given) how many elements match plus a sample. Use this after save_patch to confirm the patch works on a fresh page load.",
    input_schema: {
      type: "object",
      properties: {
        expectSelector: {
          type: "string",
          description: "Optional CSS selector that should match after the patch applies — e.g. '#monkey-grid' or '.post-card'.",
        },
        expectTextContains: {
          type: "string",
          description: "Optional substring that should appear somewhere in matched elements' text.",
        },
        skipReload: {
          type: "boolean",
          description: "If true, just inspect the current page instead of reloading first. Default false.",
        },
        tabId: { type: "integer", description: "Optional target tab ID (defaults to active tab)." },
      },
    },
  },
  {
    name: "list_tabs",
    description: "List open browser tabs with tabId, title, url, origin, and active status.",
    input_schema: {
      type: "object",
      properties: {
        currentWindowOnly: { type: "boolean", description: "Only list tabs in the current browser window." },
      },
    },
  },
  {
    name: "get_active_tab",
    description: "Get tabId, title, url, and origin of the currently active browser tab.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "open_tab",
    description: "Open a new browser tab at the given URL.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        active: { type: "boolean", description: "Focus the new tab (default true)." },
        waitForLoad: { type: "boolean", description: "Wait until page load completes (default true)." },
      },
      required: ["url"],
    },
  },
  {
    name: "navigate",
    description: "Navigate a tab (default: active tab) to a URL.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        tabId: { type: "integer" },
        waitForLoad: { type: "boolean", description: "Wait until page load completes (default true)." },
      },
      required: ["url"],
    },
  },
  {
    name: "switch_tab",
    description: "Focus/activate a browser tab by tabId.",
    input_schema: {
      type: "object",
      properties: { tabId: { type: "integer" } },
      required: ["tabId"],
    },
  },
  {
    name: "close_tab",
    description: "Close a browser tab by tabId (defaults to active tab).",
    input_schema: {
      type: "object",
      properties: { tabId: { type: "integer" } },
    },
  },
  {
    name: "go_back",
    description: "Navigate back in tab history.",
    input_schema: {
      type: "object",
      properties: { tabId: { type: "integer" }, waitForLoad: { type: "boolean" } },
    },
  },
  {
    name: "go_forward",
    description: "Navigate forward in tab history.",
    input_schema: {
      type: "object",
      properties: { tabId: { type: "integer" }, waitForLoad: { type: "boolean" } },
    },
  },
  {
    name: "click",
    description: "Click an element on the page by CSS selector, visible text, or viewport (x, y) coordinates.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        index: { type: "integer" },
        tabId: { type: "integer" },
      },
    },
  },
  {
    name: "type",
    description: "Type or fill text into an input, textarea, or contenteditable element.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        clear: { type: "boolean" },
        submit: { type: "boolean" },
        tabId: { type: "integer" },
      },
      required: ["selector", "text"],
    },
  },
  {
    name: "press_key",
    description: "Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown) on the focused element or a selector.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string" },
        selector: { type: "string" },
        ctrl: { type: "boolean" },
        shift: { type: "boolean" },
        alt: { type: "boolean" },
        meta: { type: "boolean" },
        tabId: { type: "integer" },
      },
      required: ["key"],
    },
  },
  {
    name: "scroll",
    description: "Scroll the page or a scrollable element.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        x: { type: "integer" },
        y: { type: "integer" },
        deltaX: { type: "integer" },
        deltaY: { type: "integer" },
        position: { type: "string", enum: ["top", "bottom"] },
        tabId: { type: "integer" },
      },
    },
  },
  {
    name: "wait_for",
    description: "Wait for a CSS selector or text to appear (or become hidden) on the page.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        state: { type: "string", enum: ["attached", "visible", "hidden"] },
        timeoutMs: { type: "integer" },
        tabId: { type: "integer" },
      },
    },
  },
];

function rawSendToTab(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

// If the content script isn't loaded (common after the extension is reloaded
// while tabs are still open), inject it on-demand and retry the message.
async function sendToTab(tabId, message) {
  try {
    return await rawSendToTab(tabId, message);
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(e.message)) {
      throw e;
    }
    // Inject MAIN-world hooks then ISOLATED early.js, mirroring the manifest order.
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/hooks.js"],
        world: "MAIN",
        injectImmediately: true,
      });
    } catch (injErr) {
      // hooks.js failing is OK on some pages; fall through and try early.js.
      console.warn("[monkey] hooks.js inject failed:", injErr.message);
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/early.js"],
        world: "ISOLATED",
        injectImmediately: true,
      });
    } catch (injErr) {
      throw new Error(`content script injection failed: ${injErr.message}`);
    }
    // Give early.js a beat to register its onMessage listener.
    await new Promise((res) => setTimeout(res, 80));
    return await rawSendToTab(tabId, message);
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function summarizeTab(tab) {
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    active: !!tab.active,
    pinned: !!tab.pinned,
    title: tab.title || "",
    url: tab.url || "",
    origin: originOf(tab.url),
    status: tab.status || null,
  };
}

async function resolveTabContext(input = {}, ctx = {}) {
  let tab = null;
  if (typeof input.tabId === "number") {
    tab = await chrome.tabs.get(input.tabId);
  } else if (ctx && typeof ctx.tabId === "number") {
    try {
      tab = await chrome.tabs.get(ctx.tabId);
    } catch {
      tab = null;
    }
  }
  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active || null;
  }
  if (!tab || !tab.url || !/^https?:/.test(tab.url)) {
    const httpTabs = await chrome.tabs.query({ active: true });
    const fallback = httpTabs.find((t) => t.url && /^https?:/.test(t.url));
    if (fallback) tab = fallback;
  }
  if (!tab) {
    throw new Error("No active browser tab found. Open a webpage or pass a valid tabId.");
  }
  const url = tab.url || (ctx && ctx.url) || "";
  const origin = originOf(url) || (ctx && ctx.origin) || null;
  return { tabId: tab.id, origin, url, tab };
}

async function waitForTabComplete(tabId, timeoutMs = 15000) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (t && t.status === "complete") return "complete";
  } catch {}
  return new Promise((resolve) => {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(reason);
    };
    function onUpdated(updatedId, info) {
      if (updatedId === tabId && info.status === "complete") finish("complete");
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}

// Reload tab and wait until it finishes loading. Resolves when status becomes
// "complete" or after a timeout. The new content script is then alive.
async function reloadAndWait(tabId, timeoutMs = 12000) {
  await chrome.tabs.reload(tabId);
  return new Promise((resolve) => {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(reason);
    };
    function onUpdated(updatedId, info) {
      if (updatedId === tabId && info.status === "complete") finish("complete");
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}

// Poll the content script with a cheap verify/ready message until it answers
// (the new content script may take a moment to register its onMessage listener).
async function waitForContentScript(tabId, attempts = 10) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await sendToTab(tabId, { type: "verify/ready" });
      if (r && r.ok) return r.result;
    } catch {}
    await new Promise((res) => setTimeout(res, 200));
  }
  return null;
}

export async function runTool(name, input = {}, ctx = {}) {
  // ---- Tab management & navigation tools (do not require an http/https active tab) ----
  switch (name) {
    case "list_tabs": {
      const query = input.currentWindowOnly ? { currentWindow: true } : {};
      const tabs = await chrome.tabs.query(query);
      return { tabs: tabs.map(summarizeTab) };
    }
    case "get_active_tab": {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) return { error: "No active tab found" };
      return summarizeTab(tab);
    }
    case "open_tab": {
      if (!input.url) return { error: "open_tab requires url" };
      const tab = await chrome.tabs.create({
        url: input.url,
        active: input.active !== false,
      });
      let loadStatus = "skipped";
      if (input.waitForLoad !== false) {
        loadStatus = await waitForTabComplete(tab.id);
      }
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return { ...summarizeTab(fresh), loadStatus };
    }
    case "switch_tab": {
      if (typeof input.tabId !== "number") return { error: "switch_tab requires tabId" };
      const tab = await chrome.tabs.update(input.tabId, { active: true });
      if (tab && typeof tab.windowId === "number") {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { ok: true, ...summarizeTab(tab) };
    }
    case "close_tab": {
      let targetId = input.tabId;
      if (typeof targetId !== "number") {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!active) return { error: "No active tab to close" };
        targetId = active.id;
      }
      await chrome.tabs.remove(targetId);
      return { ok: true, closedTabId: targetId };
    }
    case "navigate": {
      if (!input.url) return { error: "navigate requires url" };
      let targetId = input.tabId;
      if (typeof targetId !== "number") {
        if (ctx && typeof ctx.tabId === "number") {
          targetId = ctx.tabId;
        } else {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (!active) return { error: "No active tab found" };
          targetId = active.id;
        }
      }
      await chrome.tabs.update(targetId, { url: input.url });
      let loadStatus = "skipped";
      if (input.waitForLoad !== false) {
        loadStatus = await waitForTabComplete(targetId);
      }
      const fresh = await chrome.tabs.get(targetId);
      return { ...summarizeTab(fresh), loadStatus };
    }
    case "go_back": {
      const { tabId } = await resolveTabContext(input, ctx);
      await chrome.tabs.goBack(tabId);
      if (input.waitForLoad !== false) await waitForTabComplete(tabId, 8000);
      const fresh = await chrome.tabs.get(tabId);
      return { ok: true, ...summarizeTab(fresh) };
    }
    case "go_forward": {
      const { tabId } = await resolveTabContext(input, ctx);
      await chrome.tabs.goForward(tabId);
      if (input.waitForLoad !== false) await waitForTabComplete(tabId, 8000);
      const fresh = await chrome.tabs.get(tabId);
      return { ok: true, ...summarizeTab(fresh) };
    }
  }

  // ---- Patch storage tools (can accept explicit origin or resolve from tab) ----
  if (["list_patches", "save_patch", "delete_patch", "toggle_patch", "get_patch"].includes(name)) {
    let origin = input.origin || null;
    if (!origin) {
      const resolved = await resolveTabContext(input, ctx);
      origin = resolved.origin;
    }
    if (!origin) return { error: "Could not determine origin (focus an http/https tab or pass origin)" };
    if (name === "list_patches") {
      return await getPatches(origin);
    }
    if (name === "save_patch") {
      const { tabId: _t, origin: _o, ...patchFields } = input;
      const saved = await upsertPatch(origin, patchFields);
      return { ok: true, id: saved.id, origin };
    }
    if (name === "delete_patch") {
      await deletePatch(origin, input.id);
      return { ok: true, origin };
    }
    if (name === "toggle_patch") {
      await togglePatch(origin, input.id, input.enabled);
      return { ok: true, origin };
    }
    if (name === "get_patch") {
      const list = await getPatches(origin);
      const p = list.find((x) => x.id === input.id);
      if (!p) return { error: `no patch with id ${input.id} for ${origin}` };
      return p;
    }
  }

  // ---- Tab-scoped inspection, control, and patching tools ----
  const { tabId, origin } = await resolveTabContext(input, ctx);
  switch (name) {
    case "click": {
      const r = await sendToTab(tabId, { type: "control/click", opts: input });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "type": {
      const r = await sendToTab(tabId, { type: "control/type", opts: input });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "press_key": {
      const r = await sendToTab(tabId, { type: "control/press_key", opts: input });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "scroll": {
      const r = await sendToTab(tabId, { type: "control/scroll", opts: input });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "wait_for": {
      const r = await sendToTab(tabId, { type: "control/wait_for", opts: input });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "inspect_dom": {
      const r = await sendToTab(tabId, { type: "inspect/dom", opts: input || {} });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "query_selector": {
      const r = await sendToTab(tabId, {
        type: "inspect/query",
        selector: input.selector,
        limit: input.limit,
      });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "get_network_log": {
      const r = await sendToTab(tabId, { type: "inspect/network", opts: input || {} });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "test_patch": {
      if (input.kind === "scriptMain") {
        return await injectScriptMain(tabId, input.code, "ephemeral-" + Date.now());
      }
      const r = await sendToTab(tabId, { type: "patch/test", patch: input });
      return r && r.ok ? { ok: true } : { error: (r && r.error) || "no response" };
    }
    case "reload_tab": {
      if (input.waitForLoad) {
        const status = await reloadAndWait(tabId);
        return { ok: true, status };
      }
      await chrome.tabs.reload(tabId);
      return { ok: true };
    }
    case "screenshot": {
      let tab = await chrome.tabs.get(tabId);
      if (!tab.active) {
        await chrome.tabs.update(tabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        tab = await chrome.tabs.get(tabId);
      }
      // Give the page a beat to paint if it was just reloaded or focused.
      await new Promise((r) => setTimeout(r, 120));
      let dataUrl;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      } catch (e) {
        return { error: `captureVisibleTab failed: ${e.message}` };
      }
      const base64 = (dataUrl || "").split(",", 2)[1] || "";
      return {
        __image: { mediaType: "image/png", base64 },
        note: `Screenshot of ${tab.url} (tabId=${tab.id}, viewport)`,
      };
    }
    case "evaluate_js": {
      const r = await sendToTab(tabId, { type: "eval/main", code: input.code });
      return r && r.ok ? r.result : { error: (r && r.error) || "no response" };
    }
    case "verify_patch": {
      let reloadResult = "skipped";
      if (!input.skipReload) {
        reloadResult = await reloadAndWait(tabId);
        const ready = await waitForContentScript(tabId);
        if (!ready) return { error: "content script did not come back after reload" };
      }
      const errR = await sendToTab(tabId, { type: "patch/errors" });
      const errors = (errR && errR.ok && errR.result) || { patchErrors: [], consoleErrors: [], consoleLogs: [] };
      let match = undefined;
      if (input.expectSelector) {
        const q = await sendToTab(tabId, { type: "inspect/query", selector: input.expectSelector, limit: 10 });
        const els = (q && q.ok && q.result) || [];
        let texts = els.map((e) => e.text || "");
        let textOk = true;
        if (input.expectTextContains) {
          textOk = texts.some((t) => t.includes(input.expectTextContains));
        }
        match = { selector: input.expectSelector, count: els.length, textOk, sample: els.slice(0, 3) };
      }
      const dom = await sendToTab(tabId, { type: "inspect/dom", opts: { maxNodes: 150 } });
      return {
        reloaded: reloadResult,
        tabId,
        origin,
        url: (dom && dom.ok && dom.result && dom.result.url) || null,
        title: (dom && dom.ok && dom.result && dom.result.title) || null,
        patchErrors: errors.patchErrors,
        consoleErrors: errors.consoleErrors,
        consoleLogs: errors.consoleLogs || [],
        match,
        domTruncated: !!(dom && dom.ok && dom.result && dom.result.truncated),
        domNodeCount: (dom && dom.ok && dom.result && dom.result.nodes && dom.result.nodes.length) || 0,
      };
    }
    default:
      return { error: `unknown tool ${name}` };
  }
}
