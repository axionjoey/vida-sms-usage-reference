#!/usr/bin/env node
// Usage: node src/cli.mjs <rows.json> [startISO] [endISO]
// rows.json = JSON array of VidaSmsMessage-shaped rows. Prints per-agent counts.
import { readFileSync } from "node:fs";
import { countByAgent } from "./count.mjs";

const [file, start, end] = process.argv.slice(2);
if (!file) {
  console.error("Usage: node src/cli.mjs <rows.json> [startISO] [endISO]");
  process.exit(2);
}
const rows = JSON.parse(readFileSync(file, "utf8"));
console.table(countByAgent(rows, { start, end }));
