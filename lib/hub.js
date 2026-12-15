// Monkey Hub: the public site where patches are shared (github.com/xinxiaotech/monkey-hub).
// Only {origin, kind, description, code, css} ever leaves the extension; never the rest of monkey.v1.

export const HUB_URL = "https://monkey-patches.h0st.cloud";
export const HUB_ORIGIN = new URL(HUB_URL).origin;
export const MAX_PATCH_BYTES = 10 * 1024; // description + code + css, UTF-8
export const KINDS = ["style", "script", "scriptMain", "net", "overlay"];

const enc = new TextEncoder();
export const byteLength = (s) => enc.encode(s || "").length;

export function hubPayload(origin, p) {
  const out = { origin, kind: p.kind, description: (p.description || "").trim() || "Untitled patch" };
  if (p.code) out.code = p.code;
  if (p.css) out.css = p.css;
  return out;
}

export const payloadBytes = (x) => byteLength(x.description) + byteLength(x.code) + byteLength(x.css);

// Validates a patch fetched from the hub before showing or installing it. Returns an error string or null.
export function checkHubPatch(p) {
  if (!p || typeof p !== "object") return "The hub returned no patch.";
  let origin;
  try {
    const u = new URL(p.origin);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "Patch targets a non-web address.";
    origin = u.origin;
  } catch {
    return "Patch has an invalid site.";
  }
  if (origin !== p.origin) return "Patch has an invalid site.";
  if (origin === HUB_ORIGIN) return "Patches for the hub itself can't be installed.";
  if (!KINDS.includes(p.kind)) return "Unknown patch kind: " + p.kind;
  if (p.code != null && typeof p.code !== "string") return "Patch code is not text.";
  if (p.css != null && typeof p.css !== "string") return "Patch CSS is not text.";
  if (payloadBytes(p) > MAX_PATCH_BYTES) return "Patch is larger than 10 KB.";
  return null;
}

async function call(method, path, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const r = await fetch(HUB_URL + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Hub request failed (" + r.status + ")");
  return data;
}

export const fetchHubPatch = (id) => call("GET", "/api/patches/" + encodeURIComponent(id));
export const publishToHub = (payload) => call("POST", "/api/patches", payload);
export const updateOnHub = (id, token, payload) => call("PUT", "/api/patches/" + encodeURIComponent(id), payload, token);
export const markInstalled = (id) => call("POST", "/api/patches/" + encodeURIComponent(id) + "/install").catch(() => {});
