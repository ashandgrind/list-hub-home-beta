// Guard: client files and active docs must not hardcode a project URL/key
// or mention unrelated shared-database products.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const files = [
  "app.js", "embed.js", "index.html", "embed.html", "scripts/build.mjs",
  "README.md", "docs/HANDOFF.md", "docs/AGENT_API.md", "docs/EMBED.md", "docs/finds.md", "docs/PRODUCT_DECISIONS.md",
  "supabase/functions/lh-agent-api/index.ts",
];
for (const f of readdirSync(join(repo, "supabase/migrations"))) {
  if (f.endsWith(".sql")) files.push(join("supabase/migrations", f));
}
const banned = [
  /dphkvcdohqsvefbdhsfx/,
  /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/,
  /tattoo-shop|tattoo_shop|mission_life_|time_desk_/i,
];
const results = [];
for (const f of files) {
  const src = readFileSync(join(repo, f), "utf8");
  const hit = banned.find((re) => re.test(src));
  if (hit) results.push([f, "FAIL", `matched ${hit}`]);
  else results.push([f, "PASS", ""]);
}
if (!/LH_CONFIG/.test(readFileSync(join(repo, "app.js"), "utf8"))) results.push(["app.js LH_CONFIG", "FAIL", "missing"]);
else results.push(["app.js LH_CONFIG", "PASS", ""]);
if (!/LH_CONFIG/.test(readFileSync(join(repo, "embed.js"), "utf8"))) results.push(["embed.js LH_CONFIG", "FAIL", "missing"]);
else results.push(["embed.js LH_CONFIG", "PASS", ""]);
if (!/src="config\.js"/.test(readFileSync(join(repo, "index.html"), "utf8"))) results.push(["index.html config.js", "FAIL", "missing"]);
else results.push(["index.html config.js", "PASS", ""]);
if (!/src="config\.js"/.test(readFileSync(join(repo, "embed.html"), "utf8"))) results.push(["embed.html config.js", "FAIL", "missing"]);
else results.push(["embed.html config.js", "PASS", ""]);

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
