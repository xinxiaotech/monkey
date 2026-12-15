# monkey-companion

Local Node process that runs an agent on behalf of the Monkey Chrome extension. Supports four agent runtimes:

| Runtime | Engine | Auth |
|---------|--------|------|
| **pi** | `@earendil-works/pi-coding-agent` (the `pi` CLI's SDK) | Whatever you've configured in pi: `/login <provider>` in the pi CLI, or provider API-key env vars |
| **Claude Code** (default) | `@anthropic-ai/claude-agent-sdk` with `claude_code` preset | Claude Code CLI OAuth (`claude /login`) |
| **Codex** | Local Codex CLI | `codex login` |
| **Cursor** | `@cursor/sdk` (local runtime) | `CURSOR_API_KEY` env var |

Use companion mode if you want the extension to draw from a subscription or existing credentials instead of paying per-token via an Anthropic API key. The **pi** runtime is the most flexible: any provider pi knows about — Anthropic, OpenAI, Google, OpenRouter, Groq, DeepSeek, … — works, and every available model shows up in Monkey's model selector as a `provider/model` entry.

## Install & run

```bash
cd companion
pnpm install
# Cursor SDK needs sqlite3 native bindings — approve once if pnpm warns:
pnpm approve-builds sqlite3

pnpm start
```

Then in the extension's Options page, set **Auth mode** to "Local companion" and pick an **Agent runtime**.

### pi runtime

```bash
# One-time: authenticate a provider inside the pi CLI (interactive picker):
pi            # then /login, choose a provider
# or directly: /login openrouter, /login anthropic, ...
# Alternatively, export the provider's API-key env var before starting:
export OPENROUTER_API_KEY=sk-or-...

MONKEY_PROVIDER=pi pnpm start
```

In Options, select **pi**. The side panel's model selector defaults to **auto** — whatever model pi itself is configured to use (your `defaultProvider`/`defaultModel` in pi settings) — and lists every other model your pi credentials unlock as `provider/model`. You can also pin a default with `MONKEY_PI_MODEL=provider/model`.

Chat sessions are in-memory per origin (saved patches always persist in the extension). Restarting the companion drops conversation context — `New conversation` in the panel starts clean.

### Claude Code runtime

```bash
# One-time auth (requires Claude Code CLI — https://docs.claude.com/en/docs/claude-code/setup)
claude /login

# Make sure no API key env vars are set — they win over OAuth.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN

MONKEY_PROVIDER=claude_code pnpm start
```

In Options, select **Claude Code (Agent SDK)**.

### Codex CLI runtime

Run `codex login` on the companion machine. Make sure `codex` is on the companion’s PATH. Select **Local companion → Codex CLI** in Monkey Options and save. The model menu uses the local Codex model cache. Auto uses the CLI default or `MONKEY_CODEX_MODEL`.

**History** lists conversations for the current site. Select a conversation to continue it, or use **New conversation** to start fresh. Monkey matches session IDs in `companion/monkey.log` to local Codex session files. Keep both to retain history. Only user and assistant messages appear in recovered transcripts.

The CLI runs in read-only mode with user configuration ignored. Monkey browser tools are preapproved for this runtime and can modify the active tab.

### Cursor SDK runtime

```bash
export CURSOR_API_KEY="your-key"   # optional if you set the key in Monkey Options
MONKEY_PROVIDER=cursor pnpm start
```

In Options, select **Cursor SDK** and paste your API key (from [Cursor Dashboard → Integrations](https://cursor.com/dashboard/integrations)). The extension sends it to the companion per request; a key stored in Options overrides `CURSOR_API_KEY` on the companion.

Docs: [Cursor TypeScript SDK](https://cursor.com/docs/sdk/typescript)

## Env vars

| Var | Default | Notes |
|-----|---------|-------|
| `MONKEY_PORT` | `7878` | localhost port |
| `MONKEY_PROVIDER` | `claude_code` | `pi`, `claude_code`, `codex`, or `cursor` (extension setting overrides per request) |
| `MONKEY_MODEL` | `sonnet` | Claude Agent SDK model alias/id |
| `MONKEY_PI_MODEL` | — | pi model as `provider/model`; empty = auto (pi's configured default) |
| `MONKEY_CURSOR_MODEL` | `auto` | Cursor SDK model when UI sends no override |
| `CURSOR_API_KEY` | — | Required for Cursor runtime |

## HTTP protocol (for reference)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/events` | SSE stream from companion to extension |
| POST | `/codex/history` | `{ origin }` returns Monkey Codex sessions for that site |
| POST | `/models` | `{ provider: "codex" }` or `{ provider: "pi" }` or `{ cursorApiKey? }` — list models for the runtime |
| POST | `/chat` | `{ text, origin?, url?, reset?, provider?, model?, cursorApiKey? }` — start a turn. If a **pi** turn is already running, the text is steered into it and the response is `{ ok, steered: true }`. |
| POST | `/tool-result` | `{ id, result }` — extension delivers a tool's output |
| POST | `/mcp` | Streamable HTTP MCP endpoint for external agents |
| POST | `/mcp/tool` | `{ name, input }` — stdio MCP subprocess invokes browser tools |
| POST | `/reset` | dispose in-memory pi sessions |
| GET | `/health` | `{ ok, model, provider, connected }` |

SSE event names: `ready`, `assistant-text`, `tool-request`, `steered`, `session`, `turn-end`, `error`.

## Steering (pi)

pi always accepts a message sent while a turn is running: instead of the `another turn is already running` error, the companion calls `session.steer()` on the live session. The text is delivered after the current assistant turn and its tool calls, before the next LLM call — so "actually, do it this way" corrections mid-work just land. The panel shows a `↩ queued into the running turn` line and no turn-end is emitted for the steered message (the original turn's `turn-end` covers it). Claude Code, Codex and Cursor keep the busy-guard error.

## How tools work

Browser tools are exposed to the agent in whatever way the runtime expects:

- **pi**: registered as SDK custom tools (`customTools`) — no MCP hop
- **Claude Code**: in-process MCP server via the Claude Agent SDK
- **Codex**: stdio MCP via the Codex CLI
- **Cursor**: stdio MCP server (`mcp-browser.js`) spawned by the Cursor SDK; calls back to `/mcp/tool`

Tool handlers send a `tool-request` event to the connected extension and await `POST /tool-result`. All browser work happens inside the extension.

## Limitations

- One extension client at a time (single SSE connection).
- Session ids (pi session, Claude session, or Cursor agent id) are stored by the extension per origin; restarting the companion does not lose saved patches. pi sessions are in-memory, so a companion restart starts a fresh conversation; Claude and Cursor sessions survive restarts.
