// Overlay iframe runtime. The patch's JS code is sent in by the content script via postMessage.
// We expose a `monkey` helper for calling the host site's APIs (so the overlay can fetch real data).

(() => {
  const params = new URLSearchParams(location.search);
  const patchId = params.get("patch");

  const pending = new Map();
  let seq = 0;

  function siteFetch(url, init) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      window.parent.postMessage(
        { tag: "monkey:overlay", patchId, type: "siteFetch", id, req: { url, init } },
        "*"
      );
    });
  }

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (!m || m.tag !== "monkey:overlay" || m.patchId !== patchId) return;
    if (m.type === "patch") {
      runPatch(m.code);
    } else if (m.type === "siteFetchResult" && pending.has(m.id)) {
      pending.get(m.id).resolve(m.result);
      pending.delete(m.id);
    }
  });

  // Helper exposed to the patch code.
  window.monkey = {
    siteFetch,
    siteFetchJson: async (url, init) => {
      const r = await siteFetch(url, init);
      if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
      try { return JSON.parse(r.body); } catch { return r.body; }
    },
    root: document.getElementById("root"),
  };

  function runPatch(code) {
    const trimmed = (code || "").trimStart();
    // If the patch looks like an HTML document, render it as one. This lets the
    // agent author overlays as plain HTML when that's more natural.
    const looksLikeHtml =
      /^<!DOCTYPE\b/i.test(trimmed) || /^<html\b/i.test(trimmed) || /^<body\b/i.test(trimmed);
    if (looksLikeHtml) {
      try {
        // Stash monkey on parent so we can rehydrate after document.open() wipes globals.
        const m = window.monkey;
        document.open();
        document.write(code);
        document.close();
        // After document.open, re-expose monkey on the new document's window.
        window.monkey = m;
      } catch (e) {
        document.body && (document.body.textContent = "Overlay HTML failed: " + e.message);
        console.error("[monkey overlay] html render error:", e);
      }
      return;
    }
    try {
      // Otherwise treat code as a JS body. `monkey` is the helper API.
      // eslint-disable-next-line no-new-func
      new Function("monkey", code)(window.monkey);
    } catch (e) {
      const root = document.getElementById("root") || document.body;
      if (root) root.textContent = "Overlay patch failed: " + e.message;
      console.error("[monkey overlay] patch error:", e);
    }
  }

  // Ask for the patch code.
  window.parent.postMessage({ tag: "monkey:overlay", patchId, type: "getPatch" }, "*");
})();
