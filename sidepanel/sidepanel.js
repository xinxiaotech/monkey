import { modelSelectorContext, pickStoredModel } from "../lib/models.js";
import { hubPayload, payloadBytes, MAX_PATCH_BYTES, HUB_URL, HUB_ORIGIN, publishToHub, updateOnHub } from "../lib/hub.js";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
const inputEl = $("input");
const working = $("working");
const sendBtn = $("send");
const resetBtn = $("reset");
const settingsBtn = $("settings");
const originEl = $("origin");
const patchesEl = $("patches");
const modelEl = $("model");

function renderModelOptions(models, selected) {
  modelEl.innerHTML = "";
  if (!models.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Loading models…";
    modelEl.appendChild(opt);
    modelEl.disabled = true;
    return;
  }
  modelEl.disabled = false;
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.value;
    opt.textContent = m.label;
    modelEl.appendChild(opt);
  }
  modelEl.value = pickStoredModel(selected, models);
}

async function syncModelSelector() {
  const s = await chrome.storage.local.get("monkey.v1");
  const state = s["monkey.v1"] || {};
  let cursorModels = null;
  let piModels = null;
  let codexModels = null;
  const authMode = state.authMode || "apiKey";
  const provider = state.companionProvider || "claude_code";
  const base = (state.companionUrl || "http://127.0.0.1:7878").replace(/\/$/, "");
  const nextBase = authMode === "companion" && provider === "codex" ? base : "";
  if (nextBase !== historyBase) {
    historyBase = nextBase;
    transcriptsByOrigin.clear();
    assistantBubbleByOrigin.clear();
    logEl.replaceChildren();
    refreshHistory();
  }
  if (authMode === "companion" && provider === "cursor") {
    try {
      const r = await fetch(`${base}/models`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cursorApiKey: state.cursorApiKey || "" }),
      });
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j.models) && j.models.length) cursorModels = j.models;
      }
    } catch {}
  }
  if (authMode === "companion" && (provider === "pi" || provider === "codex")) {
    try {
      const r = await fetch(`${base}/models`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider }),
      });
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j.models) && j.models.length) {
          if (provider === "codex") codexModels = j.models;
          else piModels = j.models;
        }
      }
    } catch {}
  }
  const ctx = modelSelectorContext(state, cursorModels, piModels, codexModels);
  renderModelOptions(ctx.models, ctx.selected);
  modelEl.title =
    ctx.kind === "cursor" ? "Cursor model" :
    ctx.kind === "codex" ? "Codex model" :
    ctx.kind === "pi" ? "pi model (provider/model)" :
    "Claude model";

  const fixed = modelEl.value;
  if (fixed && fixed !== state[ctx.storageKey] && (ctx.kind !== "codex" || codexModels)) {
    state[ctx.storageKey] = fixed;
    state.uiModel = fixed;
    await chrome.storage.local.set({ "monkey.v1": state });
  }
}

syncModelSelector();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["monkey.v1"]) syncModelSelector();
});

modelEl.addEventListener("change", async () => {
  const s = await chrome.storage.local.get("monkey.v1");
  const state = s["monkey.v1"] || { patches: {} };
  const ctx = modelSelectorContext(state);
  state[ctx.storageKey] = modelEl.value;
  state.uiModel = modelEl.value;
  await chrome.storage.local.set({ "monkey.v1": state });
});

function selectedModel() {
  return modelEl.value;
}

// MV3 service workers die on idle. Keep the port active with periodic pings,
// and auto-reconnect if the SW dies anyway so the next user action still works.
let port = null;
function connectPort() {
  port = chrome.runtime.connect({ name: "monkey-chat" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    if (busyOrigin) {
      addMsgFor(busyOrigin, "error", "Background connection lost. Please retry.");
      busyOrigin = null;
      setBusy(false);
    }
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

const historyBar = $("history-bar");
const historyPicker = $("history");
const sessionIds = new Map();
let sessions = [];
let historyBase = "";
let historyRequest = 0;
let loadingHistory = false;

function rememberSession(origin, id) {
  sessionIds.set(origin, id);
  chrome.storage.local.set({ ["monkey.codex." + origin]: id });
}

function showSession(id) {
  const thread = sessions.find(t => t.id === id);
  historyPicker.value = thread?.id || "";
  transcriptsByOrigin.delete(currentOrigin);
  assistantBubbleByOrigin.delete(currentOrigin);
  logEl.replaceChildren();
  for (const { role, text } of thread?.messages || []) addMsgFor(currentOrigin, role, text);
}

historyPicker.addEventListener("change", () => {
  rememberSession(currentOrigin, historyPicker.value);
  showSession(historyPicker.value);
});

async function refreshHistory(restore = true) {
  const origin = currentOrigin;
  const request = ++historyRequest;
  historyBar.hidden = !historyBase || !origin;
  loadingHistory = !historyBar.hidden && restore;
  setBusy(!!busyOrigin && busyOrigin === origin);
  if (historyBar.hidden) return;
  historyPicker.replaceChildren(new Option("Loading conversations…", ""));
  historyPicker.disabled = true;
  try {
    const key = "monkey.codex." + origin;
    const [stored, response] = await Promise.all([
      chrome.storage.local.get(key),
      fetch(historyBase + "/codex/history", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin }), signal: AbortSignal.timeout(8000),
      }),
    ]);
    if (!response.ok) throw new Error("History unavailable");
    const data = await response.json();
    if (request !== historyRequest) return;
    sessions = data.sessions;
    historyPicker.replaceChildren(new Option("New conversation", ""));
    for (const thread of sessions) {
      const date = new Date(thread.updated).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      historyPicker.add(new Option(`${date} · ${thread.title}`, thread.id));
    }
    const selected = sessionIds.get(origin) ?? stored[key] ?? sessions[0]?.id ?? "";
    const id = sessions.some(t => t.id === selected) ? selected : "";
    historyPicker.value = id;
    if (restore && busyOrigin !== origin) {
      sessionIds.set(origin, id);
      showSession(id);
    }
  } catch {
    if (request === historyRequest) historyPicker.replaceChildren(new Option("History unavailable", ""));
  } finally {
    if (request === historyRequest) {
      loadingHistory = false;
      setBusy(!!busyOrigin && busyOrigin === origin);
    }
  }
}

settingsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

resetBtn.addEventListener("click", () => {
  if (currentOrigin) {
    if (historyBase) {
      rememberSession(currentOrigin, "");
      historyPicker.value = "";
    }
    transcriptsByOrigin.delete(currentOrigin);
    assistantBubbleByOrigin.delete(currentOrigin);
  }
  logEl.innerHTML = "";
  try { ensurePort().postMessage({ type: "reset" }); } catch (e) { port = null; connectPort(); ensurePort().postMessage({ type: "reset" }); }
});

sendBtn.addEventListener("click", send);
inputEl.addEventListener("input", resizeInput);
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    send();
  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    send();
  }
});

function resizeInput() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 140)}px`;
}

function send() {
  const text = inputEl.value.trim();
  if (!text || !currentOrigin || loadingHistory || (historyBase && busyOrigin)) return;
  inputEl.value = "";
  resizeInput();
  addMsgFor(currentOrigin, "user", text);
  assistantBubbleByOrigin.delete(currentOrigin);
  busyOrigin = currentOrigin;
  setBusy(true);
  const payload = { type: "user", text, model: selectedModel(), codexSessionId: sessionIds.get(currentOrigin) || null };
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
  working.hidden = !busy;
  if (!busy || !working.textContent) working.textContent = busy ? "Working…" : "";
  historyPicker.disabled = resetBtn.disabled = !!busyOrigin || loadingHistory;
  sendBtn.disabled = busy || loadingHistory || (!!historyBase && !!busyOrigin);
  sendBtn.classList.toggle("is-busy", busy);
  sendBtn.setAttribute("aria-label", busy ? "Sending…" : "Send");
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

  if (origin === busyOrigin && origin === currentOrigin) {
    if (ev.type === "tool_use") working.textContent = `Running ${ev.name}…`;
    if (ev.type === "tool_result") working.textContent = "Working…";
  }
  if (ev.type === "codex_session") {
    rememberSession(origin, ev.sessionId);
  } else if (ev.type === "assistant_text") {
    const chunk = ev.text ?? "";
    if (!chunk) return;
    let bubble = assistantBubbleByOrigin.get(origin);
    if (!bubble) {
      bubble = addMsgFor(origin, "assistant", chunk);
      assistantBubbleByOrigin.set(origin, bubble);
    } else {
      const cur = bubble.textContent;
      // SDK may send cumulative snapshots or incremental deltas — never join with newlines.
      if (chunk.startsWith(cur)) bubble.textContent = chunk;
      else if (!cur.endsWith(chunk)) bubble.textContent = cur + chunk;
      if (origin === currentOrigin) logEl.scrollTop = logEl.scrollHeight;
    }
  } else if (ev.type === "tool_use") {
    addMsgFor(origin, "tool", `→ ${ev.name}(${truncate(JSON.stringify(ev.input), 200)})`);
    assistantBubbleByOrigin.delete(origin);
  } else if (ev.type === "tool_result") {
    addMsgFor(origin, "tool", `← ${ev.name}: ${truncate(JSON.stringify(ev.result), 240)}`);
  } else if (ev.type === "steered") {
    addMsgFor(origin, "tool", `↩ queued into the running turn${ev.text ? ": " + truncate(ev.text, 80) : ""}`);
  } else if (ev.type === "done") {
    if (busyOrigin === origin) { busyOrigin = null; setBusy(false); }
    if (historyBase && origin === currentOrigin) refreshHistory(false);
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
    currentOrigin = newOrigin;
    refreshHistory();
  }
  originEl.textContent = currentOrigin || "(no active page)";
  // If a turn is in flight on the visible origin, keep the input locked.
  setBusy(!!busyOrigin && busyOrigin === currentOrigin);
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
const mPublish = $("m-publish");

// Publish (or update) one patch on Monkey Hub. Sends only origin/kind/description/code/css,
// after the user has seen exactly that. Keeps the returned edit token on the local patch.
async function publishPatch(p) {
  const origin = currentOrigin;
  if (!origin || origin === HUB_ORIGIN) return;
  const payload = hubPayload(origin, p);
  const size = payloadBytes(payload);
  if (size > MAX_PATCH_BYTES) {
    alert(`This patch is ${size} bytes. Monkey Hub only accepts patches up to ${MAX_PATCH_BYTES} bytes (10 KB), counting description, code and CSS.`);
    return;
  }
  const verb = p.hub ? "Update" : "Publish";
  const body = payload.kind === "style" ? payload.css : payload.code;
  const ok = confirm(
    `${verb} this patch publicly on ${HUB_URL}? Anyone will be able to see and install it.\n\n` +
    `Site: ${origin}\nKind: ${payload.kind}\nDescription: ${payload.description}\nSize: ${size} bytes\n\n` +
    `Check the code has no passwords, tokens or personal data:\n\n${body.length > 1500 ? body.slice(0, 1500) + "\n…" : body}`
  );
  if (!ok) return;
  mPublish.disabled = true;
  try {
    const res = p.hub ? await updateOnHub(p.hub.id, p.hub.token, payload) : await publishToHub(payload);
    const hub = { id: res.id, url: res.url, token: res.token || p.hub.token };
    const s = await chrome.storage.local.get("monkey.v1");
    const state = s["monkey.v1"] || { patches: {} };
    const item = (state.patches[origin] || []).find((x) => x.id === p.id);
    if (item) { item.hub = hub; await chrome.storage.local.set({ "monkey.v1": state }); }
    p.hub = hub;
    mPublish.textContent = "Update on Hub";
    chrome.tabs.create({ url: res.url });
  } catch (e) {
    alert(`${verb} failed: ${e.message || e}`);
  } finally {
    mPublish.disabled = false;
  }
}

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
  mPublish.textContent = p.hub ? "Update on Hub" : "Publish";
  mPublish.onclick = () => publishPatch(p);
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
