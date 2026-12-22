#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const entry = new URL("../dist/cli.js", import.meta.url);
if (!existsSync(fileURLToPath(entry))) {
  console.error("error: dist/cli.js not found. Run `npm run build` first.");
  process.exit(1);
}
await import(entry.href);
