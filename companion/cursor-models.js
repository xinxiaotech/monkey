// Resolve Cursor SDK model ids against Cursor.models.list for this account.

import { Cursor } from "@cursor/sdk";

/** @type {{ at: number, models: Array<{ value: string, label: string, default?: boolean }> } | null} */
let cache = null;
const CACHE_MS = 5 * 60 * 1000;

function toUiEntries(item) {
  const entries = [];
  const isDefault = item.variants?.some((v) => v.isDefault);
  entries.push({
    value: item.id,
    label: item.displayName || item.id,
    default: isDefault,
  });
  for (const alias of item.aliases || []) {
    entries.push({
      value: alias,
      label: alias,
      default: false,
    });
  }
  return entries;
}

/**
 * @param {string} apiKey
 * @returns {Promise<Array<{ value: string, label: string, default?: boolean }>>}
 */
export async function listCursorUiModels(apiKey) {
  if (!apiKey) return [];
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.models;

  const raw = await Cursor.models.list({ apiKey });
  const seen = new Set();
  const models = [];
  for (const item of raw) {
    for (const entry of toUiEntries(item)) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
      models.push(entry);
    }
  }

  if (!models.some((m) => m.default) && models.length) {
    const autoAlias = models.find((m) => m.value === "auto");
    if (autoAlias) autoAlias.default = true;
    else models[0].default = true;
  }

  cache = { at: Date.now(), models };
  return models;
}

/**
 * Map a UI token (id or alias) to a concrete model id from Cursor.models.list().
 * Never returns bare aliases like "auto" unless that is a real model id on the account.
 *
 * @param {string} apiKey
 * @param {string|null|undefined} requested
 */
export async function resolveCursorModelSelection(apiKey, requested) {
  if (!apiKey) {
    throw new Error("CURSOR_API_KEY is required to resolve Cursor models.");
  }

  const raw = await Cursor.models.list({ apiKey });
  if (!raw.length) {
    throw new Error("Cursor.models.list() returned no models for this API key.");
  }

  const pick = requested || process.env.MONKEY_CURSOR_MODEL || null;

  if (pick) {
    const byId = raw.find((m) => m.id === pick);
    if (byId) return { id: byId.id };

    const byAlias = raw.find((m) => m.aliases?.includes(pick));
    if (byAlias) return { id: byAlias.id };
  }

  const def =
    raw.find((m) => m.variants?.some((v) => v.isDefault)) ||
    raw.find((m) => m.aliases?.includes("composer-latest")) ||
    raw.find((m) => m.id.includes("composer")) ||
    raw[0];

  return { id: def.id };
}

export function clearCursorModelsCache() {
  cache = null;
}
