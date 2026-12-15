// Runs in the ISOLATED world at document_start.
// Responsibilities:
//   1. Immediately hide the page until patches are applied (avoid flash).
//   2. Inject hooks.js into the MAIN world so fetch/XHR are captured before site code runs.
//   3. Ask background for patches for this origin and apply them.
//   4. Serve as a bridge between background and the page's MAIN world.

(() => {
  const ORIGIN = location.origin;
  // Monkey Hub (lib/hub.js HUB_ORIGIN): never apply patches there, so none can drive its install button.
  if (ORIGIN === "https://monkey-patches.h0st.cloud") return;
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
        } else if (msg.type === "control/click") {
          sendResponse({ ok: true, result: await controlClick(msg.opts || {}) });
        } else if (msg.type === "control/type") {
          sendResponse({ ok: true, result: await controlType(msg.opts || {}) });
        } else if (msg.type === "control/press_key") {
          sendResponse({ ok: true, result: await controlPressKey(msg.opts || {}) });
        } else if (msg.type === "control/scroll") {
          sendResponse({ ok: true, result: await controlScroll(msg.opts || {}) });
        } else if (msg.type === "control/wait_for") {
          sendResponse({ ok: true, result: await controlWaitFor(msg.opts || {}) });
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

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function describeEl(el) {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : null,
      id: el.id || null,
      text: (el.innerText || el.textContent || "").trim().slice(0, 120),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function findByText(text, index = 0) {
    const needle = String(text || "").trim().toLowerCase();
    if (!needle) return null;
    const interactive = Array.from(
      document.querySelectorAll(
        'a, button, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input[type="submit"], input[type="button"], label, summary'
      )
    );
    const matchesInteractive = interactive.filter((el) => {
      if (!isElementVisible(el)) return false;
      const t = (el.innerText || el.textContent || el.getAttribute("aria-label") || el.value || "")
        .trim()
        .toLowerCase();
      return t.includes(needle);
    });
    if (matchesInteractive[index]) return matchesInteractive[index];

    const all = Array.from(document.querySelectorAll("body *")).filter((el) => {
      if (!isElementVisible(el)) return false;
      if (["script", "style", "noscript"].includes(el.tagName.toLowerCase())) return false;
      const t = (el.innerText || el.textContent || "").trim().toLowerCase();
      if (!t.includes(needle)) return false;
      // Prefer deepest matching element so we don't click a huge wrapper div.
      return !Array.from(el.children).some((child) =>
        (child.innerText || child.textContent || "").trim().toLowerCase().includes(needle)
      );
    });
    return all[index] || null;
  }

  async function controlClick({ selector, text, x, y, index = 0 } = {}) {
    let el = null;
    let clientX = x;
    let clientY = y;

    if (selector) {
      const els = Array.from(document.querySelectorAll(selector));
      el = els[index] || null;
      if (!el) return { error: `No element matched selector "${selector}" (index ${index})` };
    } else if (text) {
      el = findByText(text, index);
      if (!el) return { error: `No visible element matched text "${text}" (index ${index})` };
    } else if (typeof x === "number" && typeof y === "number") {
      el = document.elementFromPoint(x, y);
      if (!el) return { error: `No element found at (${x}, ${y})` };
    } else {
      return { error: "click requires one of: selector, text, or x & y" };
    }

    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {}
    await new Promise((r) => setTimeout(r, 30));

    const rect = el.getBoundingClientRect();
    if (typeof clientX !== "number") clientX = rect.left + rect.width / 2;
    if (typeof clientY !== "number") clientY = rect.top + rect.height / 2;

    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch {}
    }

    const evtInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
    };
    try { el.dispatchEvent(new PointerEvent("pointerdown", evtInit)); } catch {}
    el.dispatchEvent(new MouseEvent("mousedown", evtInit));
    try { el.dispatchEvent(new PointerEvent("pointerup", { ...evtInit, buttons: 0 })); } catch {}
    el.dispatchEvent(new MouseEvent("mouseup", { ...evtInit, buttons: 0 }));
    if (typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent("click", { ...evtInit, buttons: 0 }));
    }

    return { ok: true, target: describeEl(el) };
  }

  function setNativeInputValue(el, value) {
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    const proto =
      tag === "textarea"
        ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
        : tag === "input"
        ? window.HTMLInputElement && window.HTMLInputElement.prototype
        : null;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.set === "function") {
      desc.set.call(el, value);
    } else if ("value" in el) {
      el.value = value;
    } else if (el.isContentEditable) {
      el.textContent = value;
    }
  }

  async function controlType({ selector, text = "", clear = true, submit = false } = {}) {
    if (!selector) return { error: "type requires a selector" };
    const el = document.querySelector(selector);
    if (!el) return { error: `No element matched selector "${selector}"` };

    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {}
    if (typeof el.focus === "function") el.focus();

    const current = el.isContentEditable ? (el.textContent || "") : ("value" in el ? String(el.value || "") : "");
    const nextValue = clear ? String(text) : current + String(text);

    if (el.isContentEditable) {
      if (clear) el.textContent = "";
      try {
        document.execCommand("insertText", false, String(text));
      } catch {
        el.textContent = nextValue;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(text), inputType: "insertText" }));
    } else {
      setNativeInputValue(el, nextValue);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(text), inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }

    if (submit) {
      await controlPressKey({ key: "Enter", selector });
      if (el.form && typeof el.form.requestSubmit === "function") {
        try { el.form.requestSubmit(); } catch {}
      }
    }

    return {
      ok: true,
      target: describeEl(el),
      valueLength: nextValue.length,
      submitted: !!submit,
    };
  }

  async function controlPressKey({ key, selector, ctrl = false, shift = false, alt = false, meta = false } = {}) {
    if (!key) return { error: "press_key requires a key" };
    let target = selector ? document.querySelector(selector) : document.activeElement || document.body;
    if (selector && !target) return { error: `No element matched selector "${selector}"` };
    if (selector && typeof target.focus === "function") target.focus();

    const init = {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: !!ctrl,
      shiftKey: !!shift,
      altKey: !!alt,
      metaKey: !!meta,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    return { ok: true, key, target: describeEl(target) };
  }

  async function controlScroll({ selector, x, y, deltaX, deltaY, position } = {}) {
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) return { error: `No element matched selector "${selector}"` };
      if (position === "top") {
        el.scrollTop = 0;
      } else if (position === "bottom") {
        el.scrollTop = el.scrollHeight;
      } else if (typeof x === "number" || typeof y === "number") {
        el.scrollTo(typeof x === "number" ? x : el.scrollLeft, typeof y === "number" ? y : el.scrollTop);
      } else if (typeof deltaX === "number" || typeof deltaY === "number") {
        el.scrollBy(deltaX || 0, deltaY || 0);
      } else {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      return { ok: true, scrollX: el.scrollLeft, scrollY: el.scrollTop, target: describeEl(el) };
    }

    if (position === "top") {
      window.scrollTo(0, 0);
    } else if (position === "bottom") {
      window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 0);
    } else if (typeof x === "number" || typeof y === "number") {
      window.scrollTo(typeof x === "number" ? x : window.scrollX, typeof y === "number" ? y : window.scrollY);
    } else {
      window.scrollBy(deltaX || 0, deltaY !== undefined ? deltaY : 600);
    }
    return {
      ok: true,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight || 0,
    };
  }

  async function controlWaitFor({ selector, text, state = "attached", timeoutMs = 10000 } = {}) {
    if (!selector && !text) return { error: "wait_for requires selector or text" };
    const deadline = Date.now() + Math.max(100, Math.min(timeoutMs || 10000, 60000));

    const check = () => {
      if (selector) {
        const el = document.querySelector(selector);
        if (state === "hidden") return !el || !isElementVisible(el) ? { matched: true } : null;
        if (state === "visible") return el && isElementVisible(el) ? { matched: true, target: describeEl(el) } : null;
        return el ? { matched: true, target: describeEl(el) } : null;
      }
      const needle = String(text).toLowerCase();
      const bodyText = (document.body ? document.body.innerText || document.body.textContent : "") || "";
      const hasText = bodyText.toLowerCase().includes(needle);
      if (state === "hidden") return !hasText ? { matched: true } : null;
      return hasText ? { matched: true, text } : null;
    };

    const immediate = check();
    if (immediate) return { ok: true, ...immediate, waitedMs: 0 };

    const start = Date.now();
    return new Promise((resolve) => {
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearInterval(poll);
        resolve(res);
      };
      const tick = () => {
        const hit = check();
        if (hit) finish({ ok: true, ...hit, waitedMs: Date.now() - start });
        else if (Date.now() >= deadline) {
          finish({
            error: `Timed out after ${timeoutMs}ms waiting for ${selector ? `selector "${selector}"` : `text "${text}"`} (${state})`,
          });
        }
      };
      const observer = new MutationObserver(tick);
      try {
        observer.observe(document.documentElement || document, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      } catch {}
      const poll = setInterval(tick, 150);
    });
  }

  // Kick things off.
  loadAndApplyPatches();
})();
