// Declarative spec for the browser tools exposed to agents.
// Used by:
//   - companion/mcp-factory.js (standalone stdio & Streamable HTTP MCP server)
//   - companion/server.js (Claude Agent SDK in-process MCP)
//   - companion/pi-turn.js (pi SDK TypeBox tools)
//
// param kinds: "string" | "integer" | "number" | "boolean" | "enum"

const TAB_ID_PARAM = {
  kind: "integer",
  optional: true,
  description: "Optional target tab ID (from list_tabs). Defaults to the active tab.",
};

const ORIGIN_PARAM = {
  kind: "string",
  optional: true,
  description: "Optional origin override (e.g. https://example.com). Defaults to the target tab's origin.",
};

const PATCH_KIND_PARAM = {
  kind: "enum",
  values: ["script", "scriptMain", "style", "net", "overlay"],
  description:
    'Patch kind: "style" (CSS at document_start), "scriptMain" (CSP-bypassing JS via chrome.userScripts), "script" (inline <script>), "net" (fetch interceptor), or "overlay" (full-page iframe).',
};

export const BROWSER_TOOL_SPECS = [
  // ---- Tab & Navigation Control ----
  {
    name: "list_tabs",
    description:
      "List open browser tabs with tabId, windowId, title, url, origin, active, and status.",
    params: {
      currentWindowOnly: {
        kind: "boolean",
        optional: true,
        description: "Only return tabs in the currently focused window.",
      },
    },
  },
  {
    name: "get_active_tab",
    description:
      "Get metadata (tabId, title, url, origin, status) for the currently active browser tab.",
    params: {},
  },
  {
    name: "open_tab",
    description: "Open a new browser tab at the given URL and optionally wait for it to finish loading.",
    params: {
      url: { kind: "string", description: "URL to open (e.g. https://example.com)." },
      active: { kind: "boolean", optional: true, description: "Focus the new tab (default true)." },
      waitForLoad: { kind: "boolean", optional: true, description: "Wait until page finishes loading (default true)." },
    },
  },
  {
    name: "navigate",
    description: "Navigate a browser tab (default: active tab) to a URL.",
    params: {
      url: { kind: "string", description: "Destination URL." },
      tabId: TAB_ID_PARAM,
      waitForLoad: { kind: "boolean", optional: true, description: "Wait until page finishes loading (default true)." },
    },
  },
  {
    name: "switch_tab",
    description: "Focus/activate a browser tab by tabId and bring its window to the front.",
    params: {
      tabId: { kind: "integer", description: "Target tab ID from list_tabs." },
    },
  },
  {
    name: "close_tab",
    description: "Close a browser tab by tabId (defaults to the active tab).",
    params: {
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "go_back",
    description: "Navigate back one step in the tab's history.",
    params: {
      tabId: TAB_ID_PARAM,
      waitForLoad: { kind: "boolean", optional: true, description: "Wait for navigation to settle (default true)." },
    },
  },
  {
    name: "go_forward",
    description: "Navigate forward one step in the tab's history.",
    params: {
      tabId: TAB_ID_PARAM,
      waitForLoad: { kind: "boolean", optional: true, description: "Wait for navigation to settle (default true)." },
    },
  },
  {
    name: "reload_tab",
    description: "Reload a tab (default: active tab).",
    params: {
      tabId: TAB_ID_PARAM,
      waitForLoad: { kind: "boolean", optional: true, description: "Wait until reload finishes (default false)." },
    },
  },

  // ---- Page Interaction / Control ----
  {
    name: "click",
    description:
      "Click an element on the page. Identify the target by CSS selector, visible text, or viewport (x, y) coordinates.",
    params: {
      selector: { kind: "string", optional: true, description: "CSS selector of the element to click." },
      text: { kind: "string", optional: true, description: "Visible text substring to match (prefers buttons/links)." },
      x: { kind: "number", optional: true, description: "Viewport X coordinate (pixels)." },
      y: { kind: "number", optional: true, description: "Viewport Y coordinate (pixels)." },
      index: { kind: "integer", optional: true, description: "0-based match index when multiple elements match (default 0)." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "type",
    description:
      "Type or fill text into an input, textarea, or contenteditable element. Works with React/Vue controlled inputs.",
    params: {
      selector: { kind: "string", description: "CSS selector of the input/textarea/contenteditable element." },
      text: { kind: "string", description: "Text to enter." },
      clear: { kind: "boolean", optional: true, description: "Clear existing value before typing (default true)." },
      submit: { kind: "boolean", optional: true, description: "Press Enter and submit enclosing form after typing (default false)." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "press_key",
    description:
      "Dispatch a keyboard key press (keydown/keypress/keyup) on the focused element or a specified selector.",
    params: {
      key: { kind: "string", description: 'Key name such as "Enter", "Escape", "Tab", "ArrowDown", "Backspace", or a character.' },
      selector: { kind: "string", optional: true, description: "Optional CSS selector to focus before pressing the key." },
      ctrl: { kind: "boolean", optional: true },
      shift: { kind: "boolean", optional: true },
      alt: { kind: "boolean", optional: true },
      meta: { kind: "boolean", optional: true },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "scroll",
    description:
      "Scroll the page or a scrollable element. Pass position ('top'|'bottom'), absolute (x, y), or relative (deltaX, deltaY).",
    params: {
      selector: { kind: "string", optional: true, description: "Optional CSS selector to scroll into view or scroll internally." },
      x: { kind: "integer", optional: true, description: "Absolute horizontal scroll offset." },
      y: { kind: "integer", optional: true, description: "Absolute vertical scroll offset." },
      deltaX: { kind: "integer", optional: true, description: "Relative horizontal scroll delta." },
      deltaY: { kind: "integer", optional: true, description: "Relative vertical scroll delta (default 600 if no other offset)." },
      position: { kind: "enum", values: ["top", "bottom"], optional: true, description: 'Jump directly to "top" or "bottom".' },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "wait_for",
    description:
      "Wait for a CSS selector or page text to appear (or disappear with state='hidden') before continuing.",
    params: {
      selector: { kind: "string", optional: true, description: "CSS selector to wait for." },
      text: { kind: "string", optional: true, description: "Page text substring to wait for." },
      state: {
        kind: "enum",
        values: ["attached", "visible", "hidden"],
        optional: true,
        description: 'Desired state: "attached" (default), "visible", or "hidden".',
      },
      timeoutMs: { kind: "integer", optional: true, description: "Max wait time in ms (default 10000, max 60000)." },
      tabId: TAB_ID_PARAM,
    },
  },

  // ---- Page Inspection ----
  {
    name: "inspect_dom",
    description: "Compact snapshot of the visible DOM in the target tab.",
    params: {
      maxNodes: { kind: "integer", optional: true, description: "Max DOM nodes to return (default 400)." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "query_selector",
    description: "Run a CSS selector against the target tab and return matching elements with attributes and text.",
    params: {
      selector: { kind: "string", description: "CSS selector." },
      limit: { kind: "integer", optional: true, description: "Max results (default 20)." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "get_network_log",
    description: "Recent fetch/XHR calls captured on the target tab (url, method, status).",
    params: {
      limit: { kind: "integer", optional: true, description: "Max entries (default 50)." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "screenshot",
    description:
      "Capture a PNG of the target tab's visible viewport and return it as an image you can SEE directly. Use this to inspect visual layout or verify page changes.",
    params: {
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "evaluate_js",
    description:
      "Run arbitrary JavaScript in the target tab's MAIN world and return the JSON-serialized result. Supports `await`.",
    params: {
      code: { kind: "string", description: "JavaScript expression or body." },
      tabId: TAB_ID_PARAM,
    },
  },

  // ---- Page Changing / Persistent Patching ----
  {
    name: "list_patches",
    description: "List saved persistent patches for the target tab's origin (or an explicit origin).",
    params: {
      origin: ORIGIN_PARAM,
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "get_patch",
    description: "Return the full code/css of a saved patch by id.",
    params: {
      id: { kind: "string", description: "Patch id." },
      origin: ORIGIN_PARAM,
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "save_patch",
    description:
      'Save a persistent patch for the current origin (reapplied on every future visit). kind: "style"|"scriptMain"|"script"|"net"|"overlay". Prefer scriptMain over script — it bypasses page CSP via chrome.userScripts.',
    params: {
      id: { kind: "string", optional: true, description: "Existing patch id to update; omit to create a new patch." },
      kind: PATCH_KIND_PARAM,
      description: { kind: "string", description: "Short human description of what this patch does." },
      code: { kind: "string", optional: true, description: "JS/HTML code (for scriptMain, script, net, overlay)." },
      css: { kind: "string", optional: true, description: "CSS text (for style patches)." },
      enabled: { kind: "boolean", optional: true, description: "Whether patch is active (default true)." },
      origin: ORIGIN_PARAM,
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "test_patch",
    description:
      "Apply a patch ephemerally without saving (reverts on reload). scriptMain runs immediately in MAIN world bypassing page CSP.",
    params: {
      kind: PATCH_KIND_PARAM,
      code: { kind: "string", optional: true, description: "JS/HTML code." },
      css: { kind: "string", optional: true, description: "CSS text." },
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "delete_patch",
    description: "Delete a saved patch by id.",
    params: {
      id: { kind: "string", description: "Patch id." },
      origin: ORIGIN_PARAM,
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "toggle_patch",
    description: "Enable or disable a saved patch by id.",
    params: {
      id: { kind: "string", description: "Patch id." },
      enabled: { kind: "boolean", description: "True to enable, false to disable." },
      origin: ORIGIN_PARAM,
      tabId: TAB_ID_PARAM,
    },
  },
  {
    name: "verify_patch",
    description:
      "Verify saved patches on a fresh load. Reloads the tab, waits for it to finish, and returns title/URL, patch-load errors, console errors/logs, and optional selector match info. Call after save_patch.",
    params: {
      expectSelector: { kind: "string", optional: true, description: "CSS selector expected to match after patch runs." },
      expectTextContains: { kind: "string", optional: true, description: "Substring expected in matched elements." },
      skipReload: { kind: "boolean", optional: true, description: "Inspect without reloading first (default false)." },
      tabId: TAB_ID_PARAM,
    },
  },
];
