// Guard: client files and active docs must not hardcode a project URL/key
// or mention unrelated shared-database products.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const files = [
  "app.js", "embed.js", "space-area.js", "auth-url.js", "index.html", "embed.html", "scripts/build.mjs",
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
if (/do not deploy/i.test(handoff)) results.push(["docs/HANDOFF.md no do-not-deploy", "FAIL", "stale do not deploy line"]);
else results.push(["docs/HANDOFF.md no do-not-deploy", "PASS", ""]);

const appSrc = readFileSync(join(repo, "app.js"), "utf8");
const snipStart = appSrc.indexOf("function agentInstructionsSnippet()");
const snipEnd = appSrc.indexOf("function formatOpenListMarkdown", snipStart);
const snip = snipStart >= 0 && snipEnd > snipStart ? appSrc.slice(snipStart, snipEnd) : "";
const rules = [
  "1. Read before you write",
  "2. Never say you added",
  "3. Make only the calls",
  "4. Use ids from your latest GET",
  "5. Confirm before removing",
  "6. You cannot delete groups",
  "7. Do not invent items",
];
const missingRule = rules.find((r) => !snip.includes(r));
if (!snip) results.push(["app.js copy AI instructions", "FAIL", "agentInstructionsSnippet missing"]);
else if (missingRule) results.push(["app.js copy AI instructions 7 rules", "FAIL", `missing ${missingRule}`]);
else if (!/GET \/recents/.test(snip)) results.push(["app.js copy AI instructions recents", "FAIL", "missing GET /recents"]);
else if (!/one-off snag/.test(snip) || !/POST \/trips\/\{id\}\/items/.test(snip)) results.push(["app.js copy AI instructions one-off", "FAIL", "missing one-off trip items"]);
else if (!/POST \/purchases\/import/.test(snip) || !/GET \/trips/.test(snip) || !/GET \/stores\/\{id\}\/aisles/.test(snip)) {
  results.push(["app.js copy AI instructions import trips aisles", "FAIL", "missing import/trips/aisles"]);
} else if (!/POST \/aliases/.test(snip) || !/GET \/possible-duplicates/.test(snip)) {
  results.push(["app.js copy AI instructions aliases", "FAIL", "missing aliases or GET /possible-duplicates"]);
} else results.push(["app.js copy AI instructions recents, one-off, 7 rules", "PASS", ""]);

const readme = readFileSync(join(repo, "README.md"), "utf8");
if (!readme.includes(`https://${liveRef}.supabase.co/functions/v1/lh-agent-api`)) {
  results.push(["README.md production agent base", "FAIL", "missing production lh-agent-api base"]);
} else if (!/GET \/me/.test(readme) || !/GET \/trips/.test(readme) || !/GET \/recents/.test(readme) || !/GET \/repurchase/.test(readme) || !/aisles/.test(readme) || !/purchases\/import/.test(readme) || !/GET \/items/.test(readme) || !/protected_list/.test(readme)) {
  results.push(["README.md agent endpoints", "FAIL", "must cover /me, trips, recents, repurchase, aisles, import, GET /items, protected_list"]);
} else results.push(["README.md production agent base", "PASS", ""]);

if (/Do not deploy `lh-agent-api` until the owner says yes/.test(agentDocs)) {
  results.push(["docs/AGENT_API.md stale do-not-deploy", "FAIL", "step 1 still says do not deploy until the owner says yes"]);
} else results.push(["docs/AGENT_API.md stale do-not-deploy", "PASS", ""]);
if (!agentDocs.includes("/purchases/import") || !agentDocs.includes("Retry-After") || !agentDocs.includes("include=cancelled") || !agentDocs.includes("existing: true")) {
  results.push(["docs/AGENT_API.md real-agent fixes", "FAIL", "missing import, Retry-After, cancelled trips, or duplicate-store existing:true"]);
} else results.push(["docs/AGENT_API.md real-agent fixes", "PASS", ""]);
if (!agentDocs.includes("dry_run") || !agentDocs.includes("qty_num") || !/skip/.test(agentDocs) || !agentDocs.includes("/repurchase/{item}/snooze") || !agentDocs.includes("3 purchases")) {
  results.push(["docs/AGENT_API.md import match and nudges", "FAIL", "missing dry_run, qty_num, skip, snooze, or 3-purchase rule"]);
} else results.push(["docs/AGENT_API.md import match and nudges", "PASS", ""]);
if (!agentDocs.includes("POST /aliases") || !agentDocs.includes("GET /possible-duplicates") || /similar_newer/.test(agentDocs) || !agentDocs.includes("List-scoped `GET /aliases`")) {
  results.push(["docs/AGENT_API.md aliases", "FAIL", "missing aliases/GET /possible-duplicates/list-scoped GET or still has similar_newer"]);
} else results.push(["docs/AGENT_API.md aliases", "PASS", ""]);
if (!handoff.includes("20261210140000_list_hub_agent_fixes.sql")) {
  results.push(["docs/HANDOFF.md agent-fixes migration", "FAIL", "missing 20261210140000_list_hub_agent_fixes.sql"]);
} else results.push(["docs/HANDOFF.md agent-fixes migration", "PASS", ""]);
if (!handoff.includes("20261210150000_list_hub_agent_safety.sql")) {
  results.push(["docs/HANDOFF.md safety migration", "FAIL", "missing 20261210150000_list_hub_agent_safety.sql"]);
} else results.push(["docs/HANDOFF.md safety migration", "PASS", ""]);
if (!handoff.includes("20261211120000_list_hub_find_webhooks.sql")) {
  results.push(["docs/HANDOFF.md find-webhooks migration", "FAIL", "missing 20261211120000_list_hub_find_webhooks.sql"]);
} else results.push(["docs/HANDOFF.md find-webhooks migration", "PASS", ""]);
if (handoff.includes("20261210160000_list_hub_agent_safety_perf.sql") || agentDocs.includes("20261210160000_list_hub_agent_safety_perf.sql")) {
  results.push(["docs no overlay 160000", "FAIL", "150000 and 160000 must stay one file"]);
} else results.push(["docs no overlay 160000", "PASS", ""]);
const safetySql = readFileSync(join(repo, "supabase/migrations/20261210150000_list_hub_agent_safety.sql"), "utf8");
if (/not yet applied on the live project/i.test(handoff) || /not applied on the live project yet/i.test(agentDocs) || /not applied on the live project yet/i.test(safetySql)) {
  results.push(["docs 150000 is live", "FAIL", "HANDOFF, AGENT_API, or 150000 header still says it is not applied"]);
} else results.push(["docs 150000 is live", "PASS", ""]);
const indexHtml = readFileSync(join(repo, "index.html"), "utf8");
if (/item-discreet|discreet \(optional\)/.test(indexHtml)) results.push(["index.html no discreet UI", "FAIL", "discreet toggle still in the add form"]);
else if (!/list-switcher/.test(indexHtml)) results.push(["index.html list switcher", "FAIL", "missing list-switcher"]);
else results.push(["index.html list switcher, no discreet", "PASS", ""]);
if (!/function selectList\(/.test(appSrc) || !/function renderListSwitcher\(/.test(appSrc) || !/function openCreateList\(/.test(appSrc)) {
  results.push(["app.js list switcher helpers", "FAIL", "missing selectList, renderListSwitcher, or openCreateList"]);
} else results.push(["app.js list switcher helpers", "PASS", ""]);
const switcherFn = appSrc.slice(appSrc.indexOf("function renderListSwitcher"), appSrc.indexOf("function renderAddToRow"));
if (!switcherFn) results.push(["app.js list switcher no page scrollIntoView", "FAIL", "could not slice renderListSwitcher"]);
else if (/scrollIntoView/.test(switcherFn)) results.push(["app.js list switcher no page scrollIntoView", "FAIL", "tab strip still calls scrollIntoView, which jumps a scrolled list to the top"]);
else if (!/scrollTabInStrip/.test(switcherFn) && !/scrollLeft/.test(switcherFn)) {
  results.push(["app.js list switcher no page scrollIntoView", "FAIL", "tab strip must scroll horizontally in-place, not the page"]);
} else results.push(["app.js list switcher no page scrollIntoView", "PASS", ""]);
if (!/function replaceHtmlKeepScroll\(/.test(appSrc) || !/function scrollTabInStrip\(/.test(appSrc) || !/function pageScrollY\(/.test(appSrc) || !/function restorePageScroll\(/.test(appSrc)) {
  results.push(["app.js scroll-preserve helpers", "FAIL", "missing replaceHtmlKeepScroll, scrollTabInStrip, pageScrollY, or restorePageScroll"]);
} else results.push(["app.js scroll-preserve helpers", "PASS", ""]);
const stylesSrc = readFileSync(join(repo, "styles.css"), "utf8");
if (!/\.items \{[\s\S]{0,80}overflow-anchor:\s*none/.test(stylesSrc)) {
  results.push(["styles.css items overflow-anchor", "FAIL", "#items/.items must not overflow-anchor to the top of the list"]);
} else results.push(["styles.css items overflow-anchor", "PASS", ""]);
if (!/se\(\{ resetScroll:/.test(appSrc) || !/opts\.resetScroll/.test(appSrc)) {
  results.push(["app.js se() preserves scroll by default", "FAIL", "se() must keep viewport unless resetScroll"]);
} else results.push(["app.js se() preserves scroll by default", "PASS", ""]);
const sheetOpen = appSrc.slice(appSrc.indexOf("function U(e)"), appSrc.indexOf("function N()"));
if (!/wasOpen/.test(sheetOpen) || !/scrollTop/.test(sheetOpen)) {
  results.push(["app.js sheet keeps scroll on re-render", "FAIL", "U() must restore sheet-body scrollTop when already open"]);
} else results.push(["app.js sheet keeps scroll on re-render", "PASS", ""]);
if (!agentDocs.includes("list_ids") || !agentDocs.includes("more than one list") || !/discreet is still accepted/i.test(agentDocs)) {
  results.push(["docs/AGENT_API.md multi-list trips and discreet", "FAIL", "missing list_ids, multi-list trips, or discreet compatibility"]);
} else results.push(["docs/AGENT_API.md multi-list trips and discreet", "PASS", ""]);
if (/GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions/i.test(safetySql)) {
  results.push(["150000 no blanket extensions execute", "FAIL", "must not GRANT EXECUTE on all extensions functions"]);
} else results.push(["150000 no blanket extensions execute", "PASS", ""]);
if (!/DROP FUNCTION IF EXISTS list_hub\.match_receipt_item\(uuid, text, uuid, uuid\)/.test(safetySql)
    || !/DROP FUNCTION IF EXISTS list_hub\.match_receipt_item\(uuid, text, uuid, uuid, jsonb\)/.test(safetySql)) {
  results.push(["150000 drops both match_receipt_item signatures", "FAIL", "must DROP 4-arg and 5-arg before create"]);
} else results.push(["150000 drops both match_receipt_item signatures", "PASS", ""]);
if (/GRANT ALL ON FUNCTION list_hub\.possible_duplicates_for\(uuid, text, uuid\) TO authenticated/.test(safetySql)) {
  results.push(["150000 possible_duplicates_for not granted to authenticated", "FAIL", "authenticated must not execute possible_duplicates_for"]);
} else results.push(["150000 possible_duplicates_for not granted to authenticated", "PASS", ""]);
if (/interval '5 seconds'/.test(safetySql)) {
  results.push(["150000 no 5-second insert skip", "FAIL", "check-off insert must not skip on a 5s name window"]);
} else results.push(["150000 no 5-second insert skip", "PASS", ""]);
if (/p\.item_id = NEW\.id AND p\.source = 'checkoff' AND p\.purchased_at/.test(safetySql)) {
  results.push(["150000 24h insert skip any source", "FAIL", "insert skip must count purchases of any source, same as main"]);
} else if (!/p\.item_id = NEW\.id AND p\.purchased_at > now\(\) - interval '24 hours'/.test(safetySql)) {
  results.push(["150000 24h insert skip any source", "FAIL", "missing any-source 24h insert skip"]);
} else results.push(["150000 24h insert skip any source", "PASS", ""]);
if (/CREATE OR REPLACE FUNCTION list_hub\.receipt_token_idf/.test(safetySql)) {
  results.push(["150000 no unused receipt_token_idf", "FAIL", "unused IDF helper must not be recreated"]);
} else results.push(["150000 no unused receipt_token_idf", "PASS", ""]);
if (agentDocs.includes("Token IDF is computed once") || /Token IDF is computed once/.test(snip)) {
  results.push(["docs no unused Token IDF claim", "FAIL", "docs must not claim IDF is computed once per import"]);
} else results.push(["docs no unused Token IDF claim", "PASS", ""]);
if (!agentDocs.includes("1.14.0") || !agentDocs.includes("needs_confirm") || !agentDocs.includes("OpenAPI 2.0") || !agentDocs.includes("confirm=true")) {
  results.push(["docs/AGENT_API.md 1.14.0", "FAIL", "missing 1.14.0, needs_confirm, household_id removal, or confirm=true"]);
} else results.push(["docs/AGENT_API.md 1.14.0", "PASS", ""]);
if (!agentDocs.includes("visibility=group") || !agentDocs.includes("list-scoped token can see that one list even if it is private")) {
  results.push(["docs/AGENT_API.md list visibility", "FAIL", "missing group-wide vs list-scoped private list rules"]);
} else results.push(["docs/AGENT_API.md list visibility", "PASS", ""]);
if (!handoff.includes("20261212120000_list_hub_list_visibility.sql") || !/applied and live/.test(handoff.split("20261212120000")[1] || "")) {
  results.push(["docs/HANDOFF.md visibility migration", "FAIL", "missing 20261212120000_list_hub_list_visibility.sql or not marked applied"]);
} else results.push(["docs/HANDOFF.md visibility migration", "PASS", ""]);
if (!handoff.includes("20261212130000_list_hub_personal_spaces.sql") || !agentDocs.includes("20261212130000_list_hub_personal_spaces.sql")) {
  results.push(["docs personal-spaces migration", "FAIL", "missing 20261212130000_list_hub_personal_spaces.sql"]);
} else results.push(["docs personal-spaces migration", "PASS", ""]);
if (!/Who has access/.test(appSrc) || !/lh_set_list_access/.test(appSrc) || !/Just me \(Private\)/.test(appSrc) || !/p_visibility/.test(appSrc)) {
  results.push(["app.js list access UI", "FAIL", "missing Who has access / Just me / lh_set_list_access / p_visibility"]);
} else results.push(["app.js list access UI", "PASS", ""]);
if (!/Where this list lives/.test(appSrc) || !/Personal \(only me\)/.test(appSrc) || !/lh_move_list/.test(appSrc) || !/isPersonalGroup/.test(appSrc)) {
  results.push(["app.js personal space UI", "FAIL", "missing Where this list lives / Personal (only me) / lh_move_list"]);
} else results.push(["app.js personal space UI", "PASS", ""]);
if (!/id="space-bar"/.test(indexHtml)) {
  results.push(["index.html space bar", "FAIL", "missing #space-bar"]);
} else results.push(["index.html space bar", "PASS", ""]);
if (!/Group-wide tokens/.test(snip) || !/even if it is private/.test(snip)) {
  results.push(["app.js copy AI instructions list visibility", "FAIL", "missing group-wide vs private list token rules"]);
} else results.push(["app.js copy AI instructions list visibility", "PASS", ""]);
try {
  const visMig = readFileSync(join(repo, "supabase/migrations/20261212120000_list_hub_list_visibility.sql"), "utf8");
  if (!/list_hub\.list_members/.test(visMig) || !/list_hub\.can_access_list/.test(visMig) || !/lh_set_list_access/.test(visMig) || !/visibility = 'group'/.test(visMig)) {
    results.push(["20261212120000 list visibility migration", "FAIL", "missing list_members, can_access_list, lh_set_list_access, or group default"]);
  } else results.push(["20261212120000 list visibility migration", "PASS", ""]);
} catch {
  results.push(["20261212120000 list visibility migration", "FAIL", "file missing"]);
}
try {
  const persMig = readFileSync(join(repo, "supabase/migrations/20261212130000_list_hub_personal_spaces.sql"), "utf8");
  if (!/is_personal/.test(persMig) || !/ensure_personal_group/.test(persMig) || !/lh_move_list/.test(persMig) || !/list_visible_to_group_token/.test(persMig)) {
    results.push(["20261212130000 personal spaces migration", "FAIL", "missing is_personal, ensure_personal_group, lh_move_list, or list_visible_to_group_token"]);
  } else results.push(["20261212130000 personal spaces migration", "PASS", ""]);
} catch {
  results.push(["20261212130000 personal spaces migration", "FAIL", "file missing"]);
}
if (!/confirm=true/.test(snip) || !/Store deletes/.test(snip) && !/store deletes/.test(snip)) {
  results.push(["app.js copy AI instructions store delete confirm", "FAIL", "rule 5 missing store delete confirmation"]);
} else results.push(["app.js copy AI instructions store delete confirm", "PASS", ""]);
if (!/GET \/items\/\{id\}/.test(snip) || !/PUT \/prefs/.test(snip) || !/GET \/areas/.test(snip) || !/find-request/.test(snip) || !/GET \/find-requests/.test(snip) || !/invites\/\{id\}\/cancel/.test(snip)) {
  results.push(["app.js copy AI instructions remaining endpoints", "FAIL", "missing items/{id}, PUT /prefs, areas, finds, find-requests, or invite cancel"]);
} else results.push(["app.js copy AI instructions remaining endpoints", "PASS", ""]);
if (!/GET \/items\?format/.test(snip) || !/PATCH \/lists\/\{id\}/.test(snip) || !/DELETE \/lists\/\{id\}/.test(snip) || !/protected_list/.test(snip) || !agentDocs.includes("GET /items") || !agentDocs.includes("protected_list")) {
  results.push(["app.js copy AI instructions list parity", "FAIL", "missing GET /items, PATCH/DELETE /lists/{id}, or protected_list"]);
} else results.push(["app.js copy AI instructions list parity", "PASS", ""]);
const findMig = join(repo, "supabase/migrations/20261211120000_list_hub_find_webhooks.sql");
try {
  const mig = readFileSync(findMig, "utf8");
  if (!/agent_webhooks/.test(mig) || !/webhook_deliveries/.test(mig) || !/lh_set_agent_webhook/.test(mig) || !/webhook_sweep_kick/.test(mig)) {
    results.push(["20261211120000 find webhooks migration", "FAIL", "missing tables, RPCs, or webhook_sweep_kick"]);
  } else results.push(["20261211120000 find webhooks migration", "PASS", ""]);
} catch {
  results.push(["20261211120000 find webhooks migration", "FAIL", "file missing"]);
}
const findSheet = appSrc.slice(appSrc.indexOf("function openFindOptions"), appSrc.indexOf("function f(t, n)"));
if (/Shopping Buddy/i.test(findSheet) || /Ask Shopping Buddy/.test(appSrc)) {
  results.push(["app.js find-request copy is agent-neutral", "FAIL", "hardcoded Shopping Buddy in find-request UI"]);
} else results.push(["app.js find-request copy is agent-neutral", "PASS", ""]);
if (!/DELETE \/lists\/\{id\}/.test(snip) || !/protected_list/.test(snip) || /You cannot delete or rename lists or groups/.test(snip)) {
  results.push(["app.js copy AI instructions list delete", "FAIL", "must document DELETE /lists/{id} and protected_list, and no longer forbid all list deletes"]);
} else results.push(["app.js copy AI instructions list delete", "PASS", ""]);
if (!/DELETE \/lists\/\{id\} first \(no confirm\)/.test(snip) || !/DELETE \/lists\/\{id\}\?confirm=true/.test(snip) || !agentDocs.includes("DELETE /lists/{id}") || !/preview of the list and its item count/.test(agentDocs)) {
  results.push(["app.js copy AI instructions list delete confirm", "FAIL", "must tell agents to preview DELETE /lists/{id} then ?confirm=true"]);
} else results.push(["app.js copy AI instructions list delete confirm", "PASS", ""]);
if (/unapplied on production/i.test(handoff) || /unapplied on production/i.test(agentDocs) || /Do not apply `20261211120000`/.test(handoff)) {
  results.push(["docs 11120000 is live", "FAIL", "HANDOFF or AGENT_API still says 20261211120000 is unapplied"]);
} else if (!/20261211120000_list_hub_find_webhooks\.sql` \(applied and live\)/.test(handoff) || !agentDocs.includes("20261211120000_list_hub_find_webhooks.sql") || !/\*\*applied and live\*\*/.test(agentDocs)) {
  results.push(["docs 11120000 is live", "FAIL", "HANDOFF and AGENT_API must say 20261211120000 is applied and live"]);
} else results.push(["docs 11120000 is live", "PASS", ""]);
if (!/refuse right away/.test(snip) || !/find the cheapest price/.test(snip) || !/POST \/items\/\{id\}\/find-request/.test(snip) || !/move milk to Costco run/.test(snip) || !/existing: true/.test(snip) || !/Stops on the first error/.test(snip) || !/skip the write/.test(snip) || !agentDocs.includes("refuse right away")) {
  results.push(["app.js copy AI instructions eval recipes", "FAIL", "missing built-in refuse, find-request recipe, move recipe, POST /stores existing:true, batch first-error, or skip-the-write"]);
} else results.push(["app.js copy AI instructions eval recipes", "PASS", ""]);
if (!/duplicate_store/.test(snip) || !agentDocs.includes("duplicate_store")) {
  results.push(["docs duplicate_store", "FAIL", "copy instructions or AGENT_API missing duplicate_store"]);
} else results.push(["docs duplicate_store", "PASS", ""]);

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
