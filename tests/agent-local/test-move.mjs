// Data-move script against two throwaway local databases. Never production.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startStack, repoMigrations } from "./stack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const pg = {
  ...process.env,
  PGHOST: process.env.PGHOST || "localhost",
  PGUSER: process.env.PGUSER || "postgres",
  PGPASSWORD: process.env.PGPASSWORD || "postgres",
};
function psql(db, args) {
  return execFileSync("psql", ["-X", "-q", "--set=client_min_messages=warning", "-v", "ON_ERROR_STOP=1", "-d", db, ...args], { env: pg, encoding: "utf8" });
}
function uri(db) {
  const host = pg.PGHOST;
  const user = pg.PGUSER;
  const pass = pg.PGPASSWORD;
  return `postgres://${user}:${pass}@${host}:5432/${db}`;
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, "PASS", ""]); }
  catch (err) { results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const s = await startStack({ port: 54610 });
const dest = `lh_move_dest_${process.pid}_${Date.now() % 100000}`;
const out = mkdtempSync(join(tmpdir(), "lh-move-"));
try {
  psql("postgres", ["-c", `CREATE DATABASE ${dest}`]);
  psql(dest, ["-f", join(here, "supabase-stub.sql")]);
  for (const f of repoMigrations()) psql(dest, ["-f", f]);
  psql(dest, ["-f", join(here, "grants.sql")]);

  const srcUri = uri(s.db);
  const destUri = uri(dest);
  const run = (args) => execFileSync("node", [join(repo, "scripts/move-list-hub.mjs"), ...args], {
    env: { ...process.env, SOURCE_DATABASE_URL: srcUri, DEST_DATABASE_URL: destUri },
    encoding: "utf8",
  });

  await check("from-scratch dest is empty before import", () => {
    const n = psql(dest, ["-At", "-c", "select count(*) from list_hub.groups"]).trim();
    assert(n === "0", `dest groups ${n}`);
  });

  await check("export writes a manifest with source row counts", () => {
    const outText = run(["export", "--out", out]);
    const j = JSON.parse(outText);
    assert(j.ok, outText.slice(0, 200));
    const groups = j.report.find((r) => r.table === "list_hub.groups");
    assert(groups && groups.rows >= 1, `groups ${JSON.stringify(groups)}`);
    const items = j.report.find((r) => r.table === "list_hub.items");
    assert(items && items.rows >= 1, `items ${JSON.stringify(items)}`);
  });

  await check("dry-run does not write dest rows", () => {
    run(["import", "--in", out, "--dry-run"]);
    const n = psql(dest, ["-At", "-c", "select count(*) from list_hub.groups"]).trim();
    assert(n === "0", `dry-run wrote groups ${n}`);
  });

  await check("import copies groups, members, items, agent tokens", () => {
    const outText = run(["import", "--in", out]);
    const j = JSON.parse(outText);
    assert(j.ok && !j.dryRun, outText.slice(0, 200));
    const srcG = s.sql("select count(*) from list_hub.groups");
    const destG = psql(dest, ["-At", "-c", "select count(*) from list_hub.groups"]).trim();
    assert(srcG === destG, `groups ${srcG} vs ${destG}`);
    const srcI = s.sql("select count(*) from list_hub.items");
    const destI = psql(dest, ["-At", "-c", "select count(*) from list_hub.items"]).trim();
    assert(srcI === destI, `items ${srcI} vs ${destI}`);
    const srcT = s.sql("select count(*) from list_hub.agent_tokens");
    const destT = psql(dest, ["-At", "-c", "select count(*) from list_hub.agent_tokens"]).trim();
    assert(srcT === destT, `tokens ${srcT} vs ${destT}`);
    const srcM = s.sql("select count(*) from list_hub.members");
    const destM = psql(dest, ["-At", "-c", "select count(*) from list_hub.members"]).trim();
    assert(srcM === destM, `members ${srcM} vs ${destM}`);
  });

  await check("re-import is idempotent (same row counts)", () => {
    run(["import", "--in", out]);
    const srcG = s.sql("select count(*) from list_hub.groups");
    const destG = psql(dest, ["-At", "-c", "select count(*) from list_hub.groups"]).trim();
    assert(srcG === destG, `groups after reimport ${srcG} vs ${destG}`);
  });

  await check("verify command matches source and dest counts", () => {
    const outText = run(["verify"]);
    const j = JSON.parse(outText);
    assert(j.ok, outText.slice(0, 300));
  });
} finally {
  await s.stop();
  try { psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${dest} WITH (FORCE)`]); } catch {}
  rmSync(out, { recursive: true, force: true });
}

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
