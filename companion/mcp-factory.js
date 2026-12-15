// Factory for creating a Monkey MCP server instance backed by an arbitrary
// invokeTool(name, input) callback. Shared by:
//   - companion/mcp-browser.js (stdio MCP transport)
//   - companion/server.js      (Streamable HTTP MCP transport on /mcp)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BROWSER_TOOL_SPECS } from "./browser-tools.js";

export const MCP_INSTRUCTIONS = `Monkey lets you control a live Chrome browser and modify websites (both ephemerally and persistently across visits).

Controlling web pages:
- Use list_tabs / get_active_tab / open_tab / navigate / switch_tab / close_tab / go_back / go_forward / reload_tab to manage browser tabs.
- Pass optional tabId to target a specific tab without relying on focus.
- Use click, type, press_key, scroll, wait_for, inspect_dom, query_selector, get_network_log, evaluate_js, and screenshot to interact with and inspect pages.

Changing web pages (Monkey patches):
- test_patch applies a change ephemerally (reverts on reload) for fast iteration.
- save_patch persists a change keyed to the site's origin so it reapplies automatically on every future visit:
  * kind="style": pure CSS at document_start (best for visual tweaks, hiding/restyling elements).
  * kind="scriptMain": JS injected via chrome.userScripts in MAIN world (bypasses strict page CSP & Trusted Types; make code idempotent and use MutationObserver on SPAs).
  * kind="net": intercept/modify fetch requests.
  * kind="overlay": full-page sandboxed iframe UI replacement with monkey.siteFetchJson() access to the site's APIs.
- After save_patch, call verify_patch and screenshot to confirm the change actually rendered cleanly with no errors.`;

export function zodParamFromSpec(spec) {
  let t;
  if (spec.kind === "string") t = z.string();
  else if (spec.kind === "integer") t = z.number().int();
  else if (spec.kind === "number") t = z.number();
  else if (spec.kind === "boolean") t = z.boolean();
  else if (spec.kind === "enum") t = z.enum(spec.values);
  else throw new Error(`unknown param kind ${spec.kind}`);
  if (spec.description) t = t.describe(spec.description);
  return spec.optional ? t.optional() : t;
}

export function toolResultFromPayload(result) {
  if (result && result.__image) {
    return {
      content: [
        { type: "image", data: result.__image.base64, mimeType: result.__image.mediaType },
        { type: "text", text: result.note || "screenshot" },
      ],
    };
  }
  const isError = !!(result && typeof result === "object" && typeof result.error === "string");
  return {
    content: [{ type: "text", text: JSON.stringify(result).slice(0, 30000) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createMonkeyMcpServer(invokeTool) {
  const server = new McpServer(
    { name: "monkey-browser", version: "0.2.0" },
    { instructions: MCP_INSTRUCTIONS }
  );

  for (const spec of BROWSER_TOOL_SPECS) {
    const inputSchema = Object.fromEntries(
      Object.entries(spec.params).map(([key, p]) => [key, zodParamFromSpec(p)])
    );
    server.registerTool(
      spec.name,
      { description: spec.description, inputSchema },
      async (input) => toolResultFromPayload(await invokeTool(spec.name, input || {}))
    );
  }

  return server;
}
