const KEY = "monkey.v1";
const $ = (id) => document.getElementById(id);
const apiInput = $("apiKey");
const modelSelect = $("model");
const companionUrl = $("companionUrl");
const mcpBridgeEnabled = $("mcpBridgeEnabled");
const mcpBridgeUrl = $("mcpBridgeUrl");
const bridgeStatus = $("bridgeStatus");
const cursorApiKeyInput = $("cursorApiKey");
const status = $("status");
const apiBlock = $("apiKeyBlock");
const companionBlock = $("companionBlock");
const cursorKeyBlock = $("cursorKeyBlock");

function setProviderFields() {
  cursorKeyBlock.classList.toggle("hidden", selectedProvider() !== "cursor");
}

function setMode(mode) {
  for (const r of document.getElementsByName("authMode")) r.checked = r.value === mode;
  apiBlock.classList.toggle("hidden", mode !== "apiKey");
  companionBlock.classList.toggle("hidden", mode !== "companion");
  if (mode === "companion") setProviderFields();
}

function selectedMode() {
  for (const r of document.getElementsByName("authMode")) if (r.checked) return r.value;
  return "apiKey";
}

function selectedProvider() {
  for (const r of document.getElementsByName("companionProvider")) if (r.checked) return r.value;
  return "claude_code";
}

function renderBridgeStatus(info) {
  if (!info) return;
  bridgeStatus.classList.toggle("err", !info.connected && info.enabled);
  if (!info.enabled) {
    bridgeStatus.textContent = "Disabled";
  } else if (info.connected) {
    bridgeStatus.textContent = `Connected (${info.url})`;
  } else {
    bridgeStatus.textContent = `Waiting for MCP server at ${info.url}${info.lastError ? ` (${info.lastError})` : ""}`;
  }
}

async function refreshBridgeStatus() {
  try {
    const info = await chrome.runtime.sendMessage({ type: "bridge/status" });
    renderBridgeStatus(info);
  } catch {}
}

async function load() {
  const s = await chrome.storage.local.get(KEY);
  const state = s[KEY] || {};
  apiInput.value = state.apiKey || "";
  if (state.model) modelSelect.value = state.model;
  const url = state.companionUrl || "http://127.0.0.1:7878";
  companionUrl.value = url;
  mcpBridgeUrl.value = url;
  mcpBridgeEnabled.checked = state.mcpBridgeEnabled !== false;
  cursorApiKeyInput.value = state.cursorApiKey || "";
  for (const r of document.getElementsByName("companionProvider")) {
    r.checked = r.value === (state.companionProvider || "claude_code");
  }
  setMode(state.authMode || "apiKey");
  setProviderFields();
  refreshBridgeStatus();
}

companionUrl.addEventListener("input", () => { mcpBridgeUrl.value = companionUrl.value; });
mcpBridgeUrl.addEventListener("input", () => { companionUrl.value = mcpBridgeUrl.value; });

for (const r of document.getElementsByName("authMode")) {
  r.addEventListener("change", () => setMode(r.value));
}
for (const r of document.getElementsByName("companionProvider")) {
  r.addEventListener("change", () => setProviderFields());
}

$("save").addEventListener("click", async () => {
  const s = await chrome.storage.local.get(KEY);
  const state = s[KEY] || { patches: {} };
  state.apiKey = apiInput.value.trim();
  state.model = modelSelect.value;
  state.authMode = selectedMode();
  state.companionProvider = selectedProvider();
  state.cursorApiKey = cursorApiKeyInput.value.trim();
  const url = mcpBridgeUrl.value.trim() || companionUrl.value.trim() || "http://127.0.0.1:7878";
  state.companionUrl = url;
  state.mcpBridgeEnabled = mcpBridgeEnabled.checked;
  await chrome.storage.local.set({ [KEY]: state });
  status.classList.remove("err");
  status.textContent = "Saved.";
  setTimeout(() => (status.textContent = ""), 1500);
  setTimeout(refreshBridgeStatus, 250);
});

$("reconnectBridge").addEventListener("click", async () => {
  bridgeStatus.classList.remove("err");
  bridgeStatus.textContent = "Connecting…";
  try {
    const info = await chrome.runtime.sendMessage({ type: "bridge/reconnect" });
    renderBridgeStatus(info);
  } catch (e) {
    bridgeStatus.classList.add("err");
    bridgeStatus.textContent = `Reconnect failed: ${e.message}`;
  }
});

$("testCompanion").addEventListener("click", async () => {
  status.classList.remove("err");
  status.textContent = "Pinging companion…";
  try {
    const r = await fetch(companionUrl.value.replace(/\/$/, "") + "/health");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    status.textContent = `OK — provider=${j.provider || "?"}, model=${j.model}, ${j.connected ? "connected" : "idle"}`;
  } catch (e) {
    status.classList.add("err");
    status.textContent = `Cannot reach companion: ${e.message}. Is it running?`;
  }
});

load();
