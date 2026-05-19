const KEY = "monkey.v1";
const $ = (id) => document.getElementById(id);
const apiInput = $("apiKey");
const modelSelect = $("model");
const companionUrl = $("companionUrl");
const status = $("status");
const apiBlock = $("apiKeyBlock");
const companionBlock = $("companionBlock");

function setMode(mode) {
  for (const r of document.getElementsByName("authMode")) r.checked = r.value === mode;
  apiBlock.classList.toggle("hidden", mode !== "apiKey");
  companionBlock.classList.toggle("hidden", mode !== "companion");
}

function selectedMode() {
  for (const r of document.getElementsByName("authMode")) if (r.checked) return r.value;
  return "apiKey";
}

async function load() {
  const s = await chrome.storage.local.get(KEY);
  const state = s[KEY] || {};
  apiInput.value = state.apiKey || "";
  if (state.model) modelSelect.value = state.model;
  companionUrl.value = state.companionUrl || "http://127.0.0.1:7878";
  setMode(state.authMode || "apiKey");
}

for (const r of document.getElementsByName("authMode")) {
  r.addEventListener("change", () => setMode(r.value));
}

$("save").addEventListener("click", async () => {
  const s = await chrome.storage.local.get(KEY);
  const state = s[KEY] || { patches: {} };
  state.apiKey = apiInput.value.trim();
  state.model = modelSelect.value;
  state.authMode = selectedMode();
  state.companionUrl = companionUrl.value.trim() || "http://127.0.0.1:7878";
  await chrome.storage.local.set({ [KEY]: state });
  status.classList.remove("err");
  status.textContent = "Saved.";
  setTimeout(() => (status.textContent = ""), 1500);
});

$("testCompanion").addEventListener("click", async () => {
  status.classList.remove("err");
  status.textContent = "Pinging companion…";
  try {
    const r = await fetch(companionUrl.value.replace(/\/$/, "") + "/health");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    status.textContent = `OK — model=${j.model}, ${j.connected ? "connected" : "idle"}`;
  } catch (e) {
    status.classList.add("err");
    status.textContent = `Cannot reach companion: ${e.message}. Is it running?`;
  }
});

load();
