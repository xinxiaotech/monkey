import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { createInterface } from "node:readline";

const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
const log = new URL("./monkey.log", import.meta.url);

// Only consider threads that Monkey itself announced to the extension.
async function* records(file, prefix = "") {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (let line of lines) {
    if (prefix) {
      const match = line.match(/^\[[^\]]+\] DEBUG sse-> +session (\{.*\})$/);
      if (!match) continue;
      line = match[1];
    }
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    yield record;
  }
}

async function readThread(file, id, origin) {
  const messages = [];
  let updated, verified = false;
  const prefix = `Active origin: ${origin}\nActive URL: `;
  for await (const { type, payload, timestamp } of records(file)) {
    if (type === "session_meta") {
      const dir = basename(payload.cwd || "");
      verified = payload.id === id && (dir === "monkey-browser" || dir.startsWith("monkey-codex-"));
      if (!verified) return null;
    }
    if (!verified || type !== "response_item" || payload.type !== "message") continue;
    const role = payload.role;
    if (role !== "user" && role !== "assistant") continue;
    let text = payload.content.map(part => part.text || "").join("");
    if (role === "user") {
      if (text.startsWith("Active origin: ") && !text.startsWith(prefix)) return null;
      if (!text.startsWith(prefix)) continue;
      text = text.replace(/^Active origin: [^\n]*\nActive URL: [^\n]*\n\n/, "");
    } else if (!messages.length) continue;
    if (!text) continue;
    messages.push({ role, text });
    updated = timestamp;
  }
  return messages.length ? { id, updated, title: messages[0].text.slice(0, 90), messages } : null;
}

export async function codexHistory(origin, wantedId) {
  const ids = new Set();
  for await (const entry of records(log, "session")) {
    if (entry.origin === origin && /^[a-f0-9-]{36}$/.test(entry.sessionId)
        && (!wantedId || entry.sessionId === wantedId)) ids.add(entry.sessionId);
  }
  if (!ids.size) return [];
  const sessions = [];
  for (const file of await readdir(root, { recursive: true })) {
    const id = file.match(/-([a-f0-9-]{36})\.jsonl$/)?.[1];
    if (!ids.has(id)) continue;
    const thread = await readThread(join(root, file), id, origin);
    if (thread) sessions.push(thread);
  }
  return sessions.sort((a, b) => b.updated.localeCompare(a.updated));
}
