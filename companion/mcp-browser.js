#!/usr/bin/env node
// Standalone stdio MCP server exposing Monkey browser control & patching tools
// to any MCP-compatible agent (Claude Code, Claude Desktop, Cursor, Codex,
// Antigravity, etc.).
//
// Connection modes:
//   1. If the Monkey companion server is already listening on 127.0.0.1:MONKEY_PORT,
//      tool calls are proxied to its /mcp/tool endpoint (sharing the extension bridge).
//   2. Otherwise, this process starts a lightweight local HTTP/SSE bridge on
//      127.0.0.1:MONKEY_PORT so the Chrome extension connects directly with zero
//      extra daemon setup.

import http from "node:http";
import { URL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMonkeyMcpServer } from "./mcp-factory.js";

const PORT = Number(process.env.MONKEY_PORT || 7878);
const BASE = `http://127.0.0.1:${PORT}`;
const TOOL_TIMEOUT_MS = Number(process.env.MONKEY_TOOL_TIMEOUT_MS || 60000);

function logErr(msg) {
  process.stderr.write(`[monkey-mcp] ${msg}\n`);
}

async function isCompanionAlive() {
  try {
    const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch {
    return false;
  }
}

// ---- Embedded lightweight extension bridge (used when companion/server.js isn't running) ----

function startEmbeddedBridge() {
  /** @type {http.ServerResponse | null} */
  let sseClient = null;
  /** @type {Map<number, { resolve: (v:any)=>void, timer: any }>} */
  const pendingTools = new Map();
  let toolSeq = 0;

  function sseSend(event, data) {
    if (!sseClient) return;
    try {
      sseClient.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  }

  function invokeLocal(name, input) {
    if (!sseClient) {
      return Promise.resolve({
        error:
          `No Chrome extension connected to Monkey MCP bridge on ${BASE}. ` +
          "Make sure the Monkey extension is loaded in Chrome and 'Auto-connect to local MCP bridge' is enabled in Options.",
      });
    }
    const id = ++toolSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingTools.delete(id)) {
          resolve({ error: `Tool "${name}" timed out after ${TOOL_TIMEOUT_MS}ms` });
        }
      }, TOOL_TIMEOUT_MS);
      pendingTools.set(id, { resolve, timer });
      sseSend("tool-request", { id, name, input });
    });
  }

  function readJson(req) {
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

  const httpServer = http.createServer(async (req, res) => {
    if (req.headers.origin && !req.headers.origin.startsWith("chrome-extension://")) {
      res.writeHead(403);
      return res.end("extension requests only");
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    const url = new URL(req.url, BASE);

    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, mode: "mcp-stdio-bridge", connected: !!sseClient }));
    }

    if (url.pathname === "/events" && req.method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      res.write(": connected\n\n");
      if (sseClient) {
        try { sseClient.end(); } catch {}
      }
      sseClient = res;
      logErr("Chrome extension connected to embedded bridge");
      sseSend("ready", { mode: "mcp-stdio-bridge" });
      const hb = setInterval(() => {
        try { res.write(": hb\n\n"); } catch {}
      }, 15000);
      req.on("close", () => {
        clearInterval(hb);
        if (sseClient === res) sseClient = null;
        for (const [id, entry] of pendingTools) {
          clearTimeout(entry.timer);
          entry.resolve({ error: "extension disconnected" });
          pendingTools.delete(id);
        }
      });
      return;
    }

    if (url.pathname === "/tool-result" && req.method === "POST") {
      let body;
      try { body = await readJson(req); }
      catch { res.writeHead(400); return res.end("bad json"); }
      const entry = pendingTools.get(body.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingTools.delete(body.id);
        entry.resolve(body.result);
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (url.pathname === "/mcp/tool" && req.method === "POST") {
      let body;
      try { body = await readJson(req); }
      catch { res.writeHead(400); return res.end("bad json"); }
      const result = await invokeLocal(body.name, body.input || {});
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(result));
    }

    if (url.pathname === "/log" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    httpServer.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        resolve(null); // Another companion/bridge already owns the port
      } else {
        logErr(`embedded bridge error: ${err.message}`);
        resolve(null);
      }
    });
    httpServer.listen(PORT, "127.0.0.1", () => {
      logErr(`embedded extension bridge listening on ${BASE}`);
      resolve({ invokeLocal, close: () => httpServer.close() });
    });
  });
}

// ---- Tool dispatch (either embedded bridge or HTTP proxy to companion) ----

let embeddedBridge = null;
if (!(await isCompanionAlive())) {
  embeddedBridge = await startEmbeddedBridge();
}

async function invokeTool(name, input) {
  if (embeddedBridge) {
    return embeddedBridge.invokeLocal(name, input);
  }
  try {
    const r = await fetch(`${BASE}/mcp/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input }),
    });
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      return { error: `companion /mcp/tool HTTP ${r.status}${text ? `: ${text}` : ""}` };
    }
    return r.json();
  } catch (e) {
    // Companion may have stopped after we started — try taking over the bridge port.
    if (!embeddedBridge) {
      embeddedBridge = await startEmbeddedBridge();
      if (embeddedBridge) return embeddedBridge.invokeLocal(name, input);
    }
    return {
      error: `Cannot reach Monkey bridge at ${BASE}: ${e.message}. Start companion (cd companion && pnpm start) or reload the Monkey extension.`,
    };
  }
}

const server = createMonkeyMcpServer(invokeTool);
const transport = new StdioServerTransport();
await server.connect(transport);
