// Runs in the ISOLATED world at document_start.
// Responsibilities:
//   1. Immediately hide the page until patches are applied (avoid flash).
//   2. Inject hooks.js into the MAIN world so fetch/XHR are captured before site code runs.
//   3. Ask background for patches for this origin and apply them.
//   4. Serve as a bridge between background and the page's MAIN world.

(() => {
  const ORIGIN = location.origin;
  const STORAGE_KEY = "monkey.v1";
  const HIDE_ID = "__monkey_hide_style__";
  // Errors thrown while applying patches on this page load. Inspectable via patch/errors.
  const patchErrors = [];
  // Uncaught window 'error' events.
  const consoleErrors = [];
  // Captured console.log/info/warn/error/debug from MAIN world (ring buffer).
  const consoleLogs = [];
  const MAX_LOGS = 200;

  // hooks.js runs in MAIN world at document_start via a separate manifest entry.

  let reveal = () => {};

  // 1. Read patches directly from storage (faster than round-tripping to the service worker).
  //    If this origin has at least one enabled patch, hide the page until we apply them.
  const patchesPromise = chrome.storage.local
    .get(STORAGE_KEY)
    .then((s) => (s[STORAGE_KEY] && s[STORAGE_KEY].patches && s[STORAGE_KEY].patches[ORIGIN]) || [])
    .catch(() => []);

  patchesPromise.then((patches) => {
    if (patches.some((p) => p.enabled !== false)) {
      const hideStyle = document.createElement("style");
      hideStyle.id = HIDE_ID;
      hideStyle.textContent = `html { visibility: hidden !important; }`;
      (document.head || document.documentElement).appendChild(hideStyle);
      reveal = () => {
        const el = document.getElementById(HIDE_ID);
        if (el) el.remove();
      };
      setTimeout(reveal, 4000); // safety net
    }
  });

  // 3. Bridge between this isolated world and the MAIN world via window messages.
  //    All bridge messages are tagged so we don't catch unrelated page messages.
  const MSG_TAG = "monkey:v1";
  const pendingMain = new Map(); // id -> resolver
  let mainSeq = 0;

  function askMain(method, params) {
    return new Promise((resolve) => {
      const id = ++mainSeq;
      pendingMain.set(id, resolve);
      window.postMessage({ tag: MSG_TAG, dir: "iso->main", id, method, params }, "*");
    });
  }

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (!m || m.tag !== MSG_TAG) return;
    if (m.dir === "main->iso") {
      // Special: id=0 means an out-of-band patch-error report from MAIN world.
      if (m.id === 0 && m.result && m.result.__monkeyPatchError) {
        patchErrors.push({
          patchId: m.result.patchId,
          kind: "script",
          message: m.result.message,
          stack: m.result.stack,
        });
        return;
      }
      // Special: id=-1 means a captured console.* call from MAIN world.
      if (m.id === -1 && m.result && m.result.__monkeyConsole) {
        consoleLogs.push({ level: m.result.level, text: m.result.text, t: m.result.t });
        if (consoleLogs.length > MAX_LOGS) consoleLogs.shift();
        return;
      }
      if (pendingMain.has(m.id)) {
        pendingMain.get(m.id)(m.result);
        pendingMain.delete(m.id);
      }
    }
  });

  // Catch any uncaught error from MAIN world (best-effort attribution).
  window.addEventListener("error", (ev) => {
    consoleErrors.push({
      message: ev.message || String(ev.error),
      source: ev.filename,
      line: ev.lineno,
    });
  });

  // 4. Apply patches read from storage.
  async function loadAndApplyPatches() {
    const patches = await patchesPromise;

    // Tell the MAIN world about any network rewrite rules baked into patches.
    const netRules = patches
      .filter((p) => p.enabled !== false && p.kind === "net")
      .map((p) => ({ id: p.id, code: p.code }));
    if (netRules.length) {
      await askMain("setNetRules", netRules);
    }

    for (const p of patches) {
      if (p.enabled === false) continue;
      try {
        if (p.kind === "style" && p.css) {
          const style = document.createElement("style");
          style.dataset.monkeyPatch = p.id;
          style.textContent = p.css;
          (document.head || document.documentElement).appendChild(style);
        } else if (p.kind === "script" && p.code) {
          await runInMain(p.code, p.id);
        } else if (p.kind === "overlay") {
          mountOverlay(p);
        }
      } catch (e) {
        const msg = String(e && e.message || e);
        console.error(`[monkey] patch ${p.id} failed:`, e);
        patchErrors.push({ patchId: p.id, kind: p.kind, message: msg, stack: e && e.stack });
      }
    }
    reveal();
  }

  // Run user-provided patch JS in the MAIN world by injecting a script tag.
  // Errors are reported back via postMessage so the isolated world can collect them.
  function runInMain(code, patchId) {
    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.dataset.monkeyPatch = patchId;
      s.textContent = `;(function(){
        try { ${code} }
        catch (e) {
          console.error("[monkey] patch ${JSON.stringify(patchId)}:", e);
          try {
            window.postMessage({ tag: "monkey:v1", dir: "main->iso", id: 0,
              result: { __monkeyPatchError: true, patchId: ${JSON.stringify(patchId)},
                        message: String(e && e.message || e), stack: e && e.stack } }, "*");
          } catch {}
        }
      })();`;
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      resolve();
    });
  }

  function mountOverlay(patch) {
    const wrap = document.createElement("div");
    wrap.id = `__monkey_overlay_${patch.id}__`;
    // patch.transparent: when true, the wrapper and iframe are transparent so
    // the underlying page is visible. The patch is responsible for its own
    // background/positioning. Click-through to the page still requires the
    // iframe contents to use pointer-events:none on body + pointer-events:auto
    // on specific elements — and even then, the iframe element itself blocks
    // events. True click-through to the page needs a scriptMain patch (see docs).
    const transparent = !!patch.transparent;
    wrap.style.cssText = `
      position: fixed; inset: 0; z-index: 2147483647; display: block;
      ${transparent ? "background: transparent; pointer-events: none;" : "background: white;"}
    `;
    const iframe = document.createElement("iframe");
    iframe.src = chrome.runtime.getURL(
      `overlay/overlay.html?patch=${encodeURIComponent(patch.id)}`
    );
    iframe.style.cssText = `width:100%; height:100%; border:0;${transparent ? "background:transparent;pointer-events:auto;" : ""}`;
    iframe.allow = "clipboard-read; clipboard-write";
    if (transparent) iframe.setAttribute("allowtransparency", "true");
    wrap.appendChild(iframe);
    (document.body || document.documentElement).appendChild(wrap);

    // Bridge: overlay iframe → content script → page MAIN world (for site API calls).
    window.addEventListener("message", async (ev) => {
      const m = ev.data;
      if (!m || m.tag !== "monkey:overlay" || m.patchId !== patch.id) return;
      if (m.type === "getPatch") {
        iframe.contentWindow.postMessage(
          { tag: "monkey:overlay", patchId: patch.id, type: "patch", code: patch.code },
          "*"
        );
      } else if (m.type === "siteFetch") {
        const result = await askMain("siteFetch", m.req);
        iframe.contentWindow.postMessage(
          { tag: "monkey:overlay", patchId: patch.id, type: "siteFetchResult", id: m.id, result },
          "*"
        );
      }
    });
  }

  // 5. Handle inspection requests from the background (for the agent's tools).
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg.type === "inspect/dom") {
          sendResponse({ ok: true, result: await inspectDom(msg.opts || {}) });
        } else if (msg.type === "inspect/network") {
          sendResponse({ ok: true, result: await askMain("getNetworkLog", msg.opts || {}) });
        } else if (msg.type === "inspect/query") {
          sendResponse({ ok: true, result: await querySelectors(msg.selector, msg.limit || 20) });
        } else if (msg.type === "patch/errors") {
          sendResponse({ ok: true, result: {
            patchErrors: patchErrors.slice(),
            consoleErrors: consoleErrors.slice(-20),
            consoleLogs: consoleLogs.slice(-50),
          }});
        } else if (msg.type === "eval/main") {
          const out = await askMain("evalJs", { code: msg.code });
          sendResponse({ ok: true, result: out });
        } else if (msg.type === "verify/ready") {
          // Cheap heartbeat after a reload to confirm the content script is alive.
          sendResponse({ ok: true, result: { url: location.href, title: document.title } });
        } else if (msg.type === "patch/test") {
          await applyOneEphemeral(msg.patch);
          sendResponse({ ok: true });
        } else if (msg.type === "patch/reload") {
          location.reload();
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: "unknown message" });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true; // async
  });

  async function applyOneEphemeral(patch) {
    if (patch.kind === "style") {
      const style = document.createElement("style");
      style.dataset.monkeyEphemeral = "1";
      style.textContent = patch.css || "";
      document.head.appendChild(style);
    } else if (patch.kind === "script") {
      await runInMain(patch.code || "", `ephemeral-${Date.now()}`);
    } else if (patch.kind === "net") {
      await askMain("setNetRules", [{ id: "ephemeral", code: patch.code }]);
    } else if (patch.kind === "overlay") {
      mountOverlay({ ...patch, id: patch.id || `ephemeral-${Date.now()}` });
    }
  }

  async function inspectDom({ maxNodes = 400, maxTextLen = 80 } = {}) {
    // Produce a compact, structured snapshot of the DOM the agent can reason about.
    const out = [];
    let count = 0;
    function walk(node, depth) {
      if (count >= maxNodes) return;
      if (node.nodeType === 1) {
        const el = node;
        const tag = el.tagName.toLowerCase();
        if (["script", "style", "noscript", "svg", "path"].includes(tag)) return;
        const id = el.id || undefined;
        const cls = el.className && typeof el.className === "string"
          ? el.className.trim().split(/\s+/).slice(0, 4).join(".")
          : undefined;
        const txt = (el.childNodes.length === 1 && el.firstChild.nodeType === 3)
          ? el.firstChild.nodeValue.trim().slice(0, maxTextLen)
          : undefined;
        out.push({ d: depth, t: tag, i: id, c: cls, x: txt || undefined });
        count++;
        for (const child of el.children) walk(child, depth + 1);
      }
    }
    walk(document.body || document.documentElement, 0);
    return {
      url: location.href,
      title: document.title,
      truncated: count >= maxNodes,
      nodes: out,
    };
  }

  async function querySelectors(selector, limit) {
    const els = Array.from(document.querySelectorAll(selector)).slice(0, limit);
    return els.map((el) => ({
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      cls: typeof el.className === "string" ? el.className : null,
      text: (el.textContent || "").trim().slice(0, 200),
      attrs: Object.fromEntries(
        Array.from(el.attributes).slice(0, 12).map((a) => [a.name, a.value])
      ),
    }));
  }

  // Kick things off.
  loadAndApplyPatches();
})();
