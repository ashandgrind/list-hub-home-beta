#!/usr/bin/env node
// Idempotent List Hub data move: export from a source Postgres, import into a dest.
// Never points at a project by default. Pass postgres URIs.
//
//   SOURCE_DATABASE_URL=... node scripts/move-list-hub.mjs export --out ./move-data
//   DEST_DATABASE_URL=...   node scripts/move-list-hub.mjs import --in ./move-data --dry-run
//   DEST_DATABASE_URL=...   node scripts/move-list-hub.mjs import --in ./move-data
//   SOURCE_DATABASE_URL=... DEST_DATABASE_URL=... node scripts/move-list-hub.mjs verify
//
// See docs/HANDOFF.md.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const TABLES = [
  "groups",
  "admins",
  "app_settings",
  "user_state",
  "members",
  "areas",
  "lists",
  "stores",
  "store_aisle_orders",
  "agent_tokens",
  "embed_tokens",
  "group_invites",
  "category_cache",
  "item_prefs",
  "items",
  "item_removals",
  "finds",
  "find_requests",
  "trips",
  "trip_items",
  "recents",
  "purchases",
  "repurchase_overrides",
];

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
function flag(name) {
  return process.argv.includes(name);
}

function psql(url, extra, input) {
  const args = ["-X", "-q", "--set=client_min_messages=warning", "-v", "ON_ERROR_STOP=1", url, ...extra];
  const r = spawnSync("psql", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || "psql failed").trim().split("\n").slice(-8).join("\n"));
  return (r.stdout || "").trim();
}

function sql(url, q) {
  return psql(url, ["-At", "-c", q]);
}

function tableExists(url, schema, table) {
  return sql(url, `select count(*) from information_schema.tables where table_schema='${schema}' and table_name='${table}'`) === "1";
}

function columns(url, schema, table) {
  if (!tableExists(url, schema, table)) return [];
  return sql(url, `select column_name from information_schema.columns where table_schema='${schema}' and table_name='${table}' order by ordinal_position`).split("\n").filter(Boolean);
}

function count(url, schema, table) {
  if (!tableExists(url, schema, table)) return null;
  return Number(sql(url, `select count(*) from ${schema}.${table}`));
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, "\"\"")}"`;
}

function exportTable(url, schema, table, where, outFile) {
  const cols = columns(url, schema, table);
  if (!cols.length) return { table: `${schema}.${table}`, rows: 0, skipped: "missing" };
  const list = cols.map(quoteIdent).join(", ");
  const n = Number(sql(url, `select count(*) from ${schema}.${table} ${where || ""}`));
  const csv = psql(url, ["-c", `COPY (SELECT ${list} FROM ${schema}.${table} ${where || ""}) TO STDOUT WITH (FORMAT csv, HEADER true)`]);
  writeFileSync(outFile, csv ? csv + "\n" : cols.join(",") + "\n");
  writeFileSync(outFile.replace(/\.csv$/, ".cols.json"), JSON.stringify(cols));
  return { table: `${schema}.${table}`, rows: n };
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", i = 0, inQ = false;
  const s = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  while (i <= s.length) {
    const ch = s[i];
    if (inQ) {
      if (ch === "\"" && s[i + 1] === "\"") { field += "\""; i += 2; continue; }
      if (ch === "\"") { inQ = false; i++; continue; }
      if (ch == null) break;
      field += ch; i++; continue;
    }
    if (ch === "\"") { inQ = true; i++; continue; }
    if (ch === "," ) { row.push(field); field = ""; i++; continue; }
    if (ch === "\n" || ch == null) {
      if (ch == null && !field && !row.length) break;
      row.push(field); rows.push(row); row = []; field = ""; i++; continue;
    }
    field += ch; i++;
  }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""));
}

function csvEscape(v) {
  const t = v == null ? "" : String(v);
  if (/[",\n]/.test(t)) return `"${t.replace(/"/g, "\"\"")}"`;
  return t;
}

function importTable(url, schema, table, inFile, dryRun) {
  if (!existsSync(inFile)) return { table: `${schema}.${table}`, rows: 0, skipped: "no file" };
  const destCols = columns(url, schema, table);
  if (!destCols.length) return { table: `${schema}.${table}`, rows: 0, skipped: "dest missing" };
  const srcCols = JSON.parse(readFileSync(inFile.replace(/\.csv$/, ".cols.json"), "utf8"));
  const cols = srcCols.filter((c) => destCols.includes(c));
  if (!cols.length) return { table: `${schema}.${table}`, rows: 0, skipped: "no common columns" };
  const parsed = parseCsv(readFileSync(inFile, "utf8"));
  const header = parsed[0] || [];
  const idx = cols.map((c) => header.indexOf(c));
  const dataRows = parsed.slice(1);
  if (dryRun) return { table: `${schema}.${table}`, rows: dataRows.length, dryRun: true };
  const body = [cols.join(",")].concat(dataRows.map((r) => idx.map((i) => csvEscape(i >= 0 ? r[i] : "")).join(","))).join("\n") + "\n";
  const tmp = `_lh_in_${table.replace(/[^a-z0-9]/gi, "_")}`;
  const colSql = cols.map(quoteIdent).join(", ");
  const csvPath = inFile.replace(/\.csv$/, `.load.csv`);
  const sqlPath = inFile.replace(/\.csv$/, `.load.sql`);
  writeFileSync(csvPath, body);
  writeFileSync(sqlPath, [
    "SET session_replication_role = replica;",
    `CREATE TEMP TABLE ${tmp} (LIKE ${schema}.${table} INCLUDING DEFAULTS);`,
    `\\copy ${tmp} (${colSql}) FROM '${csvPath.replace(/'/g, "''")}' WITH (FORMAT csv, HEADER true)`,
    `INSERT INTO ${schema}.${table} (${colSql}) SELECT ${colSql} FROM ${tmp} ON CONFLICT DO NOTHING;`,
    "SET session_replication_role = origin;",
  ].join("\n"));
  const before = count(url, schema, table) || 0;
  psql(url, ["-f", sqlPath]);
  const after = count(url, schema, table) || 0;
  return { table: `${schema}.${table}`, rows: after - before, read: dataRows.length };
}

function cmd() {
  const argv = process.argv.slice(2);
  return argv.find((a) => !a.startsWith("-")) || "";
}

function sourceUrl() {
  const u = process.env.SOURCE_DATABASE_URL || arg("--source");
  if (!u) throw new Error("Set SOURCE_DATABASE_URL or --source");
  return u;
}
function destUrl() {
  const u = process.env.DEST_DATABASE_URL || arg("--dest");
  if (!u) throw new Error("Set DEST_DATABASE_URL or --dest");
  return u;
}

function exportAll() {
  const url = sourceUrl();
  const out = resolve(arg("--out", "move-data"));
  mkdirSync(out, { recursive: true });
  const report = [];
  const authWhere = `WHERE id IN (SELECT user_id FROM list_hub.members WHERE user_id IS NOT NULL)
     OR lower(coalesce(email, '')) IN (SELECT lower(email) FROM list_hub.members)`;
  if (tableExists(url, "auth", "users")) {
    report.push(exportTable(url, "auth", "users", authWhere, join(out, "auth_users.csv")));
  }
  if (tableExists(url, "auth", "identities")) {
    const identWhere = `WHERE user_id IN (SELECT id FROM auth.users ${authWhere})`;
    report.push(exportTable(url, "auth", "identities", identWhere, join(out, "auth_identities.csv")));
  }
  for (const t of TABLES) {
    if (!tableExists(url, "list_hub", t)) {
      report.push({ table: `list_hub.${t}`, rows: 0, skipped: "missing" });
      continue;
    }
    report.push(exportTable(url, "list_hub", t, "", join(out, `list_hub_${t}.csv`)));
  }
  writeFileSync(join(out, "manifest.json"), JSON.stringify({ exported_at: new Date().toISOString(), report }, null, 2));
  console.log(JSON.stringify({ ok: true, out, report }, null, 2));
}

function importAll() {
  const url = destUrl();
  const dir = resolve(arg("--in", "move-data"));
  const dryRun = flag("--dry-run") || flag("--dryrun");
  if (!existsSync(join(dir, "manifest.json"))) throw new Error(`no manifest in ${dir}; run export first`);
  const report = [];
  if (existsSync(join(dir, "auth_users.csv"))) report.push(importTable(url, "auth", "users", join(dir, "auth_users.csv"), dryRun));
  if (existsSync(join(dir, "auth_identities.csv"))) report.push(importTable(url, "auth", "identities", join(dir, "auth_identities.csv"), dryRun));
  for (const t of TABLES) {
    report.push(importTable(url, "list_hub", t, join(dir, `list_hub_${t}.csv`), dryRun));
  }
  console.log(JSON.stringify({ ok: true, dryRun, report }, null, 2));
}

function verify() {
  const src = sourceUrl();
  const dest = destUrl();
  const rows = [];
  let mismatch = 0;
  function check(schema, table, where) {
    const a = tableExists(src, schema, table)
      ? Number(sql(src, `select count(*) from ${schema}.${table} ${where || ""}`))
      : null;
    const b = tableExists(dest, schema, table)
      ? Number(sql(dest, `select count(*) from ${schema}.${table} ${where || ""}`))
      : null;
    const ok = a === b;
    if (!ok) mismatch++;
    rows.push({ table: `${schema}.${table}`, source: a, dest: b, ok });
  }
  const authWhere = `WHERE id IN (SELECT user_id FROM list_hub.members WHERE user_id IS NOT NULL)
     OR lower(coalesce(email, '')) IN (SELECT lower(email) FROM list_hub.members)`;
  check("auth", "users", authWhere);
  for (const t of TABLES) check("list_hub", t);
  console.log(JSON.stringify({ ok: mismatch === 0, mismatch, rows }, null, 2));
  if (mismatch) process.exit(1);
}

const c = cmd();
try {
  if (c === "export") exportAll();
  else if (c === "import") importAll();
  else if (c === "verify") verify();
  else {
    console.error("Usage: node scripts/move-list-hub.mjs export|import|verify");
    process.exit(2);
  }
} catch (err) {
  console.error(String(err.message || err));
  process.exit(1);
}
