// Minimal Anthropic Messages API client for the extension service worker.
// Uses anthropic-dangerous-direct-browser-access since the request comes from a non-server context.

const API_URL = "https://api.anthropic.com/v1/messages";

export async function callClaude({ apiKey, model, system, messages, tools, maxTokens = 4096 }) {
  if (!apiKey) throw new Error("No API key set. Open the extension options to add one.");
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages,
      tools,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Claude API ${res.status}: ${text}`);
  }
  return res.json();
}
