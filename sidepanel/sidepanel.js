const $ = (id) => document.getElementById(id);
const logEl = $("log");
const inputEl = $("input");
const sendBtn = $("send");
const resetBtn = $("reset");
const settingsBtn = $("settings");
const originEl = $("origin");
const patchesEl = $("patches");
const modelEl = $("model");

// Persist the chosen model so it survives panel close/reopen.
(async () => {
  const s = await chrome.storage.local.get("monkey.v1");
  const stored = (s["monkey.v1"] && s["monkey.v1"].uiModel) || null;
  if (stored && [...modelEl.options].some((o) => o.value === stored)) modelEl.value = stored;
})();
modelEl.addEventListener("change", async () => {
  const s = await chrome.storage.local.get("monkey.v1");
  const state = s["monkey.v1"] || { patches: {} };
  state.uiModel = modelEl.value;
  await chrome.storage.local.set({ "monkey.v1": state });
});

function selectedModel() {
  // For companion mode, alias names ("opus"/"sonnet"/"haiku") are what the SDK
  // expects. The background passes this verbatim; the API-mode dropdown in
  // Options remains the source of truth for raw Claude API IDs.
  return modelEl.value;
}

// MV3 service workers die on idle. Keep the port active with periodic pings,
// and auto-reconnect if the SW dies anyway so the next user action still works.
let port = null;
function connectPort() {
  port = chrome.runtime.connect({ name: "monkey-chat" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    port = null; // will reconnect on next ensurePort()
  });
}
function ensurePort() {
  if (!port) connectPort();
  return port;
}
setInterval(() => {
  if (!port) return;
  try { port.postMessage({ type: "ping" }); }
  catch { port = null; }
}, 20000);
connectPort();

let currentOrigin = null;
// Each origin gets its own transcript. The visible log is whichever origin is active.
/** @type {Map<string, HTMLElement[]>} */
const transcriptsByOrigin = new Map();
/** @type {Map<string, HTMLElement>} */
const assistantBubbleByOrigin = new Map();
let busyOrigin = null; // which origin has an in-flight turn (locks the send button)

settingsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

resetBtn.addEventListener("click", () => {
  if (currentOrigin) {
    transcriptsByOrigin.delete(currentOrigin);
    assistantBubbleByOrigin.delete(currentOrigin);
  }
  logEl.innerHTML = "";
  try { ensurePort().postMessage({ type: "reset" }); } catch (e) { port = null; connectPort(); ensurePort().postMessage({ type: "reset" }); }
});

sendBtn.addEventListener("click", send);
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    send();
  }
});

function send() {
  const text = inputEl.value.trim();
  if (!text || !currentOrigin) return;
  inputEl.value = "";
  addMsgFor(currentOrigin, "user", text);
  assistantBubbleByOrigin.delete(currentOrigin);
  busyOrigin = currentOrigin;
  setBusy(true);
  const payload = { type: "user", text, model: selectedModel() };
  try {
    ensurePort().postMessage(payload);
  } catch (e) {
    port = null;
    try { ensurePort().postMessage(payload); }
    catch (e2) {
      addMsgFor(currentOrigin, "error", `lost connection to background: ${e2.message}`);
      busyOrigin = null;
      setBusy(false);
    }
  }
}

function setBusy(busy) {
  sendBtn.disabled = busy;
  sendBtn.textContent = busy ? "…" : "Send";
}

// Append a message to a specific origin's transcript. If that origin is
// currently visible, also append it to the visible log.
function addMsgFor(origin, kind, text) {
  const el = document.createElement("div");
  el.className = `msg ${kind}`;
  el.textContent = text;
  let arr = transcriptsByOrigin.get(origin);
  if (!arr) { arr = []; transcriptsByOrigin.set(origin, arr); }
  arr.push(el);
  if (origin === currentOrigin) {
    logEl.appendChild(el);
    logEl.scrollTop = logEl.scrollHeight;
  }
  return el;
}

function handlePortMessage(ev) {
  if (ev && ev.type === "pong") return;
  // Every event coming back from background should carry an origin (the origin
  // the turn started on). Fall back to currentOrigin if missing.
  const origin = ev.origin || currentOrigin;
  if (!origin) return;

  if (ev.type === "thinking") {
    // nothing visible
  } else if (ev.type === "assistant_text") {
    let bubble = assistantBubbleByOrigin.get(origin);
    if (!bubble) {
      bubble = addMsgFor(origin, "assistant", ev.text);
      assistantBubbleByOrigin.set(origin, bubble);
    } else {
      bubble.textContent += "\n" + ev.text;
      if (origin === currentOrigin) logEl.scrollTop = logEl.scrollHeight;
    }
  } else if (ev.type === "tool_use") {
    addMsgFor(origin, "tool", `→ ${ev.name}(${truncate(JSON.stringify(ev.input), 200)})`);
    assistantBubbleByOrigin.delete(origin);
  } else if (ev.type === "tool_result") {
    addMsgFor(origin, "tool", `← ${ev.name}: ${truncate(JSON.stringify(ev.result), 240)}`);
  } else if (ev.type === "done") {
    if (busyOrigin === origin) { busyOrigin = null; setBusy(false); }
    refreshPatches();
  } else if (ev.type === "error") {
    addMsgFor(origin, "error", ev.message);
    if (busyOrigin === origin) { busyOrigin = null; setBusy(false); }
  } else if (ev.type === "reset_ok") {
    // no-op
  }
}

function truncate(s, n) {
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// ---- header + patch list (auto-refresh when active tab changes) ----

async function refreshContext() {
  const res = await chrome.runtime.sendMessage({ type: "active-tab/origin" });
  const newOrigin = (res && res.origin) || null;
  if (newOrigin !== currentOrigin) {
    swapTranscript(newOrigin);
  }
  currentOrigin = newOrigin;
  originEl.textContent = currentOrigin || "(no active page)";
  // If a turn is in flight on the visible origin, keep the input locked.
  setBusy(busyOrigin === currentOrigin);
  await refreshPatches();
}

function swapTranscript(newOrigin) {
  // Detach current log children — they live on in transcriptsByOrigin.
  logEl.innerHTML = "";
  if (!newOrigin) return;
  const stored = transcriptsByOrigin.get(newOrigin) || [];
  for (const el of stored) logEl.appendChild(el);
  logEl.scrollTop = logEl.scrollHeight;
}

function svgIcon(pathsHtml, size = 12) {
  // Build an inline SVG matching cloudstyle conventions (stroke, currentColor).
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.innerHTML = pathsHtml;
  return svg;
}
const ICON_ON = `<polyline points="20 6 9 17 4 12" />`;
const ICON_OFF = `<circle cx="12" cy="12" r="9" />`;
const ICON_X = `<line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />`;

async function refreshPatches() {
  patchesEl.innerHTML = "";
  if (!currentOrigin) return;
  const res = await chrome.runtime.sendMessage({ type: "patches/get", origin: currentOrigin });
  const patches = (res && res.patches) || [];
  for (const p of patches) {
    const chip = document.createElement("span");
    chip.className = "chip" + (p.enabled === false ? " disabled" : "");
    chip.title = "Click to inspect — " + (p.description || p.id);
    chip.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      openModal(p);
    });

    const label = document.createElement("span");
    label.className = "chip-label";
    label.textContent = p.description || p.id;
    chip.appendChild(label);

    const toggle = document.createElement("button");
    toggle.className = "chip-btn";
    toggle.title = p.enabled === false ? "Enable" : "Disable";
    toggle.appendChild(svgIcon(p.enabled === false ? ICON_OFF : ICON_ON));
    toggle.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await togglePatchStorage(p.id);
      refreshPatches();
    });

    const del = document.createElement("button");
    del.className = "chip-btn danger";
    del.title = "Delete";
    del.appendChild(svgIcon(ICON_X));
    del.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await deletePatchStorage(p.id);
      refreshPatches();
    });

    chip.appendChild(toggle);
    chip.appendChild(del);
    patchesEl.appendChild(chip);
  }
}

async function togglePatchStorage(id) {
  const s = await chrome.storage.local.get("monkey.v1");
  const state = s["monkey.v1"] || { patches: {} };
  const list = state.patches[currentOrigin] || [];
  const item = list.find((x) => x.id === id);
  if (item) item.enabled = !(item.enabled !== false);
  state.patches[currentOrigin] = list;
  await chrome.storage.local.set({ "monkey.v1": state });
}

async function deletePatchStorage(id) {
  const s = await chrome.storage.local.get("monkey.v1");
  const state = s["monkey.v1"] || { patches: {} };
  state.patches[currentOrigin] = (state.patches[currentOrigin] || []).filter((x) => x.id !== id);
  await chrome.storage.local.set({ "monkey.v1": state });
}

// ---- Patch inspector modal ----

const modal = $("modal");
const mKind = $("m-kind");
const mDesc = $("m-desc");
const mBody = $("m-body");
const mId = $("m-id");
const mCopy = $("m-copy");
const mToggle = $("m-toggle");
const mDelete = $("m-delete");

function openModal(p) {
  mKind.textContent = p.kind;
  mDesc.textContent = p.description || "(no description)";
  mId.textContent = p.id;
  const body =
    p.kind === "style" ? (p.css || "") :
    p.kind === "net" ? `// (req, info) => Response | undefined\n${p.code || ""}` :
    (p.code || "");
  mBody.textContent = body;
  mToggle.textContent = p.enabled === false ? "Enable" : "Disable";
  mCopy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(body);
      mCopy.textContent = "Copied ✓";
      setTimeout(() => (mCopy.textContent = "Copy"), 1200);
    } catch {}
  };
  mToggle.onclick = async () => {
    await togglePatchStorage(p.id);
    closeModal();
    refreshPatches();
  };
  mDelete.onclick = async () => {
    await deletePatchStorage(p.id);
    closeModal();
    refreshPatches();
  };
  modal.classList.remove("hidden");
}

function closeModal() { modal.classList.add("hidden"); }

$("m-close").addEventListener("click", closeModal);
modal.addEventListener("click", (ev) => { if (ev.target === modal) closeModal(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !modal.classList.contains("hidden")) closeModal(); });

chrome.tabs.onActivated.addListener(refreshContext);
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url) refreshContext(); });
refreshContext();
