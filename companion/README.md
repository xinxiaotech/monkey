# monkey-companion

Local Node process that runs the **Claude Agent SDK** on behalf of the Monkey Chrome extension. Use this if you want the extension to draw from your Claude Pro/Max plan's Agent SDK credit instead of paying per-token via an API key.

## Install & run

```bash
cd companion
pnpm install

# One-time auth: log in with your Pro/Max account so the SDK uses your plan.
# Requires the Claude Code CLI installed globally — get it from
# https://docs.claude.com/en/docs/claude-code/setup. If `which claude` already
# resolves and you can run `claude` interactively, you're already logged in and
# can skip this step; the Agent SDK reads the same credentials.
claude /login

# Make sure no API key env vars are set — they win over OAuth and would
# silently route usage through pay-as-you-go billing.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN

pnpm start
# → listening on http://127.0.0.1:7878
```

Then in the extension's Options page, set **Auth mode** to "Local Agent SDK companion".

## Env vars

| Var             | Default              | Notes                                       |
|-----------------|----------------------|---------------------------------------------|
| `MONKEY_PORT`   | `7878`               | localhost port                              |
| `MONKEY_MODEL`  | `sonnet`             | model alias or full id passed to the SDK    |

## HTTP protocol (for reference)

| Method | Path           | Purpose                                                |
|--------|----------------|--------------------------------------------------------|
| GET    | `/events`      | SSE stream from companion to extension                 |
| POST   | `/chat`        | `{ text, origin?, url?, reset? }` — start a turn       |
| POST   | `/tool-result` | `{ id, result }` — extension delivers a tool's output  |
| POST   | `/reset`       | drop the current session id                            |
| GET    | `/health`      | `{ ok, model, hasSession, connected }`                 |

SSE event names: `ready`, `assistant-text`, `tool-request`, `session`, `turn-end`, `error`.

## How tools work

The companion exposes Monkey's 9 browser tools as an **in-process MCP server** to the Agent SDK. The handlers don't run anything locally — they send a `tool-request` event to the connected extension and await a matching `POST /tool-result`. So all browser work still happens inside the extension; the companion is purely the agent loop + auth.

## Limitations

- One extension client at a time (single SSE connection).
- No persistence — restart the companion and the session resets. The extension's saved patches live in `chrome.storage.local` regardless.
- TS Agent SDK message shapes are still evolving; if the companion stops forwarding text, run with `DEBUG=monkey* npm start` and inspect unfamiliar `msg.type` values.
