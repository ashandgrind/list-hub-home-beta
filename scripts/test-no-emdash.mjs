// Fail if user-facing copy still has em (—) or en (–) dashes.
// Not scanned: test runner separators, and lh-recipe-import HTML entity names.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "app.js",
  "index.html",
  "embed.js",
  "embed.html",
  "find-status.js",
  "categories.js",
  "rename-item.js",
  "space-area.js",
  "README.md",
  "docs/AGENT_API.md",
  "docs/EMBED.md",
  "docs/finds.md",
  "docs/PRODUCT_DECISIONS.md",
  "docs/HANDOFF.md",
  "supabase/functions/lh-agent-api/index.ts",
  "supabase/functions/lh-agent-api/parity.ts",
  "supabase/functions/_shared/webhooks.js",
  "supabase/config.toml"
];

const hits = [];
for (const rel of files) {
  const src = readFileSync(join(root, rel), "utf8");
  const lines = src.split(/\n/);
  lines.forEach((line, i) => {
    if (/[—–]/.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
  });
}

if (hits.length) {
  console.error("em/en dashes still in user-facing text:\n" + hits.join("\n"));
  process.exit(1);
}
console.log("no em/en dashes in", files.length, "user-facing files");
