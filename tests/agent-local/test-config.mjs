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

const liveRef = "mysuljzsvmnkqpwzdyqs";
const agentDocs = readFileSync(join(repo, "docs/AGENT_API.md"), "utf8");
const handoff = readFileSync(join(repo, "docs/HANDOFF.md"), "utf8");
if (!agentDocs.includes(liveRef)) results.push(["docs/AGENT_API.md live project", "FAIL", "missing production project ref"]);
else results.push(["docs/AGENT_API.md live project", "PASS", ""]);
if (!handoff.includes("PR #17") || !handoff.includes("PR #18") || !handoff.includes(liveRef)) {
  results.push(["docs/HANDOFF.md cutover", "FAIL", "must say PR #17 and #18 are merged and name the production project"]);
} else results.push(["docs/HANDOFF.md cutover", "PASS", ""]);
if (/Do not merge or deploy from the draft PR/.test(handoff)) {
  results.push(["docs/HANDOFF.md stale draft warning", "FAIL", "still says do not merge the draft PR"]);
} else results.push(["docs/HANDOFF.md stale draft warning", "PASS", ""]);
for (const f of ["app.js", "embed.js", "index.html", "embed.html"]) {
  const src = readFileSync(join(repo, f), "utf8");
  if (src.includes(liveRef)) results.push([`${f} no hardcoded live ref`, "FAIL", "client must use LH_CONFIG"]);
  else results.push([`${f} no hardcoded live ref`, "PASS", ""]);
}
if (/voice|speech-to-text|transcri/i.test(agentDocs)) results.push(["docs/AGENT_API.md no voice", "FAIL", "still mentions voice/transcription"]);
else results.push(["docs/AGENT_API.md no voice", "PASS", ""]);
if (/the grocery List/.test(agentDocs)) results.push(["docs/AGENT_API.md list_id default", "FAIL", "still says default list_id is the grocery List"]);
else results.push(["docs/AGENT_API.md list_id default", "PASS", ""]);

const evalPath = join(repo, "tests/agent-eval/prompts.json");
try {
  const evalSrc = readFileSync(evalPath, "utf8");
  const evalDoc = JSON.parse(evalSrc);
  const prompts = evalDoc.prompts;
  if (!Array.isArray(prompts) || prompts.length < 8 || prompts.length > 15) {
    results.push(["tests/agent-eval/prompts.json count", "FAIL", `got ${prompts && prompts.length}`]);
  } else results.push(["tests/agent-eval/prompts.json count", "PASS", ""]);
  const bad = (prompts || []).find((p) => !p || !p.id || !p.user || !Array.isArray(p.expected_calls) || !p.expected_calls.length
    || p.expected_calls.some((c) => !c || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(c.method) || !String(c.path || "").startsWith("/")));
  if (bad) results.push(["tests/agent-eval/prompts.json shape", "FAIL", `bad prompt ${bad && bad.id}`]);
  else results.push(["tests/agent-eval/prompts.json shape", "PASS", ""]);
  if (/\u2014|\u2013/.test(evalSrc)) results.push(["tests/agent-eval/prompts.json no dashes", "FAIL", "em or en dashes"]);
  else results.push(["tests/agent-eval/prompts.json no dashes", "PASS", ""]);
  const ids = new Set((prompts || []).map((p) => p.id));
  if (ids.size !== (prompts || []).length) results.push(["tests/agent-eval/prompts.json unique ids", "FAIL", "duplicate id"]);
  else results.push(["tests/agent-eval/prompts.json unique ids", "PASS", ""]);
  if (!banned.find((re) => re.test(evalSrc))) results.push(["tests/agent-eval/prompts.json no banned refs", "PASS", ""]);
  else results.push(["tests/agent-eval/prompts.json no banned refs", "FAIL", "matched a banned ref"]);
} catch (err) {
  results.push(["tests/agent-eval/prompts.json", "FAIL", String(err && err.message || err).slice(0, 200)]);
}

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
