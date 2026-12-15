import { fetchHubPatch, checkHubPatch, markInstalled, HUB_URL } from "../lib/hub.js";
import { upsertPatch } from "../lib/storage.js";

const $ = (id) => document.getElementById(id);
const KIND_NOTE = {
  style: "This patch only adds CSS.",
  script: "This patch runs JavaScript on the site, with access to everything you can see and do there while signed in.",
  scriptMain: "This patch runs JavaScript on the site that bypasses the site's security policy, with access to everything you can see and do there while signed in.",
  net: "This patch can read and change the site's network requests and responses.",
  overlay: "This patch replaces the page with its own HTML, which can call the site's API as you.",
};

function fail(msg) {
  $("title").textContent = "Can't install this patch";
  $("error").textContent = msg;
  $("error").hidden = false;
}

const id = new URLSearchParams(location.search).get("id") || "";
if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
  fail("Missing or invalid patch id.");
} else {
  try {
    const p = await fetchHubPatch(id);
    const err = checkHubPatch(p);
    if (err) throw new Error(err);
    $("title").textContent = p.description;
    $("meta").textContent = `${p.kind} patch for ${p.origin} · ${HUB_URL}/p/${id}`;
    $("warn").textContent = (KIND_NOTE[p.kind] || "") + " Only install it if you have read the code below and trust it.";
    $("code").textContent = p.kind === "style" ? p.css : p.code;
    $("review").hidden = false;
    $("cancel").onclick = () => window.close();
    $("install").onclick = async () => {
      $("install").disabled = true;
      // No id: storage assigns a fresh local one, so a hub patch can't overwrite an existing patch.
      const patch = { kind: p.kind, description: p.description, hubSource: { id, updatedAt: p.updatedAt } };
      if (p.code) patch.code = p.code;
      if (p.css) patch.css = p.css;
      await upsertPatch(p.origin, patch);
      markInstalled(id);
      $("note").textContent = "Installed. It applies the next time you load " + p.origin + ".";
      $("cancel").textContent = "Close";
    };
  } catch (e) {
    fail(e.message || String(e));
  }
}
