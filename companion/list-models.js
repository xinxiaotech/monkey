#!/usr/bin/env node
// List Cursor SDK models for the authenticated account.
// Usage: CURSOR_API_KEY=... node list-models.js

import { Cursor } from "@cursor/sdk";
import { listCursorUiModels } from "./cursor-models.js";

const apiKey = process.env.CURSOR_API_KEY;
if (!apiKey) {
  console.error("Set CURSOR_API_KEY first.");
  process.exit(1);
}

const raw = await Cursor.models.list({ apiKey });
console.log("Raw models from Cursor.models.list():");
for (const m of raw) {
  console.log(`- id=${m.id} display=${m.displayName || ""} aliases=${(m.aliases || []).join(",")}`);
}

console.log("\nUI models:");
console.log(JSON.stringify(await listCursorUiModels(apiKey), null, 2));
