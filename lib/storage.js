// chrome.storage.local helpers, keyed by origin.
// Schema: { patches: { [origin]: Patch[] }, apiKey: string, model: string }
//
// Patch = { id, kind: 'script'|'style'|'net'|'overlay', description, code?, css?, enabled?, createdAt }

const KEY = "monkey.v1";

async function readAll() {
  const obj = await chrome.storage.local.get(KEY);
  return obj[KEY] || {
    patches: {},
    apiKey: "",
    model: "claude-sonnet-4-6",
    authMode: "apiKey", // "apiKey" | "companion"
    companionProvider: "claude_code", // "claude_code" | "codex" | "pi" | "cursor" (companion mode only)
    cursorApiKey: "",
    uiModelClaude: "sonnet",
    uiModelCursor: "auto",
    uiModelCodex: "auto",
    companionUrl: "http://127.0.0.1:7878",
    mcpBridgeEnabled: true,
  };
}

async function writeAll(state) {
  await chrome.storage.local.set({ [KEY]: state });
}

export async function getPatches(origin) {
  const s = await readAll();
  return s.patches[origin] || [];
}

export async function setPatches(origin, patches) {
  const s = await readAll();
  s.patches[origin] = patches;
  await writeAll(s);
}

export async function upsertPatch(origin, patch) {
  const list = await getPatches(origin);
  const id = patch.id || `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const next = { enabled: true, createdAt: Date.now(), ...patch, id };
  const idx = list.findIndex((p) => p.id === id);
  if (idx >= 0) list[idx] = { ...list[idx], ...next };
  else list.push(next);
  await setPatches(origin, list);
  return next;
}

export async function deletePatch(origin, id) {
  const list = await getPatches(origin);
  await setPatches(origin, list.filter((p) => p.id !== id));
}

export async function togglePatch(origin, id, enabled) {
  const list = await getPatches(origin);
  const p = list.find((x) => x.id === id);
  if (p) {
    p.enabled = enabled;
    await setPatches(origin, list);
  }
}

export async function getApiKey() {
  const s = await readAll();
  return s.apiKey || "";
}

export async function setApiKey(apiKey) {
  const s = await readAll();
  s.apiKey = apiKey;
  await writeAll(s);
}

export async function getModel() {
  const s = await readAll();
  return s.model || "claude-sonnet-4-6";
}

export async function setModel(model) {
  const s = await readAll();
  s.model = model;
  await writeAll(s);
}

export async function getAuthMode() {
  const s = await readAll();
  return s.authMode || "apiKey";
}

export async function getCompanionUrl() {
  const s = await readAll();
  return s.companionUrl || "http://127.0.0.1:7878";
}

export async function getCompanionProvider() {
  const s = await readAll();
  return s.companionProvider || "claude_code";
}

export async function getCursorApiKey() {
  const s = await readAll();
  return s.cursorApiKey || "";
}

export async function getMcpBridgeEnabled() {
  const s = await readAll();
  return s.mcpBridgeEnabled !== false;
}
