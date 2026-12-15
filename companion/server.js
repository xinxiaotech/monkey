// Monkey companion — runs a local agent (Claude Code, Codex, Cursor or pi) and proxies it to the Chrome extension.
//
// Protocol with the extension (HTTP on localhost):
//   GET  /events                  SSE stream from companion to extension
//   POST /chat   { text, origin, url, reset? }   start an agent turn
//   POST /tool-result { id, result }             extension delivers a tool's output
//   POST /reset                                  drop the session
//   GET  /health                                 returns { ok, model, hasSession }
//
// Events the companion emits on /events:
//   ready          { model }
//   assistant-text { text }
//   tool-request   { id, name, input }
//   session        { sessionId }
//   turn-end       { result?: string }
//   error          { message }

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { codexHistory } from "./codex-history.js";
import { runCodexTurn, listCodexModels, CODEX_MODEL } from "./codex-turn.js";
import { runCursorTurn } from "./cursor-turn.js";
import { listCursorUiModels } from "./cursor-models.js";
import { runPiTurn, steerPiTurn, listPiModels, resetPiSessions } from "./pi-turn.js";
import { BROWSER_TOOL_SPECS } from "./browser-tools.js";
import { createMonkeyMcpServer, zodParamFromSpec } from "./mcp-factory.js";

const PORT = Number(process.env.MONKEY_PORT || 7878);
const MODEL = process.env.MONKEY_MODEL || "sonnet";
const DEFAULT_PROVIDER = process.env.MONKEY_PROVIDER || "claude_code";
const DEFAULT_MODEL = DEFAULT_PROVIDER === "codex" ? CODEX_MODEL : MODEL;

// ---- logging ----
const LOG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "monkey.log");
// Append, but mark the boundary so it's easy to spot the latest session.
fs.appendFileSync(
  LOG_PATH,
  `\n===== companion start ${new Date().toISOString()} pid=${process.pid} =====\n`
);

function log(level, source, msg, data) {
  const line =
    `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ` +
    `${source.padEnd(10)} ${msg}` +
    (data !== undefined ? " " + safeStringify(data) : "") + "\n";
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_PATH, line); } catch {}
}
function safeStringify(v) {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 2000 ? s.slice(0, 2000) + `…(+${s.length - 2000})` : s;
  } catch (e) { return `<unstringifiable: ${e.message}>`; }
}
process.on("uncaughtException", (e) => log("error", "process", "uncaughtException", { msg: e.message, stack: e.stack }));
process.on("unhandledRejection", (e) => log("error", "process", "unhandledRejection", { msg: String(e), stack: e && e.stack }));

if (process.env.ANTHROPIC_API_KEY) {
  log("warn", "boot", "ANTHROPIC_API_KEY is set — usage will bill to API key, not subscription. Unset it and re-run `claude /login`.");
}
if (DEFAULT_PROVIDER === "cursor" && !process.env.CURSOR_API_KEY) {
  log("warn", "boot", "MONKEY_PROVIDER=cursor but no CURSOR_API_KEY env — set the key in Monkey Options or export CURSOR_API_KEY.");
}

// ---- single-client state ----
// Session ids are owned by the extension (one per origin) — the companion is
// stateless. Each /chat request specifies sessionId (or omits it for a fresh
// session) and reset=true forces a brand new one.
/** @type {http.ServerResponse | null} */
let sseClient = null;
/** @type {Map<number, (val:any)=>void>} */
const pendingTools = new Map();
let toolSeq = 0;
let currentTurnActive = false;
/** @type {{origin?:string, url?:string, sessionId?:string|null}} */
let activeContext = {};

function sseSend(event, data) {
  if (!sseClient) {
    log("warn", "sse", `drop ${event} (no client)`, data);
    return;
  }
  log("debug", "sse->", event, data);
  try {
    sseClient.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (e) {
    log("error", "sse", "write failed", { msg: e.message });
  }
}

// ---- agent tools (proxied to the extension) ----

const TOOL_TIMEOUT_MS = Number(process.env.MONKEY_TOOL_TIMEOUT_MS || 60000);

async function invokeBrowserTool(name, input) {
  log("info", "tool", `called ${name}`, input);
  if (!sseClient) {
    log("error", "tool", `${name}: no extension connected`);
    return {
      error:
        "No Chrome extension connected to Monkey bridge. Make sure the Monkey extension is loaded in Chrome and 'Auto-connect to local MCP bridge' is enabled in Options.",
    };
  }
  const id = ++toolSeq;
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingTools.delete(id)) {
        log("error", "tool", `${name}: timed out after ${TOOL_TIMEOUT_MS}ms`);
        resolve({ error: `Tool "${name}" timed out after ${TOOL_TIMEOUT_MS}ms` });
      }
    }, TOOL_TIMEOUT_MS);
    pendingTools.set(id, (val) => {
      clearTimeout(timer);
      resolve(val);
    });
    sseSend("tool-request", { id, name, input });
  });
  if (result && result.__image) {
    log("info", "tool", `result ${name} (image bytes=${result.__image.base64.length})`);
  } else {
    log("info", "tool", `result ${name}`, result);
  }
  return result;
}

function browserTool(name, description, schema) {
  return tool(name, description, schema, async (input) => {
    const result = await invokeBrowserTool(name, input);
    if (result && result.__image) {
      return {
        content: [
          { type: "image", data: result.__image.base64, mimeType: result.__image.mediaType },
          { type: "text", text: result.note || "screenshot" },
        ],
      };
    }
    return { content: [{ type: "text", text: JSON.stringify(result).slice(0, 30000) }] };
  });
}

const tools = BROWSER_TOOL_SPECS.map((spec) =>
  browserTool(
    spec.name,
    spec.description,
    Object.fromEntries(
      Object.entries(spec.params).map(([key, p]) => [key, zodParamFromSpec(p)])
    )
  )
);

const monkeyMcp = createSdkMcpServer({
  name: "monkey-browser",
  version: "0.1.0",
  tools,
});

const ALLOWED_MCP_TOOLS = tools.map((t) => `mcp__monkey-browser__${t.name}`);
// Block all built-in Claude Code tools — we only want browser tools.
const BUILTIN_TOOLS_TO_BLOCK = [
  "Read", "Write", "Edit", "Bash", "Glob", "Grep",
  "WebFetch", "WebSearch", "Monitor", "Agent",
  "NotebookEdit", "AskUserQuestion",
];

function sdkShape(msg) {
  const out = { type: msg.type };
  if (msg.subtype) out.subtype = msg.subtype;
  if (msg.message) {
    out.role = msg.message.role;
    if (Array.isArray(msg.message.content)) {
      out.blocks = msg.message.content.map((b) => b.type + (b.name ? `:${b.name}` : ""));
    }
    if (msg.message.stop_reason) out.stop_reason = msg.message.stop_reason;
  }
  if (msg.session_id) out.session_id = msg.session_id;
  if (typeof msg.is_error !== "undefined") out.is_error = msg.is_error;
  if (typeof msg.num_turns !== "undefined") out.num_turns = msg.num_turns;
  return out;
}

async function runChatTurn(userText, resumeSessionId, modelOverride, provider, cursorApiKey) {
  const effectiveProvider = provider || DEFAULT_PROVIDER;
  log("info", "turn", "start", {
    text: userText.slice(0, 200),
    origin: activeContext.origin,
    resume: resumeSessionId || null,
    model: modelOverride || (effectiveProvider === "codex" ? CODEX_MODEL : MODEL),
    provider: effectiveProvider,
  });
  if (currentTurnActive) {
    sseSend("error", { message: "another turn is already running" });
    return;
  }
  currentTurnActive = true;
  try {
    if (effectiveProvider === "codex") {
      if (resumeSessionId && !(await codexHistory(activeContext.origin, resumeSessionId)).length) {
        throw new Error("Codex conversation unavailable for this site. Choose another conversation or start a new one.");
      }
      await runCodexTurn({ userText, resumeSessionId, modelOverride, activeContext, port: PORT, sseSend });
    } else if (effectiveProvider === "cursor") {
      await runCursorTurn({
        userText,
        resumeAgentId: resumeSessionId,
        modelOverride,
        activeContext,
        port: PORT,
        log,
        sseSend,
        apiKey: cursorApiKey || null,
      });
    } else if (effectiveProvider === "pi") {
      await runPiTurn({
        userText,
        resumeSessionId,
        modelOverride,
        activeContext,
        invokeBrowserTool,
        log,
        sseSend,
      });
    } else {
      await runClaudeCodeTurn(userText, resumeSessionId, modelOverride);
    }
  } catch (e) {
    log("error", "turn", "failed", { msg: e && e.message, stack: e && e.stack });
    sseSend("error", { message: String((e && e.message) || e) });
  } finally {
    currentTurnActive = false;
    log("info", "turn", "end");
  }
}

async function runClaudeCodeTurn(userText, resumeSessionId, modelOverride) {
  const CLAUDE_ALIASES = new Set(["opus", "sonnet", "haiku"]);
  let effectiveModel = modelOverride || MODEL;
  if (!CLAUDE_ALIASES.has(effectiveModel)) {
    log("warn", "turn", "ignoring non-Claude model for claude_code provider", { model: effectiveModel });
    effectiveModel = MODEL;
  }
  const ctxLine = activeContext.origin
    ? `\n\nActive origin: ${activeContext.origin}\nActive URL: ${activeContext.url || activeContext.origin}`
    : "";

  const iterator = query({
    prompt: userText,
    options: {
      model: effectiveModel,
      mcpServers: { "monkey-browser": monkeyMcp },
      allowedTools: ALLOWED_MCP_TOOLS,
      disallowedTools: BUILTIN_TOOLS_TO_BLOCK,
      permissionMode: "bypassPermissions",
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT + ctxLine },
      resume: resumeSessionId || undefined,
    },
  });

  for await (const msg of iterator) {
    log("debug", "sdk<-", `type=${msg.type}${msg.subtype ? "/" + msg.subtype : ""}`, sdkShape(msg));

    if (msg.type === "system" && msg.subtype === "init") {
      sseSend("session", { sessionId: msg.session_id, origin: activeContext.origin });
    } else if (msg.type === "assistant" && msg.message && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (block.type === "text" && block.text) {
          sseSend("assistant-text", { text: block.text });
        } else if (block.type === "tool_use") {
          log("info", "sdk", `model wants tool ${block.name}`, block.input);
        }
      }
      if (msg.message.stop_reason) {
        log("info", "sdk", `assistant stop_reason=${msg.message.stop_reason}`);
      }
    } else if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (block.type === "tool_result") {
          log("debug", "sdk", `tool_result id=${block.tool_use_id} isErr=${!!block.is_error}`);
        }
      }
    } else if (msg.type === "result") {
      log("info", "sdk", `result subtype=${msg.subtype} isErr=${!!msg.is_error} numTurns=${msg.num_turns}`);
      sseSend("turn-end", { result: msg.result, isError: !!msg.is_error });
    }
  }
  log("info", "turn", "iterator finished");
  sseSend("turn-end", {});
}

// ---- HTTP server ----

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Last-Event-ID");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
}

async function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  // Ordinary web pages must not be able to start local agent turns.
  if (req.headers.origin && !req.headers.origin.startsWith("chrome-extension://")) {
    res.writeHead(403);
    return res.end("extension requests only");
  }
  setCors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== "/events") {
    log("debug", "http", `${req.method} ${url.pathname}`);
  }

  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      ok: true,
      model: DEFAULT_MODEL,
      provider: DEFAULT_PROVIDER,
      connected: !!sseClient,
    }));
  }

  if (url.pathname === "/codex/history" && req.method === "POST") {
    try {
      const { origin } = await readJson(req);
      if (!/^https?:$/.test(new URL(origin).protocol) || new URL(origin).origin !== origin) {
        res.writeHead(400);
        return res.end("Invalid site");
      }
      const sessions = await codexHistory(origin);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ sessions }));
    } catch {
      res.writeHead(500);
      return res.end("Could not read Codex history");
    }
  }

  if (url.pathname === "/models" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    if (body.provider === "codex") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models: await listCodexModels() }));
    }
    if (body.provider === "pi") {
      try {
        const { models, truncated } = await listPiModels();
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ models, truncated }));
      } catch (e) {
        log("error", "models", "pi list failed", { msg: e && e.message });
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: String((e && e.message) || e) }));
      }
    }
    const apiKey = body.cursorApiKey || process.env.CURSOR_API_KEY;
    try {
      const models = await listCursorUiModels(apiKey);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models }));
    } catch (e) {
      log("error", "models", "list failed", { msg: e && e.message });
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    }
  }

  if (url.pathname === "/events" && req.method === "GET") {
    log("info", "sse", "client connected");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    res.write(": connected\n\n");
    if (sseClient) {
      log("warn", "sse", "replacing existing client");
      try { sseClient.end(); } catch {}
    }
    sseClient = res;
    sseSend("ready", { model: DEFAULT_MODEL, provider: DEFAULT_PROVIDER });
    const heartbeat = setInterval(() => {
      try { res.write(": hb\n\n"); } catch {}
    }, 15000);
    req.on("close", () => {
      log("info", "sse", "client disconnected");
      clearInterval(heartbeat);
      if (sseClient === res) sseClient = null;
      for (const [id, resolve] of pendingTools) {
        log("warn", "tool", `aborting pending tool id=${id} due to disconnect`);
        resolve({ error: "extension disconnected" });
        pendingTools.delete(id);
      }
    });
    return;
  }

  if (url.pathname === "/log" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    log(body.level || "info", body.source || "ext", body.message || "", body.data);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === "/chat" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    activeContext = { origin: body.origin, url: body.url };
    const resume = body.reset ? null : (body.sessionId || null);
    const provider = body.provider || DEFAULT_PROVIDER;

    // pi steers: a message that arrives mid-turn is delivered into the running
    // turn (after the current assistant turn + its tool calls) instead of being
    // rejected. Other runtimes keep the busy error.
    if (currentTurnActive && provider === "pi") {
      const r = await steerPiTurn({
        userText: body.text || "",
        activeContext,
        log,
        sseSend,
      });
      if (r.steered) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, steered: true }));
      }
      log("warn", "turn", "steer rejected", r);
    }

    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    runChatTurn(
      body.text || "",
      resume,
      body.model || null,
      provider,
      body.cursorApiKey || null
    ).catch((e) => log("error", "turn", "runChatTurn rejected", { msg: e.message }));
    return;
  }

  if (url.pathname === "/mcp") {
    if (req.method === "POST") {
      let body;
      try { body = await readJson(req); }
      catch { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "bad json" })); }
      const mcpServer = createMonkeyMcpServer(invokeBrowserTool);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        log("error", "mcp", "Streamable HTTP request failed", { msg: e && e.message });
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String((e && e.message) || e) }, id: null }));
        }
      }
      return;
    }
    // Stateless Streamable HTTP server: GET (SSE) and DELETE (session end) are not required.
    res.writeHead(405, { "content-type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Use POST /mcp." }, id: null }));
  }

  if (url.pathname === "/mcp/tool" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    try {
      const result = await invokeBrowserTool(body.name, body.input || {});
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
  }

  if (url.pathname === "/tool-result" && req.method === "POST") {
    let body;
    try { body = await readJson(req); }
    catch { res.writeHead(400); return res.end("bad json"); }
    const resolver = pendingTools.get(body.id);
    if (resolver) {
      pendingTools.delete(body.id);
      resolver(body.result);
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url.pathname === "/reset" && req.method === "POST") {
    // Sessions are owned by the extension now — resetting means simply not
    // passing sessionId on the next /chat. For pi we also dispose the
    // in-memory AgentSessions so nothing leaks.
    try { resetPiSessions(log); } catch {}
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, "127.0.0.1", () => {
  log("info", "boot", `listening on http://127.0.0.1:${PORT} provider=${DEFAULT_PROVIDER} model=${DEFAULT_MODEL} log=${LOG_PATH}`);
});
