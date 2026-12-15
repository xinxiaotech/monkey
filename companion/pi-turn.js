// pi provider — runs the agent loop on the pi coding agent SDK
// (@earendil-works/pi-coding-agent), the engine behind the `pi` CLI.
//
// Why this provider exists: pi comes with its own provider/auth layer. Any
// provider you have configured in pi (`pi` then `/login <provider>`, or the
// corresponding API-key env var — Anthropic, OpenAI, Google, OpenRouter, Groq,
// …) is usable here, and models from different providers appear in the Monkey
// model selector as `provider/model` entries.
//
// Auth is whatever pi already knows about: ~/.pi/agent/auth.json (written by
// `/login` inside the pi CLI) plus provider env vars. Nothing is stored here.
//
// Sessions are in-memory AgentSessions keyed by the session id the extension
// already persists per origin. Restarting the companion loses chat context
// (saved patches are untouched — they live in the extension).

import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PI_SYSTEM_PROMPT, SYSTEM_PROMPT_SHARED } from "./prompt.js";
import { BROWSER_TOOL_SPECS } from "./browser-tools.js";

const DEFAULT_MODEL_TOKEN = process.env.MONKEY_PI_MODEL || ""; // "provider/model" — empty = first available
const COMPANION_DIR = new URL(".", import.meta.url).pathname;

// ---- shared model runtime ----

let modelRuntimePromise = null;
function getModelRuntime() {
  if (!modelRuntimePromise) modelRuntimePromise = ModelRuntime.create();
  return modelRuntimePromise;
}

function splitToken(token) {
  const idx = String(token || "").indexOf("/");
  if (idx <= 0) return null;
  return { provider: token.slice(0, idx), id: token.slice(idx + 1) };
}

/** Resolve a "provider/model" token to a pi Model. `"auto"` (or empty)
 *  returns undefined so createAgentSession falls back to the model pi itself
 *  is configured to use (settings default, else first available). Throws when
 *  an explicit token cannot be resolved. */
export async function resolvePiModel(tokenOverride) {
  const token = tokenOverride && tokenOverride !== "auto" ? tokenOverride : DEFAULT_MODEL_TOKEN;
  if (!token || token === "auto") return undefined;
  const runtime = await getModelRuntime();
  const ref = splitToken(token);
  if (!ref) throw new Error(`Not a pi model token (expected "provider/model"): ${token}`);
  const model = runtime.getModel(ref.provider, ref.id);
  if (!model) throw new Error(`Unknown pi model: ${token}`);
  return model;
}

/** List chat models the user's pi credentials unlock, as UI options. */
export async function listPiModels() {
  const runtime = await getModelRuntime();
  const available = await runtime.getAvailable();
  const chat = available.filter((m) => !m.type || m.type === "chat");
  chat.sort((a, b) =>
    `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`)
  );
  const CAP = 300;
  const models = [{ value: "auto", label: "auto (pi default)" }].concat(
    chat.slice(0, CAP).map((m) => ({
      value: `${m.provider}/${m.id}`,
      label: `${m.provider}/${m.id}`,
    }))
  );
  return { models, truncated: chat.length > CAP };
}

// ---- tool definitions (TypeBox, from the shared spec) ----

function typeboxParam(spec) {
  let t;
  if (spec.kind === "string") t = Type.String();
  else if (spec.kind === "integer") t = Type.Integer();
  else if (spec.kind === "number") t = Type.Number();
  else if (spec.kind === "boolean") t = Type.Boolean();
  else if (spec.kind === "enum") t = Type.Union(spec.values.map((v) => Type.Literal(v)));
  else throw new Error(`unknown param kind ${spec.kind}`);
  return spec.optional ? Type.Optional(t) : t;
}

/**
 * @param {(name: string, input: any) => Promise<any>} invokeBrowserTool
 *   calls back into the extension over SSE and resolves with its result
 */
export function piBrowserTools(invokeBrowserTool, log) {
  return BROWSER_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    label: spec.name,
    description: spec.description,
    promptSnippet: spec.description.split(". ")[0] + ".",
    parameters: Type.Object(
      Object.fromEntries(
        Object.entries(spec.params).map(([key, p]) => [key, typeboxParam(p)])
      )
    ),
    async execute(toolCallId, params) {
      const result = await invokeBrowserTool(spec.name, params);
      if (result && result.__image) {
        return {
          content: [
            { type: "image", data: result.__image.base64, mimeType: result.__image.mediaType },
            { type: "text", text: result.note || "screenshot" },
          ],
          details: {},
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result).slice(0, 30000) }],
        details: {},
      };
    },
  }));
}

// ---- sessions ----

/** @type {Map<string, {session: import("@earendil-works/pi-coding-agent").AgentSession, unsubscribe: () => void, origin: string}>} */
const sessions = new Map();
/** @type {Map<string, string>} origin → sessionId, so reset/replace can dispose the old one */
const sessionByOrigin = new Map();
/** Which pi session is currently streaming (for steering). @type {{sessionId:string, origin:string}|null} */
let activeTurn = null;

function newSessionId() {
  return `pi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function createPiSession({ resumeSessionId, modelToken, activeContext, invokeBrowserTool, log, sseSend }) {
  const sessionId = resumeSessionId || newSessionId();
  const model = await resolvePiModel(modelToken);
  log("info", "pi", "creating session", {
    sessionId,
    model: model ? `${model.provider}/${model.id}` : "auto (pi default)",
  });

  const ctxLine = activeContext.origin
    ? `\n\nActive origin: ${activeContext.origin}\nActive URL: ${activeContext.url || activeContext.origin}`
    : "";

  const loader = new DefaultResourceLoader({
    cwd: COMPANION_DIR,
    agentDir: getAgentDir(),
    systemPromptOverride: () => PI_SYSTEM_PROMPT + ctxLine,
    // Keep pi from appending APPEND_SYSTEM.md / project instructions — the
    // Monkey prompt is the whole prompt.
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: COMPANION_DIR,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    modelRuntime: await getModelRuntime(),
    model, // undefined = pi's configured default ("auto")
    customTools: piBrowserTools(invokeBrowserTool, log),
    // Allowlist = exactly the browser tools; no built-in read/bash/edit/write.
    tools: BROWSER_TOOL_SPECS.map((s) => s.name),
  });
  return { sessionId, session };
}

/**
 * @param {object} opts
 * @param {string} opts.userText
 * @param {string|null} opts.resumeSessionId
 * @param {string|null} opts.modelOverride      "provider/model" token from the UI
 * @param {{origin?:string, url?:string}} opts.activeContext
 * @param {(name: string, input: any) => Promise<any>} opts.invokeBrowserTool
 * @param {(level:string, source:string, msg:string, data?:unknown)=>void} opts.log
 * @param {(event:string, data:unknown)=>void} opts.sseSend
 */
export async function runPiTurn({
  userText,
  resumeSessionId,
  modelOverride,
  activeContext,
  invokeBrowserTool,
  log,
  sseSend,
}) {
  const origin = activeContext.origin || "(no-origin)";
  let entry = resumeSessionId ? sessions.get(resumeSessionId) : null;
  if (resumeSessionId && !entry) {
    log("warn", "pi", "unknown/stale session id — starting fresh", { resumeSessionId });
  }

  if (!entry) {
    // Replace any session we previously opened for this origin.
    const oldId = sessionByOrigin.get(origin);
    if (oldId && sessions.has(oldId)) {
      const old = sessions.get(oldId);
      try { old.unsubscribe(); } catch {}
      try { old.session.dispose(); } catch {}
      sessions.delete(oldId);
    }
    const created = await createPiSession({
      resumeSessionId: null,
      modelToken: modelOverride,
      activeContext,
      invokeBrowserTool,
      log,
      sseSend,
    });
    entry = {
      sessionId: created.sessionId,
      session: created.session,
      unsubscribe: () => {},
      origin,
    };
    sessions.set(created.sessionId, entry);
    sessionByOrigin.set(origin, created.sessionId);
    sseSend("session", { sessionId: created.sessionId, origin: activeContext.origin });
  }

  const { session } = entry;

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update") {
      const aev = event.assistantMessageEvent;
      if (aev.type === "text_delta") {
        sseSend("assistant-text", { text: aev.delta });
      } else if (aev.type === "toolcall_end") {
        log("info", "pi", `model wants tool ${aev.toolCall.name}`, aev.toolCall.arguments);
      }
    } else if (event.type === "message_end") {
      const msg = event.message;
      if (msg && msg.role === "assistant" && msg.stopReason === "error") {
        // Terminal request failure (auth, plan, quota, network) — surface it,
        // otherwise the turn ends silently with no text.
        const detail = msg.errorMessage || "The pi model request failed. Run `pi -p hi` in a terminal for details.";
        sseSend("error", { message: `pi model error (${msg.provider}/${msg.model}): ${detail}` });
      }
    } else if (event.type === "agent_settled") {
      log("info", "pi", "agent settled", { aborted: !!event.aborted });
    } else if (event.type === "auto_retry_start") {
      sseSend("assistant-text", {
        text: `_(retrying after error, attempt ${event.attempt}/${event.maxAttempts})_`,
      });
    }
  });

  try {
    activeTurn = { sessionId: entry.sessionId, origin };
    await session.prompt(userText, { expandPromptTemplates: false });
    const last = session.getLastAssistantText?.();
    sseSend("turn-end", { result: last || "" });
  } catch (e) {
    // Failed turns leave the session in a usable state; report and let the
    // extension retry on the same session.
    log("error", "pi", "turn failed", { msg: e && e.message, stack: e && e.stack });
    sseSend("error", { message: String((e && e.message) || e) });
    sseSend("turn-end", {});
  } finally {
    if (activeTurn && activeTurn.sessionId === entry.sessionId) activeTurn = null;
    try { unsubscribe(); } catch {}
  }
}

/**
 * Feed a new user message into the currently running pi turn instead of
 * rejecting it. pi's steering delivers it after the current assistant turn and
 * its tool calls, before the next LLM call — so "always steer for pi".
 *
 * @param {object} opts
 * @param {string} opts.userText
 * @param {{origin?:string, url?:string}} opts.activeContext
 * @param {(level:string, source:string, msg:string, data?:unknown)=>void} opts.log
 * @param {(event:string, data:unknown)=>void} opts.sseSend
 * @returns {Promise<{steered:boolean, reason?:string}>}
 */
export async function steerPiTurn({ userText, activeContext, log, sseSend }) {
  const origin = activeContext.origin || "(no-origin)";
  if (!activeTurn) return { steered: false, reason: "no pi turn is running" };
  if (activeTurn.origin !== origin) {
    return { steered: false, reason: "a turn for another site is running" };
  }
  const entry = sessions.get(activeTurn.sessionId);
  if (!entry) return { steered: false, reason: "active pi session not found" };
  try {
    await entry.session.steer(userText);
  } catch (e) {
    return { steered: false, reason: String((e && e.message) || e) };
  }
  log("info", "pi", "steered running turn", { origin, text: userText.slice(0, 120) });
  sseSend("steered", { text: userText });
  return { steered: true };
}

/** Drop every in-memory pi session (used by POST /reset). */
export function resetPiSessions(log) {
  for (const [id, entry] of sessions) {
    try { entry.unsubscribe(); } catch {}
    try { entry.session.dispose(); } catch {}
  }
  sessions.clear();
  sessionByOrigin.clear();
  log("info", "pi", "all pi sessions disposed");
}
