// Runs in the page's MAIN world at document_start (injected via <script src> tag).
// Captures fetch + XHR for inspection, and applies optional network rewrite rules.

(() => {
  if (window.__monkey__) return; // idempotent
  const MSG_TAG = "monkey:v1";
  const MAX_LOG = 200;
  const log = []; // ring buffer

  /** @type {{id:string, fn:(req:Request, info:object)=>Promise<Response|undefined>|Response|undefined}[]} */
  const netRules = [];

  function pushLog(entry) {
    log.push(entry);
    if (log.length > MAX_LOG) log.shift();
  }

  // ---- fetch override ----
  const origFetch = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    const t0 = performance.now();
    const req = input instanceof Request ? input : new Request(input, init);
    let url, method;
    try { url = req.url; method = req.method; } catch { url = String(input); method = (init && init.method) || "GET"; }

    // Apply rewrite rules in order; first one to return a Response wins.
    for (const rule of netRules) {
      try {
        const out = await rule.fn(req.clone(), { url, method });
        if (out instanceof Response) {
          pushLog({ kind: "fetch", url, method, status: out.status, rewrittenBy: rule.id, t: Date.now(), ms: performance.now() - t0 });
          return out;
        }
      } catch (e) {
        console.warn("[monkey] net rule failed:", rule.id, e);
      }
    }

    try {
      const resp = await origFetch(req);
      pushLog({ kind: "fetch", url, method, status: resp.status, t: Date.now(), ms: performance.now() - t0 });
      return resp;
    } catch (e) {
      pushLog({ kind: "fetch", url, method, error: String(e), t: Date.now(), ms: performance.now() - t0 });
      throw e;
    }
  };

  // ---- XHR override ----
  const OrigXHR = window.XMLHttpRequest;
  const origOpen = OrigXHR.prototype.open;
  const origSend = OrigXHR.prototype.send;
  OrigXHR.prototype.open = function (method, url, ...rest) {
    this.__monkey = { method, url };
    return origOpen.call(this, method, url, ...rest);
  };
  OrigXHR.prototype.send = function (body) {
    const meta = this.__monkey || {};
    const t0 = performance.now();
    this.addEventListener("loadend", () => {
      pushLog({
        kind: "xhr",
        url: meta.url,
        method: meta.method,
        status: this.status,
        t: Date.now(),
        ms: performance.now() - t0,
      });
    });
    return origSend.call(this, body);
  };

  // ---- bridge: respond to messages from the isolated content script ----
  window.addEventListener("message", async (ev) => {
    const m = ev.data;
    if (!m || m.tag !== MSG_TAG || m.dir !== "iso->main") return;
    let result;
    try {
      if (m.method === "getNetworkLog") {
        const opts = m.params || {};
        const limit = opts.limit || 50;
        result = log.slice(-limit);
      } else if (m.method === "setNetRules") {
        netRules.length = 0;
        for (const r of m.params || []) {
          // r.code is user-provided JS that should evaluate to a function (req, info) => Response|undefined
          try {
            // eslint-disable-next-line no-new-func
            const fn = new Function("req", "info", `${r.code}`);
            netRules.push({ id: r.id, fn });
          } catch (e) {
            console.error("[monkey] bad net rule:", r.id, e);
          }
        }
        result = { ok: true, count: netRules.length };
      } else if (m.method === "evalJs") {
        // Evaluate arbitrary JS in this MAIN world. The expression's value (or
        // the result of an awaited Promise) is returned. Body-style code is
        // wrapped so a top-level `return` works.
        const { code } = m.params || {};
        try {
          let value;
          try {
            // Try as expression first.
            // eslint-disable-next-line no-new-func
            value = await new Function(`return (async () => (${code}))()`)();
          } catch {
            // Fall back to statement body with explicit return.
            // eslint-disable-next-line no-new-func
            value = await new Function(`return (async () => { ${code} })()`)();
          }
          let serialized;
          try { serialized = JSON.parse(JSON.stringify(value)); }
          catch { serialized = String(value); }
          result = { ok: true, value: serialized };
        } catch (e) {
          result = { ok: false, error: String(e && e.message || e), stack: e && e.stack };
        }
      } else if (m.method === "siteFetch") {
        // Used by overlay iframes to call site APIs from the page's origin (cookies, etc).
        const { url, init } = m.params || {};
        try {
          const r = await origFetch(url, init);
          const text = await r.text();
          result = { ok: true, status: r.status, headers: Object.fromEntries(r.headers), body: text };
        } catch (e) {
          result = { ok: false, error: String(e) };
        }
      } else {
        result = { error: "unknown method " + m.method };
      }
    } catch (e) {
      result = { error: String(e) };
    }
    window.postMessage({ tag: MSG_TAG, dir: "main->iso", id: m.id, result }, "*");
  });

  // ---- console capture ----
  // Wrap console.log/info/warn/error so the agent can read its patches' output.
  // We forward each call to the isolated world via postMessage (id=-1 marker).
  const safeSerialize = (v) => {
    if (v === null || v === undefined) return String(v);
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean") return String(v);
    if (v instanceof Error) return v.stack || v.message;
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level].bind(console);
    console[level] = function (...args) {
      try {
        const text = args.map(safeSerialize).join(" ");
        window.postMessage(
          { tag: MSG_TAG, dir: "main->iso", id: -1, result: { __monkeyConsole: true, level, text: text.slice(0, 2000), t: Date.now() } },
          "*"
        );
      } catch {}
      return orig(...args);
    };
  }

  // ---- public API for user patches running in MAIN world ----
  window.__monkey__ = {
    log: () => log.slice(),
    onFetch: (fn) => { netRules.push({ id: "user-" + Math.random().toString(36).slice(2, 8), fn }); },
  };
})();
