// Runs only on the Monkey Hub site. Tells the page the extension is present and turns
// "Install in Monkey" clicks into a request to open the extension's own install page.
// The page only hands over a patch id; the extension fetches the patch itself and the
// user confirms inside the extension, never on the page.
(() => {
  document.documentElement.dataset.monkeyHub = "1";
  document.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element && ev.target.closest("[data-monkey-install]");
    if (!btn) return;
    const id = btn.getAttribute("data-monkey-install");
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id || "")) return;
    ev.preventDefault();
    chrome.runtime.sendMessage({ type: "hub/open-install", id });
  });
})();
