// Side panel model options per auth/provider.

export const CLAUDE_UI_MODELS = [
  { value: "opus", label: "opus" },
  { value: "sonnet", label: "sonnet", default: true },
  { value: "haiku", label: "haiku" },
];

const CLAUDE_VALUES = new Set(CLAUDE_UI_MODELS.map((m) => m.value));

/** Cursor-only ids/aliases — must never be sent to Anthropic. */
export const CURSOR_MODEL_TOKENS = new Set([
  "auto",
  "composer-latest",
  "composer-2.5",
  "composer-2.5-fast",
  "gpt-5.5-medium",
  "gpt-5.3-codex",
  "claude-opus-4-7-thinking-xhigh",
  "claude-4.6-opus-high-thinking",
  "claude-4.6-sonnet-medium-thinking",
]);

export function isClaudeUiModel(value) {
  return !!value && CLAUDE_VALUES.has(value);
}

export function isCursorOnlyModel(value) {
  return !!value && (CURSOR_MODEL_TOKENS.has(value) || value.startsWith("composer"));
}

export function defaultModelForList(models) {
  if (!models?.length) return "";
  return models.find((m) => m.default)?.value || models[0].value;
}

export function pickStoredModel(stored, models) {
  if (!models?.length) return "";
  const allowed = new Set(models.map((m) => m.value));
  if (stored && allowed.has(stored)) return stored;
  return defaultModelForList(models);
}

/** @param {Record<string, unknown>} state monkey.v1 storage object */
export function modelSelectorContext(state, cursorModels, piModels, codexModels) {
  const authMode = state.authMode || "apiKey";
  const provider = state.companionProvider || "claude_code";
  if (authMode === "companion" && provider === "cursor") {
    const models = cursorModels?.length ? cursorModels : [];
    return {
      kind: "cursor",
      models,
      selected: models.length
        ? pickStoredModel(state.uiModelCursor, models)
        : state.uiModelCursor || "auto",
      storageKey: "uiModelCursor",
    };
  }
  if (authMode === "companion" && provider === "codex") {
    const models = codexModels?.length ? codexModels : [{ value: "auto", label: "auto (Codex default)" }];
    return {
      kind: "codex",
      models,
      selected: pickStoredModel(state.uiModelCodex, models),
      storageKey: "uiModelCodex",
    };
  }
  if (authMode === "companion" && provider === "pi") {
    // "auto" = let pi use its own configured default model. Always present so
    // the selector works even before the companion model list loads.
    const list = piModels?.length ? piModels : [];
    const models = list.some((m) => m.value === "auto")
      ? list
      : [{ value: "auto", label: "auto (pi default)" }, ...list];
    return {
      kind: "pi",
      models,
      selected: pickStoredModel(state.uiModelPi, models),
      storageKey: "uiModelPi",
    };
  }
  return {
    kind: "claude",
    models: CLAUDE_UI_MODELS,
    selected: pickStoredModel(state.uiModelClaude, CLAUDE_UI_MODELS),
    storageKey: "uiModelClaude",
  };
}

/**
 * Resolve the model token to send for the current auth configuration.
 * Claude backends only ever receive opus/sonnet/haiku.
 */
export function resolveRequestModel(state, override, cursorModels, piModels, codexModels) {
  const ctx = modelSelectorContext(state, cursorModels, piModels, codexModels);

  if (ctx.kind === "claude") {
    if (override && isClaudeUiModel(override)) return override;
    return pickStoredModel(state.uiModelClaude, CLAUDE_UI_MODELS);
  }

  if (ctx.kind === "codex") return override || state.uiModelCodex || "auto";

  if (ctx.kind === "pi") {
    // "auto" or "provider/model" tokens pass straight through to the pi SDK.
    if (override && override !== "auto" && override.includes("/")) return override;
    const stored = state.uiModelPi || "";
    if (stored && (stored === "auto" || stored.includes("/"))) return stored;
    return "auto"; // companion lets pi use its configured default
  }

  const allowed = new Set(ctx.models.map((m) => m.value));
  if (override && allowed.has(override)) return override;
  if (ctx.models.length) return pickStoredModel(state.uiModelCursor, ctx.models);
  return override || state.uiModelCursor || "auto";
}

/** @deprecated use defaultModelForList */
export function defaultModelForContext(ctx) {
  return defaultModelForList(ctx.models);
}
