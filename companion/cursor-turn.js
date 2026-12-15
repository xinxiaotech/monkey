// Cursor SDK agent turn — alternative to the Claude Agent SDK (claude_code preset).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, CursorAgentError } from "@cursor/sdk";
import { CURSOR_SYSTEM_PROMPT } from "./prompt.js";
import { resolveCursorModelSelection } from "./cursor-models.js";

const COMPANION_DIR = path.dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = path.join(COMPANION_DIR, "mcp-browser.js");

function mcpServers(port) {
  return {
    "monkey-browser": {
      type: "stdio",
      command: process.execPath,
      args: [MCP_SCRIPT],
      env: { MONKEY_PORT: String(port) },
    },
  };
}

function buildPrompt(userText, resumeAgentId, ctxLine) {
  if (resumeAgentId) {
    return ctxLine ? `[Context update]${ctxLine}\n\n${userText}` : userText;
  }
  return `${CURSOR_SYSTEM_PROMPT}${ctxLine}\n\n${userText}`;
}

/**
 * @param {object} opts
 * @param {string} opts.userText
 * @param {string|null} opts.resumeAgentId
 * @param {string|null} opts.modelOverride
 * @param {{origin?:string, url?:string}} opts.activeContext
 * @param {number} opts.port
 * @param {(level:string, source:string, msg:string, data?:unknown)=>void} opts.log
 * @param {string|null} [opts.apiKey]
 * @param {(event:string, data:unknown)=>void} opts.sseSend
 */
export async function runCursorTurn({
  userText,
  resumeAgentId,
  modelOverride,
  activeContext,
  port,
  log,
  sseSend,
  apiKey: apiKeyOverride,
}) {
  const apiKey = apiKeyOverride || process.env.CURSOR_API_KEY;
  if (!apiKey) {
    throw new Error(
      "No Cursor API key. Set it in Monkey Options (Companion → Cursor SDK), or export CURSOR_API_KEY on the companion process."
    );
  }

  const model = await resolveCursorModelSelection(apiKey, modelOverride);
  log("info", "cursor", "resolved model", { requested: modelOverride || null, id: model.id });
  const ctxLine = activeContext.origin
    ? `\n\nActive origin: ${activeContext.origin}\nActive URL: ${activeContext.url || activeContext.origin}`
    : "";
  const prompt = buildPrompt(userText, resumeAgentId, ctxLine);
  const servers = mcpServers(port);
  const local = { cwd: COMPANION_DIR, settingSources: [] };

  let agent;
  try {
    if (resumeAgentId) {
      agent = await Agent.resume(resumeAgentId, {
        apiKey,
        model,
        local,
        mcpServers: servers,
      });
    } else {
      agent = await Agent.create({
        apiKey,
        model,
        local,
        mcpServers: servers,
      });
    }
  } catch (e) {
    if (e instanceof CursorAgentError) throw new Error(`Cursor agent startup failed: ${e.message}`);
    throw e;
  }

  sseSend("session", { sessionId: agent.agentId, origin: activeContext.origin });
  log("info", "cursor", "agent ready", { agentId: agent.agentId, model: model.id, resume: !!resumeAgentId });

  try {
    const run = await agent.send(prompt);
    log("info", "cursor", "run started", { runId: run.id, agentId: agent.agentId });

    for await (const event of run.stream()) {
      if (event.type === "assistant" && event.message && Array.isArray(event.message.content)) {
        for (const block of event.message.content) {
          if (block.type === "text" && block.text) {
            sseSend("assistant-text", { text: block.text });
          }
        }
      } else if (event.type === "tool_call" && event.status === "running") {
        log("info", "cursor", `tool ${event.name}`, event.args);
      } else if (event.type === "status") {
        log("debug", "cursor", `status ${event.status}`, event.message);
      }
    }

    const result = await run.wait();
    log("info", "cursor", "run finished", { status: result.status, runId: result.id });
    sseSend("turn-end", { result: result.result, isError: result.status === "error" });
  } catch (e) {
    if (e instanceof CursorAgentError) throw new Error(`Cursor agent failed: ${e.message}`);
    throw e;
  }
}
