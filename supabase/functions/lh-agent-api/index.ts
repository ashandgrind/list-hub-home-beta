// lh-agent-api: group list/wishlist for AI agents (Grok, ChatGPT, Claude, ...).
// Auth: Authorization: Bearer lh_...  (verify_jwt MUST be OFF)
// Deploy: supabase functions deploy lh-agent-api --no-verify-jwt
// Secrets: auto-injected SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
// Optional: LISTHUB_API_BASE, KROGER_CLIENT_ID, KROGER_CLIENT_SECRET (KROGER_API_BASE for tests).
import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { extraDiscoveryEndpoints, handleParity, mergeOpenApiPaths, parseItemExtras, uniqueEndpoints } from "./parity.ts";
import { deliverPending } from "./webhooks.ts";

const RATE_LIMIT = Math.max(1, Number(Deno.env.get("LISTHUB_RATE_LIMIT") || 60) || 60);
const RATE_WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();

const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
// PostgREST exposes `public` only on this project, so read list_hub tables through
// the public lh_* views (lh_items, lh_lists, lh_stores, lh_agent_tokens).
const hub = { from: (table: string) => svc.from(`lh_${table}`) };

function corsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin === "null" ? "*" : origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-list-hub-sweep",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "Retry-After",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(req: Request, status: number, body: unknown, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

function text(req: Request, status: number, body: string, type: string) {
  return new Response(body, {
    status,
    headers: { ...corsHeaders(req), "Content-Type": type },
  });
}

function clientIp(req: Request) {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "";
}

function rateLimitRetryAfter(key: string) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 2000) {
    for (const [k, arr] of hits) {
      if (!arr.length || now - arr[arr.length - 1] > RATE_WINDOW_MS) hits.delete(k);
    }
  }
  if (recent.length <= RATE_LIMIT) return 0;
  return Math.max(1, Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000));
}

function rateLimitedResponse(req: Request, retryAfter: number, who: "ip" | "token") {
  const message = who === "token"
    ? `Too many requests for this token. Limit is ${RATE_LIMIT} per minute. Retry after ${retryAfter}s.`
    : `Too many requests. Limit is ${RATE_LIMIT} per minute per IP and per token. Retry after ${retryAfter}s.`;
  return json(req, 429, { error: "rate_limited", message, limit: RATE_LIMIT, retry_after: retryAfter }, { "Retry-After": String(retryAfter) });
}

async function sha256Hex(value: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function groupIdOf(row: { group_id?: string | null; household_id?: string | null } | null | undefined) {
  return String((row && (row.group_id || row.household_id)) || "");
}

const KROGER_API_BASE = (Deno.env.get("KROGER_API_BASE") || "https://api.kroger.com").replace(/\/+$/, "");
const KROGER_CLIENT_ID = Deno.env.get("KROGER_CLIENT_ID") || "";
const KROGER_CLIENT_SECRET = Deno.env.get("KROGER_CLIENT_SECRET") || "";

function krogerCredsConfigured() {
  return Boolean(KROGER_CLIENT_ID && KROGER_CLIENT_SECRET);
}

type KrogerAisle = {
  description: string | null;
  number: string | null;
  sequenceNumber: number | null;
  locationId: string;
  source: "kroger";
  fetched_at: string;
};

type KrogerSetup = {
  enabled: boolean;
  location_id: string | null;
  credentials_configured: boolean;
};

let krogerAccess: { token: string; expiresAt: number } | null = null;
const krogerProductCache = new Map<string, { body: unknown; expiresAt: number }>();

function cacheTtlMs(res: Response, fallbackMs = 60_000) {
  const cc = res.headers.get("cache-control") || "";
  const m = /max-age=(\d+)/i.exec(cc);
  if (m) return Math.min(Number(m[1]) * 1000, 15 * 60_000);
  return fallbackMs;
}

async function krogerAccessToken(): Promise<string | null> {
  if (!krogerCredsConfigured()) return null;
  if (krogerAccess && krogerAccess.expiresAt > Date.now() + 5000) return krogerAccess.token;
  const basic = btoa(`${KROGER_CLIENT_ID}:${KROGER_CLIENT_SECRET}`);
  const res = await fetch(`${KROGER_API_BASE}/v1/connect/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: "grant_type=client_credentials&scope=product.compact",
  });
  if (!res.ok) {
    console.error("lh-agent-api kroger token", res.status);
    return null;
  }
  const data = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number };
  if (!data.access_token) return null;
  krogerAccess = {
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 1800) * 1000,
  };
  return krogerAccess.token;
}

async function krogerSearchProduct(term: string, locationId: string): Promise<unknown> {
  const key = `${locationId}|${term.trim().toLowerCase()}`;
  const hit = krogerProductCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.body;
  const token = await krogerAccessToken();
  if (!token) return null;
  const url = `${KROGER_API_BASE}/v1/products?filter.term=${encodeURIComponent(term)}&filter.locationId=${encodeURIComponent(locationId)}&filter.limit=1`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  const ttl = cacheTtlMs(res);
  if (!res.ok) {
    krogerProductCache.set(key, { body: null, expiresAt: Date.now() + Math.min(ttl, 30_000) });
    return null;
  }
  const body = await res.json().catch(() => null);
  krogerProductCache.set(key, { body, expiresAt: Date.now() + ttl });
  return body;
}

function aisleFromKrogerProduct(body: unknown, locationId: string): KrogerAisle | null {
  const data = body && typeof body === "object" ? (body as { data?: unknown[] }).data : null;
  const item = Array.isArray(data) ? data[0] as Record<string, unknown> | undefined : undefined;
  const locs = item && Array.isArray(item.aisleLocations) ? item.aisleLocations as Record<string, unknown>[] : [];
  const loc = locs[0];
  if (!loc) return null;
  const seq = loc.sequenceNumber;
  return {
    description: loc.description != null ? String(loc.description) : null,
    number: loc.number != null ? String(loc.number) : null,
    sequenceNumber: seq == null || seq === "" ? null : Number(seq),
    locationId,
    source: "kroger",
    fetched_at: new Date().toISOString(),
  };
}

async function loadKrogerSetup(groupId: string): Promise<KrogerSetup> {
  const creds = krogerCredsConfigured();
  let loc: string | null = null;
  let { data, error } = await hub.from("groups").select("id, kroger_location_id").eq("id", groupId).maybeSingle();
  if (error && /kroger_location_id|schema cache|does not exist/i.test(error.message || "")) {
    ({ data, error } = await hub.from("households").select("id").eq("id", groupId).maybeSingle());
  } else if (error) {
    ({ data, error } = await hub.from("households").select("id, kroger_location_id").eq("id", groupId).maybeSingle());
  }
  if (!error && data) loc = data.kroger_location_id ? String(data.kroger_location_id).trim() || null : null;
  return { enabled: Boolean(loc), location_id: loc, credentials_configured: creds };
}

async function attachKrogerAisles<T extends { name: string; aisle?: KrogerAisle | null }>(
  groupId: string,
  items: T[],
): Promise<{ items: T[]; kroger_aisles: KrogerSetup }> {
  const setup = await loadKrogerSetup(groupId);
  if (!setup.enabled || !setup.location_id || !setup.credentials_configured) {
    return {
      items: items.map((row) => ({ ...row, aisle: row.aisle === undefined ? null : row.aisle })),
      kroger_aisles: setup,
    };
  }
  const unique = [...new Set(items.map((row) => row.name.trim()).filter(Boolean))];
  const found = new Map<string, KrogerAisle | null>();
  const concurrency = 4;
  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    const got = await Promise.all(batch.map(async (name) => {
      const body = await krogerSearchProduct(name, setup.location_id as string);
      return [name, aisleFromKrogerProduct(body, setup.location_id as string)] as const;
    }));
    for (const [name, aisle] of got) found.set(name, aisle);
  }
  return {
    items: items.map((row) => ({ ...row, aisle: found.get(row.name.trim()) || null })),
    kroger_aisles: setup,
  };
}

function bearerToken(req: Request) {
  const raw = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  return raw.replace(/^Bearer\s+/i, "").trim();
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const n = Math.max(ba.length, bb.length, 1);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < n; i++) {
    diff |= (i < ba.length ? ba[i] : 0) ^ (i < bb.length ? bb[i] : 0);
  }
  return diff === 0;
}

function isServiceRoleBearer(raw: string | null): boolean {
  if (!raw) return false;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!key) return false;
  return timingSafeEqualString(raw, key);
}

function routePath(req: Request) {
  const url = new URL(req.url);
  let path = url.pathname.replace(/\/+$/, "") || "/";
  const marker = "/lh-agent-api";
  const idx = path.lastIndexOf(marker);
  if (idx >= 0) path = path.slice(idx + marker.length) || "/";
  if (!path.startsWith("/")) path = "/" + path;
  return { url, path };
}

function apiBase(_req: Request) {
  const explicit = (Deno.env.get("LISTHUB_API_BASE") || "").replace(/\/$/, "");
  if (explicit) return explicit;
  const origin = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
  if (origin) return `${origin}/functions/v1/lh-agent-api`;
  return "/functions/v1/lh-agent-api";
}

type AgentToken = {
  id: string;
  group_id: string;
  household_id: string;
  name: string;
  label: string;
  capability: "read" | "write";
  list_id: string | null;
};

function tokenCanWrite(token: AgentToken) {
  return token.capability === "write";
}

const MAX_NAME = 200;
const MAX_QTY = 60;
const MAX_NOTE = 240;

function tokenLabel(row: { name: string; label?: string | null }) {
  const label = String(row.label || "").trim();
  return label || row.name;
}

async function authAgent(req: Request): Promise<{ token: AgentToken } | { error: Response }> {
  const raw = bearerToken(req);
  if (!raw || !raw.startsWith("lh_")) {
    return { error: json(req, 401, { error: "unauthorized", message: "Send Authorization: Bearer lh_… (create a token in List Hub → Menu → AI agents)." }) };
  }
  const hash = await sha256Hex(raw);
  let { data, error } = await hub
    .from("agent_tokens")
    .select("id, group_id, household_id, name, label, revoked_at, capability, list_id")
    .eq("token_hash", hash)
    .maybeSingle();
  if (error && /group_id/i.test(error.message || "")) {
    ({ data, error } = await hub
      .from("agent_tokens")
      .select("id, household_id, name, label, revoked_at, capability, list_id")
      .eq("token_hash", hash)
      .maybeSingle());
  }
  if (error && /capability|list_id/i.test(error.message || "")) {
    // Scope migration not applied yet: group-wide write, like existing tokens.
    ({ data, error } = await hub
      .from("agent_tokens")
      .select("id, group_id, household_id, name, label, revoked_at")
      .eq("token_hash", hash)
      .maybeSingle());
  }
  if (error && /label/i.test(error.message || "")) {
    // Token-label migration not applied yet: fall back to the token name.
    ({ data, error } = await hub
      .from("agent_tokens")
      .select("id, group_id, household_id, name, revoked_at")
      .eq("token_hash", hash)
      .maybeSingle());
  }
  if (error) {
    console.error("lh-agent-api token lookup", error.message);
    return { error: json(req, 500, { error: "lookup_failed", message: "Could not check that token." }) };
  }
  if (!data || data.revoked_at) {
    return { error: json(req, 401, { error: "unauthorized", message: "Unknown or revoked agent token." }) };
  }
  hub.from("agent_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id).then(() => {}, () => {});
  const cap = data.capability === "read" ? "read" : "write";
  const gid = groupIdOf(data);
  return {
    token: {
      id: data.id,
      group_id: gid,
      household_id: gid,
      name: data.name,
      label: tokenLabel(data),
      capability: cap,
      list_id: data.list_id || null,
    },
  };
}

type ItemRow = {
  id: string;
  name: string;
  qty: string | null;
  notes: string | null;
  category: string | null;
  subsection: string | null;
  preferred_store_id: string | null;
  status: string;
  agent_state: string | null;
  agent_note: string | null;
  store_name: string | null;
};

function exportItem(row: ItemRow) {
  return {
    id: row.id,
    name: row.name,
    quantity: row.qty || null,
    note: row.notes || row.agent_note || null,
    section: row.category || null,
    subsection: row.subsection || null,
    preferred_store: row.store_name || null,
    agent_state: row.agent_state || null,
    status: row.status || null,
  };
}

function storeKey(name: string | null) {
  return name && name.trim() ? name.trim() : "Any store";
}

function sortExportItems(rows: ReturnType<typeof exportItem>[]) {
  const sectionOrder = [
    "Food",
    "Household",
    "Personal care",
    "Personal Care",
    "Health",
    "Pets",
    "Electronics",
    "Outdoor & Sports",
    "Clothing",
    "Auto",
    "Hardware",
    "Baby",
    "Other",
  ];
  const subOrder: Record<string, string[]> = {
    Food: ["Produce", "Meat & Seafood", "Deli", "Dairy & Eggs", "Bakery & Bread", "Breakfast & Cereal", "Pantry", "Snacks", "Beverages", "Frozen"],
    Household: ["Cleaning", "Paper & Plastic", "Laundry", "Kitchen", "Home & Garden", "Tools & Hardware"],
    "Personal Care": ["Health & Medicine", "Hygiene", "Beauty", "Baby"],
    "Personal care": ["Health & Medicine", "Hygiene", "Beauty", "Baby"],
    Electronics: ["Computers", "Accessories & Cables", "Audio & Video", "Smart Home"],
  };
  const si = (s: string | null) => {
    const i = sectionOrder.indexOf(s || "");
    return i < 0 ? 99 : i;
  };
  const subi = (section: string | null, sub: string | null) => {
    const list = subOrder[section || ""] || [];
    const i = list.indexOf(sub || "");
    return i < 0 ? 99 : i;
  };
  return rows.slice().sort((a, b) => {
    const sa = storeKey(a.preferred_store);
    const sb = storeKey(b.preferred_store);
    if (sa === "Any store" && sb !== "Any store") return 1;
    if (sb === "Any store" && sa !== "Any store") return -1;
    if (sa !== sb) return sa.localeCompare(sb);
    const sec = si(a.section) - si(b.section);
    if (sec) return sec;
    const sub = subi(a.section, a.subsection) - subi(b.section, b.subsection);
    if (sub) return sub;
    return a.name.localeCompare(b.name);
  });
}

function listKindMatches(listKind: string, filter: string) {
  const lk = String(listKind || "").toLowerCase();
  const f = String(filter || "").toLowerCase();
  if (f === "needs" || f === "grocery") return lk === "needs" || lk === "grocery";
  return lk === f;
}

function toMarkdown(kindLabel: string, rows: ReturnType<typeof exportItem>[]) {
  const items = sortExportItems(rows);
  const lines = [`# List Hub - ${kindLabel}`, ""];
  if (!items.length) {
    lines.push("_Nothing open._", "");
    return lines.join("\n");
  }
  let store = "";
  let section = "";
  let subsection = "";
  for (const item of items) {
    const nextStore = storeKey(item.preferred_store);
    if (nextStore !== store) {
      store = nextStore;
      section = "";
      subsection = "";
      lines.push(`## ${store}`, "");
    }
    const nextSection = item.section || "Other";
    if (nextSection !== section) {
      section = nextSection;
      subsection = "";
      lines.push(`### ${section}`, "");
    }
    const nextSub = item.subsection || "";
    if (nextSub && nextSub !== subsection) {
      subsection = nextSub;
      lines.push(`#### ${subsection}`, "");
    }
    const qtyNote = [item.quantity, item.note].filter(Boolean).join(" · ");
    const state = item.agent_state ? ` (${item.agent_state.replace("_", " ")})` : "";
    const checked = item.status === "checked" || item.status === "bought" || item.status === "have";
    lines.push(`- [${checked ? "x" : " "}] ${item.name}${qtyNote ? ` - ${qtyNote}` : ""}${state}  \`${item.id}\``);
  }
  lines.push("");
  return lines.join("\n");
}

function csvCell(value: unknown) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(rows: Array<ReturnType<typeof exportItem> & { list_id?: string | null; list_name?: string | null; list_kind?: string | null }>, withList = false) {
  const items = sortExportItems(rows);
  const header = ["id", "name", "quantity", "note", "section", "subsection", "preferred_store", "agent_state", "status"];
  if (withList) header.push("list_id", "list_name", "list_kind");
  const lines = [header.join(",")];
  for (const item of items) {
    const cols: unknown[] = [
      item.id,
      item.name,
      item.quantity,
      item.note,
      item.section,
      item.subsection,
      item.preferred_store,
      item.agent_state,
      item.status,
    ];
    if (withList) cols.push(item.list_id || "", item.list_name || "", item.list_kind || "");
    lines.push(cols.map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

function toAllMarkdown(rows: Array<ReturnType<typeof exportItem> & { list_id?: string | null; list_name?: string | null }>) {
  const lines = ["# List Hub - All", ""];
  if (!rows.length) {
    lines.push("_Nothing open._", "");
    return lines.join("\n");
  }
  const groups: { name: string; items: typeof rows }[] = [];
  const byList = new Map<string, { name: string; items: typeof rows }>();
  for (const item of rows) {
    const key = String(item.list_id || item.list_name || "");
    let g = byList.get(key);
    if (!g) {
      g = { name: item.list_name || "List", items: [] };
      byList.set(key, g);
      groups.push(g);
    }
    g.items.push(item);
  }
  for (const g of groups) {
    lines.push(`## ${g.name}`, "");
    const md = toMarkdown(g.name, g.items).replace(/^# List Hub - [^\n]*\n+/, "").replace(/\n+$/, "");
    if (md) lines.push(md, "");
  }
  return lines.join("\n");
}

const DEFAULT_AISLES = [
  "Produce",
  "Meat & Seafood",
  "Deli",
  "Dairy & Eggs",
  "Bakery & Bread",
  "Breakfast & Cereal",
  "Pantry",
  "Snacks",
  "Beverages",
  "Frozen",
  "Cleaning",
  "Paper & Plastic",
  "Laundry",
  "Kitchen",
  "Home & Garden",
  "Tools & Hardware",
  "Health & Medicine",
  "Hygiene",
  "Beauty",
  "Baby",
  "Pets",
  "Electronics",
  "Computers",
  "Accessories & Cables",
  "Audio & Video",
  "Smart Home",
  "Outdoor & Sports",
  "Clothing",
  "Auto",
  "Other",
];

function aisleIndex(order: string[], item: ReturnType<typeof exportItem>) {
  const sub = (item.subsection || "").trim().toLowerCase();
  const sec = (item.section || "").trim().toLowerCase();
  const combo = sec && sub ? `${sec} / ${sub}` : "";
  const lower = order.map((a) => a.trim().toLowerCase());
  if (sub) {
    const i = lower.indexOf(sub);
    if (i >= 0) return i;
  }
  if (combo) {
    const i = lower.indexOf(combo);
    if (i >= 0) return i;
  }
  if (sec) {
    const i = lower.indexOf(sec);
    if (i >= 0) return i;
  }
  return 1000 + DEFAULT_AISLES.findIndex((a) => a.toLowerCase() === (sub || sec));
}

function orderForStore(rows: ReturnType<typeof exportItem>[], custom: string[] | null) {
  const order = custom && custom.length ? custom : DEFAULT_AISLES;
  return rows.slice().sort((a, b) => {
    const ai = aisleIndex(order, a);
    const bi = aisleIndex(order, b);
    if (ai !== bi) return ai - bi;
    const sec = (a.section || "").localeCompare(b.section || "");
    if (sec) return sec;
    const sub = (a.subsection || "").localeCompare(b.subsection || "");
    if (sub) return sub;
    return a.name.localeCompare(b.name);
  });
}

function aisleLabel(item: ReturnType<typeof exportItem>, custom: string[] | null) {
  const order = custom && custom.length ? custom : DEFAULT_AISLES;
  const idx = aisleIndex(order, item);
  if (idx < order.length) return order[idx];
  return item.subsection || item.section || "Other";
}

function toStoreMarkdown(storeName: string, rows: ReturnType<typeof exportItem>[], custom: string[] | null) {
  const items = orderForStore(rows, custom);
  const lines = [`# ${storeName} list`, ""];
  if (!items.length) {
    lines.push("_Nothing to pick up at this store._", "");
    return lines.join("\n");
  }
  let aisle = "";
  for (const item of items) {
    const next = aisleLabel(item, custom);
    if (next !== aisle) {
      aisle = next;
      lines.push(`## ${aisle}`, "");
    }
    const qtyNote = [item.quantity, item.note].filter(Boolean).join(" · ");
    const state = item.agent_state ? ` (${item.agent_state.replace("_", " ")})` : "";
    lines.push(`- [ ] ${item.name}${qtyNote ? ` - ${qtyNote}` : ""}${state}  \`${item.id}\``);
  }
  lines.push("");
  return lines.join("\n");
}

function listVisibleToToken(token: AgentToken, list: { id: string; visibility?: string | null }) {
  if (token.list_id) return list.id === token.list_id;
  return String(list.visibility || "group").toLowerCase() === "group";
}

async function loadGroupLists(token: AgentToken) {
  let lists: any[] | null = null;
  let error: { message?: string } | null = null;
  ({ data: lists, error } = await hub
    .from("lists")
    .select("id, group_id, household_id, slug, name, kind, status, area_id, created_at, visibility, created_by")
    .eq("group_id", token.group_id)
    .neq("status", "archived"));
  if (error && /group_id/i.test(error.message || "")) {
    ({ data: lists, error } = await hub
      .from("lists")
      .select("id, household_id, slug, name, kind, status, area_id, created_at, visibility, created_by")
      .eq("household_id", token.household_id)
      .neq("status", "archived"));
  }
  if (error && /visibility|created_by/i.test(error.message || "")) {
    ({ data: lists, error } = await hub
      .from("lists")
      .select("id, group_id, household_id, slug, name, kind, status, area_id, created_at")
      .eq("group_id", token.group_id)
      .neq("status", "archived"));
    if (error && /group_id/i.test(error.message || "")) {
      ({ data: lists, error } = await hub
        .from("lists")
        .select("id, household_id, slug, name, kind, status, area_id, created_at")
        .eq("household_id", token.household_id)
        .neq("status", "archived"));
    }
  }
  if (error) throw error;
  return (lists || []).filter((row: { id: string; visibility?: string | null }) => listVisibleToToken(token, row));
}

async function loadOpenItems(token: AgentToken, wish: boolean, opts: { listId?: string | null; status?: string; kind?: string | null; allKinds?: boolean } = {}) {
  const lists = await loadGroupLists(token);
  let visible = opts.allKinds
    ? lists.slice()
    : lists.filter((row) => (wish ? row.kind === "wish" : row.kind !== "wish"));
  if (opts.kind) visible = visible.filter((row) => listKindMatches(row.kind, opts.kind as string));
  let listIds = visible.map((row) => row.id);
  if (opts.listId) {
    if (!listIds.includes(opts.listId)) return [];
    listIds = [opts.listId];
  }
  if (!listIds.length) return [];
  let q = hub
    .from("items")
    .select("id, name, qty, notes, category, subsection, preferred_store_id, status, discreet, barcode, target_price, preferred_source, product_links, agent_state, agent_note, list_id")
    .in("list_id", listIds)
    .order("created_at", { ascending: true });
  const st = (opts.status || "open").toLowerCase();
  if (st === "open" || st === "needed") q = q.eq("status", "needed");
  else if (st === "checked") q = q.in("status", ["checked", "bought"]);
  else if (st !== "all") q = q.eq("status", "needed");
  const { data: items, error: ie } = await q;
  if (ie) throw ie;
  const storeIds = [...new Set((items || []).map((row: { preferred_store_id: string | null }) => row.preferred_store_id).filter(Boolean))];
  let storeNames: Record<string, string> = {};
  if (storeIds.length) {
    const { data: stores } = await hub.from("stores").select("id, name").in("id", storeIds);
    storeNames = Object.fromEntries((stores || []).map((s: { id: string; name: string }) => [s.id, s.name]));
  }
  const listNames = Object.fromEntries(lists.map((l) => [l.id, l.name]));
  const listKinds = Object.fromEntries(lists.map((l) => [l.id, l.kind]));
  return (items || []).map((row: ItemRow & { list_id?: string }) => ({
    ...exportItem({
      ...row,
      store_name: row.preferred_store_id ? storeNames[row.preferred_store_id] || null : null,
    }),
    list_id: row.list_id || null,
    list_name: row.list_id ? listNames[row.list_id] || null : null,
    list_kind: row.list_id ? listKinds[row.list_id] || null : null,
  }));
}

function formatPayload(kind: "list" | "wishlist" | "all", format: string, rows: ReturnType<typeof exportItem>[], status = "open") {
  const label = kind === "wishlist" ? "Wishlist" : kind === "all" ? "All" : "List";
  if (format === "markdown" || format === "md") {
    const body = kind === "all" ? toAllMarkdown(rows) : toMarkdown(label, rows);
    return { kind: "text", body, type: "text/markdown; charset=utf-8" };
  }
  if (format === "csv") return { kind: "text", body: toCsv(rows, kind === "all"), type: "text/csv; charset=utf-8" };
  return {
    kind: "json",
    body: {
      kind,
      status,
      generated_at: new Date().toISOString(),
      count: rows.length,
      items: sortExportItems(rows),
    },
  };
}

async function resolveStore(groupId: string, store: string | null) {
  const q = String(store || "").trim();
  if (!q) return null;
  let { data: stores, error } = await hub.from("stores").select("id, name, slug").eq("group_id", groupId);
  if (error && /group_id/i.test(error.message || "")) {
    ({ data: stores } = await hub.from("stores").select("id, name, slug").eq("household_id", groupId));
  }
  const lower = q.toLowerCase();
  const hit = (stores || []).find(
    (s: { id: string; name: string; slug: string }) => s.id === q || s.name.toLowerCase() === lower || s.slug === lower,
  );
  return hit || null;
}

async function updateItemStatus(token: AgentToken, itemId: string, body: { status?: string; store?: string; note?: string }) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  const groupId = token.group_id;
  const status = String(body.status || "").trim().toLowerCase();
  if (!["in_cart", "bought", "unavailable"].includes(status)) {
    return { code: 400, body: { error: "bad_status", message: "status must be in_cart, bought, or unavailable." } };
  }
  const { data: item, error } = await hub
    .from("items")
    .select("id, list_id, name, status, preferred_store_id, notes, agent_state, agent_note")
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw error;
  if (!item) return { code: 404, body: { error: "not_found", message: "No item with that id." } };
  let { data: list } = await hub.from("lists").select("id, group_id, household_id, name, visibility").eq("id", item.list_id).maybeSingle();
  if (!list) {
    ({ data: list } = await hub.from("lists").select("id, household_id, name, visibility").eq("id", item.list_id).maybeSingle());
  }
  if (!list || groupIdOf(list) !== groupId) {
    return { code: 404, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  if (!listVisibleToToken(token, list)) {
    return { code: 404, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  let store: { id: string; name: string } | null = null;
  if (body.store != null && String(body.store).trim() !== "") {
    store = await resolveStore(groupId, body.store);
    if (!store) {
      const stores = await loadGroupStores(groupId);
      const names = stores.map((s: { name: string }) => s.name);
      return {
        code: 400,
        body: {
          error: "unknown_store",
          message: `No store named "${String(body.store).trim()}". Known stores: ${names.join(", ") || "none"}.`,
          stores: names,
        },
      };
    }
  }
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 240) : "";
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    updated_at: now,
    agent_note: note || item.agent_note || null,
    agent_by_token_id: token.id,
  };
  if (store) patch.preferred_store_id = store.id;
  if (status === "bought") {
    // Check-off: existing items_record_purchase trigger records the purchase.
    // agent_state is left as-is so a prior in_cart/unavailable mark is not wiped.
    patch.status = "checked";
    patch.bought_at = now;
  } else {
    patch.agent_state = status;
  }
  const { data: updated, error: ue } = await hub.from("items").update(patch).eq("id", itemId).select("id, list_id, name, status, preferred_store_id, agent_state, agent_note, qty, notes, category, subsection").maybeSingle();
  if (ue) throw ue;
  if (status === "bought") {
    // items_record_purchase writes created_by = 'system' for service-role updates.
    // Stamp the token label on the purchase row it just wrote.
    await hub
      .from("purchases")
      .update({ created_by: token.label })
      .eq("item_id", itemId)
      .eq("source", "checkoff")
      .eq("created_by", "system")
      .gte("purchased_at", new Date(Date.now() - 24 * 3600 * 1000).toISOString())
      .then(() => {}, (err: unknown) => console.error("lh-agent-api purchase stamp", String(err)));
  }
  const row = { ...(updated || item), store_name: store ? store.name : null };
  const exported = {
    ...exportItem(row),
    list_id: row.list_id || item.list_id || null,
    list_name: (list as { name?: string } | null)?.name || null,
  };
  return {
    code: 200,
    body: {
      ok: true,
      id: itemId,
      status,
      mapped_status: status === "bought" ? "checked" : item.status,
      agent_state: status === "bought" ? (updated?.agent_state ?? item.agent_state ?? null) : status,
      store: store ? store.name : null,
      by: token.label,
      item: exported,
    },
  };
}

function openApiSpec(req: Request) {
  const base = apiBase(req);
  const spec = {
    openapi: "3.1.0",
    info: {
      title: "List Hub Agent API",
      version: "1.14.0",
      description:
        "Household list API for AI agents. First action is GET /me. Tell the user first_run_brief, then wait until they pick. Read GET /lists and GET /items (or GET /list / GET /wishlist) before adding. Plan store trips with GET /store-list then POST /trips. Authenticate with an lh_ agent token. GET / returns tips and first_run_brief. Does not mint agent tokens or change passwords. household_id / household keys are deprecated aliases of group_id / group and will be removed in OpenAPI 2.0.",
    },
    servers: [{ url: base, description: "List Hub agent API" }],
    security: [{ AgentToken: [] }],
    tags: [{ name: "list" }, { name: "wishlist" }, { name: "items" }, { name: "stores" }, { name: "meta" }],
    paths: {
      "/": {
        get: {
          tags: ["meta"],
          summary: "API name, endpoints, helper tips, and first-run brief",
          description: "Requires a token. Returns name, docs, endpoints, tips, examples, and first_run_brief (what to tell the user after setup).",
          responses: {
            "200": { description: "Discovery" },
            "401": { $ref: "#/components/responses/Error" },
            "429": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/list": {
        get: {
          tags: ["list"],
          summary: "Open grocery list",
          description:
            "Grocery items from every grocery list this token can see. The app shows each list on its own switcher tab; pass list_id to read one. Default status=open (needed). status=checked is checked or bought; status=all is every status. Each JSON item includes list_id and list_name. Markdown is grouped by preferred store, then section, then subsection.",
          parameters: [
            {
              name: "format",
              in: "query",
              schema: { type: "string", enum: ["json", "markdown", "csv"], default: "json" },
            },
            {
              name: "status",
              in: "query",
              schema: { type: "string", enum: ["open", "checked", "all"], default: "open" },
            },
            {
              name: "list_id",
              in: "query",
              schema: { type: "string", format: "uuid" },
              description: "Optional. Limit to one grocery list this token can see.",
            },
          ],
          responses: {
            "200": {
              description: "Open list items",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ItemList" } },
                "text/markdown": { schema: { type: "string" } },
                "text/csv": { schema: { type: "string" } },
              },
            },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
            "429": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/kroger-aisles": {
        get: {
          tags: ["stores"],
          summary: "Whether Kroger aisle info is set up for this group",
          description:
            "Returns enabled, location_id, and credentials_configured. Read-only tokens can call this. When enabled is false, offer: Want me to set up Kroger aisle info so I can tell you what aisle things are on?",
          responses: {
            "200": { description: "Kroger aisle setup", content: { "application/json": { schema: { $ref: "#/components/schemas/KrogerAisles" } } } },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
        put: {
          tags: ["stores"],
          summary: "Set or clear this group's Kroger locationId",
          description:
            "Write tokens only. Stores the Kroger Products API locationId for the group. Does not store aisle data. Send { \"location_id\": \"01400376\" } to opt in, or { \"location_id\": null } to clear.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", properties: { location_id: { type: ["string", "null"] } } } } },
          },
          responses: {
            "200": { description: "Saved", content: { "application/json": { schema: { $ref: "#/components/schemas/KrogerAisles" } } } },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
            "403": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/wishlist": {
        get: {
          tags: ["wishlist"],
          summary: "Open wishlist",
          parameters: [
            {
              name: "format",
              in: "query",
              schema: { type: "string", enum: ["json", "markdown", "csv"], default: "json" },
            },
            {
              name: "status",
              in: "query",
              schema: { type: "string", enum: ["open", "checked", "all"], default: "open" },
            },
            {
              name: "list_id",
              in: "query",
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: {
            "200": {
              description: "Open wishlist items",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ItemList" } },
                "text/markdown": { schema: { type: "string" } },
                "text/csv": { schema: { type: "string" } },
              },
            },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/items": {
        post: {
          tags: ["items"],
          summary: "Add one grocery item",
          description:
            "Inserts one needed row on a group grocery list (not the wishlist). quantity, store (name, slug, or id of a group store), note, and list_id are optional. The item shows the token's label as who added it. Without list_id, a list-scoped token uses its list; otherwise the oldest needs list in the group (by created_at).",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AddBody" } } },
          },
          responses: {
            "200": { description: "Inserted", content: { "application/json": { schema: { $ref: "#/components/schemas/AddResult" } } } },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
            "403": { $ref: "#/components/responses/Error" },
            "404": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/items/{id}/remove": {
        post: {
          tags: ["items"],
          summary: "Remove one item",
          description:
            "Deletes the row (List or Wishlist). Same as the app remove button. No purchase is recorded. The removal is logged in list_hub.item_removals with this token's id and label.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/RemoveResult" } } } },
            "401": { $ref: "#/components/responses/Error" },
            "403": { $ref: "#/components/responses/Error" },
            "404": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/items/{id}/status": {
        post: {
          tags: ["items"],
          summary: "Mark agent progress",
          description:
            "in_cart = added to a store cart (item stays on the list). bought = checked off (records a purchase). unavailable = store did not have it (item stays on the list).",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/StatusBody" } },
            },
          },
          responses: {
            "200": { description: "Updated", content: { "application/json": { schema: { $ref: "#/components/schemas/StatusResult" } } } },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
            "403": { $ref: "#/components/responses/Error" },
            "404": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/me": {
        get: {
          tags: ["meta"],
          summary: "What this token can do",
          description: "Group, lists, stores, Kroger aisle setup, capability (read or write), scope (group or one list), and first_run_brief. household keys are deprecated aliases.",
          responses: {
            "200": { description: "Token metadata", content: { "application/json": { schema: { $ref: "#/components/schemas/Me" } } } },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/lists": {
        get: {
          tags: ["list"],
          summary: "Lists this token can see",
          description: "Returns id, name, slug, kind, area_id, visibility for every open list this token can see. Group-wide tokens only see lists with visibility=group (everyone in the group). Private and specific-people lists are omitted so another member's gift list is not leaked. A list-scoped token returns that one list even if it is private (minting required access). Use these ids as list_id on POST /items and as list_ids on POST /trips.",
          responses: {
            "200": { description: "Lists", content: { "application/json": { schema: { $ref: "#/components/schemas/ListsResult" } } } },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/stores": {
        get: {
          tags: ["stores"],
          summary: "Group stores",
          responses: {
            "200": { description: "Stores", content: { "application/json": { schema: { $ref: "#/components/schemas/StoresResult" } } } },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/store-list": {
        get: {
          tags: ["stores"],
          summary: "Open List items grouped for a store",
          description:
            "Returns open grocery items whose preferred store is this store, plus items with no preferred store. Grouped and ordered by the group's aisle order for that store when one is saved; otherwise the default section/subsection walk order already used in the app. Does not scrape or log into any store site. store may be a name, slug, or id (Walmart, Publix, Kroger, ...). JSON items may include a Kroger aisle object when the group has opted in.",
          parameters: [
            { name: "store", in: "query", required: true, schema: { type: "string" }, description: "Store name, slug, or id" },
            { name: "format", in: "query", schema: { type: "string", enum: ["json", "markdown"], default: "json" } },
          ],
          responses: {
            "200": {
              description: "Store walk list",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/StoreList" } },
                "text/markdown": { schema: { type: "string" } },
              },
            },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["meta"],
          summary: "This OpenAPI document",
          security: [],
          responses: { "200": { description: "OpenAPI 3.1" } },
        },
      },
    },
    components: {
      securitySchemes: {
        AgentToken: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "lh_",
          description:
            "Agent token from List Hub, Menu, AI agents. Prefix lh_. May be read or write, and may cover the whole group or one list. Group-wide tokens only see lists with visibility=group. A list-scoped token can access that one list even if it is private. Existing group write tokens keep working.",
        },
      },
      schemas: {
        Item: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            quantity: { type: ["string", "null"] },
            note: { type: ["string", "null"] },
            section: { type: ["string", "null"] },
            subsection: { type: ["string", "null"] },
            preferred_store: { type: ["string", "null"] },
            agent_state: { type: ["string", "null"], enum: ["in_cart", "unavailable", null] },
            status: { type: ["string", "null"], description: "needed, checked, bought, or have" },
            list_id: { type: ["string", "null"], format: "uuid" },
            list_name: { type: ["string", "null"] },
            list_kind: { type: ["string", "null"], description: "Kind of the item's list: needs, wish, other, grocery, or watch. Present on GET /items and other item JSON." },
            aisle: {
              type: ["object", "null"],
              description: "Kroger aisle when the group has a locationId and a product match exists. Omitted or null otherwise. Not a price.",
              properties: {
                description: { type: ["string", "null"] },
                number: { type: ["string", "null"] },
                sequenceNumber: { type: ["number", "null"] },
                locationId: { type: "string" },
                source: { type: "string", enum: ["kroger"] },
                fetched_at: { type: "string", format: "date-time" },
              },
            },
          },
        },
        KrogerAisles: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            location_id: { type: ["string", "null"] },
            credentials_configured: { type: "boolean", description: "False when KROGER_CLIENT_ID / KROGER_CLIENT_SECRET are not set. Aisle fields then come back null." },
          },
        },
        ItemList: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["list", "wishlist", "all"], description: "list = grocery lists (GET /list). wishlist = wish lists (GET /wishlist). all = every list this token can see (GET /items)." },
            status: { type: "string", enum: ["open", "checked", "all"] },
            generated_at: { type: "string", format: "date-time" },
            count: { type: "integer" },
            kroger_aisles: { $ref: "#/components/schemas/KrogerAisles" },
            items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
          },
        },
        AddBody: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: MAX_NAME },
            quantity: { type: "string", maxLength: MAX_QTY, description: "Free text, e.g. 2 or 2 dozen. Alias: qty" },
            qty: { type: "string", maxLength: MAX_QTY, description: "Alias of quantity" },
            store: { type: "string", maxLength: 80, description: "Preferred store: name, slug, or id of a group store" },
            note: { type: "string", maxLength: MAX_NOTE, description: "Alias: notes" },
            notes: { type: "string", maxLength: MAX_NOTE, description: "Alias of note" },
            section: { type: "string", description: "Alias: category" },
            category: { type: "string", description: "Alias of section" },
            list_id: { type: "string", format: "uuid", description: "On POST /items: list to add to (defaults to the oldest needs list, or this token's list when list-scoped). On PATCH /items/{id}: move the item to this list. List-scoped tokens cannot move items into or out of another list (403)." },
          },
        },
        AddResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            added_by: { type: "string", description: "Label of the token that added it" },
            item: { $ref: "#/components/schemas/Item" },
          },
        },
        RemoveResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string" },
            name: { type: "string" },
            removed: { type: "string", enum: ["deleted"] },
            removed_by: { type: "string", description: "Label of the token that removed it" },
          },
        },
        StatusBody: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["in_cart", "bought", "unavailable"] },
            store: { type: "string", description: "Store name, slug, or id" },
            note: { type: "string" },
          },
        },
        StatusResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string" },
            status: { type: "string" },
            mapped_status: { type: "string" },
            agent_state: { type: ["string", "null"] },
            store: { type: ["string", "null"] },
            by: { type: "string", description: "Label of the token that made the change" },
            item: { $ref: "#/components/schemas/Item", description: "Current field names (quantity, note, section), same as GET /list. Legacy qty / notes / category are request aliases only and are not returned here." },
          },
        },
        Error: {
          type: "object",
          properties: { error: { type: "string" }, message: { type: "string" } },
        },
        Me: {
          type: "object",
          properties: {
            token: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                label: { type: "string" },
                capability: { type: "string", enum: ["read", "write"] },
                scope: { type: "string", enum: ["group", "list", "household"] },
                list_id: { type: ["string", "null"], format: "uuid" },
                group_id: { type: "string", format: "uuid" },
                household_id: { type: "string", format: "uuid", deprecated: true, description: "Deprecated alias of group_id. Still returned for compatibility. Removal: OpenAPI 2.0; new clients must use group_id." },
              },
            },
            group: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } } },
            household: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } }, deprecated: true, description: "Deprecated alias of group. Still returned for compatibility. Removal: OpenAPI 2.0; new clients must use group." },
            kroger_aisles: { $ref: "#/components/schemas/KrogerAisles" },
            lists: { type: "array", items: { type: "object" } },
            stores: { type: "array", items: { type: "object" } },
            first_run_brief: { type: "string", description: "What to tell the user after setup and on first connect. 3 to 5 bullets, then ask which they want first." },
          },
        },
        ListsResult: {
          type: "object",
          properties: { lists: { type: "array", items: { type: "object" } } },
        },
        StoresResult: {
          type: "object",
          properties: { stores: { type: "array", items: { type: "object" } } },
        },
        StoreList: {
          type: "object",
          properties: {
            store: { type: "string" },
            store_id: { type: "string", format: "uuid" },
            generated_at: { type: "string", format: "date-time" },
            order: { type: "string", enum: ["group", "default", "household"], description: "group = saved or learned aisle order for this store; default = app section/subsection order. household is a deprecated alias of group." },
            order_source: { type: "string", enum: ["manual", "learned", "default", "group"], description: "manual = someone saved a walk order; learned = from trip check-off timestamps; default = app Produce-to-Other order." },
            kroger_aisles: { $ref: "#/components/schemas/KrogerAisles" },
            count: { type: "integer" },
            groups: { type: "array", items: { type: "object" } },
            items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
          },
        },
        HistoryResult: {
          type: "object",
          properties: {
            purchases: { type: "array", items: { $ref: "#/components/schemas/Purchase" } },
            next_before: { type: ["string", "null"], format: "date-time", description: "Pass as before= to get the next page. Null when there are no more rows." },
          },
        },
        Purchase: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            item_id: { type: ["string", "null"], format: "uuid" },
            name: { type: "string" },
            qty: { type: ["string", "null"] },
            qty_num: { type: ["number", "null"] },
            qty_unit: { type: ["string", "null"] },
            store_name: { type: ["string", "null"] },
            source: { type: "string" },
            purchased_at: { type: "string", format: "date-time" },
            created_by: { type: ["string", "null"] },
            price: { type: ["number", "null"] },
            order_ref: { type: ["string", "null"] },
          },
        },
        RecentsResult: {
          type: "object",
          properties: { recents: { type: "array", items: { $ref: "#/components/schemas/Recent" } } },
        },
        Recent: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            item_id: { type: ["string", "null"], format: "uuid" },
            name: { type: "string" },
            qty: { type: ["string", "null"] },
            checked_at: { type: "string", format: "date-time" },
            trip_id: { type: ["string", "null"], format: "uuid" },
            store_id: { type: ["string", "null"], format: "uuid" },
            store_name: { type: ["string", "null"] },
            list_id: { type: ["string", "null"], format: "uuid" },
            one_off: { type: "boolean" },
            name_key: { type: "string" },
            canonical_name_key: { type: "string" },
          },
        },
        RepurchaseResult: {
          type: "object",
          properties: { items: { type: "array", items: { $ref: "#/components/schemas/RepurchaseItem" } } },
        },
        RepurchaseItem: {
          type: "object",
          properties: {
            name: { type: "string" },
            name_key: { type: "string" },
            last_purchased_at: { type: ["string", "null"], format: "date-time" },
            last_store: { type: ["string", "null"] },
            interval_days: { type: ["number", "null"] },
            purchase_count: { type: "integer" },
            days_since: { type: ["number", "null"] },
            confident: { type: "boolean" },
            due: { type: "boolean" },
            on_list: { type: "boolean" },
            nudge: { type: "boolean" },
            never_ask: { type: "boolean" },
            snooze_until: { type: ["string", "null"], format: "date-time" },
            snoozed: { type: "boolean" },
            stale: { type: "boolean", description: "Days since last buy is more than max(3x interval, 45)" },
            aliases: { type: "array", items: { type: "string" }, description: "Other names merged into this row via POST /aliases" },
          },
        },
        PossibleDuplicatesResult: {
          type: "object",
          properties: {
            name: { type: "string" },
            names: {
              type: "array",
              items: { type: "string" },
              description: "Informational suggestions only. Whole-name similarity plus a generic-token stoplist. Never auto-merge; ask the user, then POST /aliases.",
            },
          },
        },
        AliasesResult: {
          type: "object",
          properties: { aliases: { type: "array", items: { $ref: "#/components/schemas/Alias" } } },
        },
        Alias: {
          type: "object",
          properties: {
            from: { type: "string" },
            from_key: { type: "string" },
            to: { type: "string" },
            to_key: { type: "string" },
            created_at: { type: "string", format: "date-time" },
          },
        },
        AliasBody: {
          type: "object",
          required: ["from", "to"],
          properties: {
            from: { type: "string", description: "Name that should be treated as `to`" },
            to: { type: "string", description: "Canonical name. Stats, last-bought, recents, and import matching follow this." },
          },
        },
        TripsResult: {
          type: "object",
          properties: { trips: { type: "array", items: { $ref: "#/components/schemas/Trip" } } },
        },
        Trip: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            store_id: { type: ["string", "null"], format: "uuid" },
            store_name: { type: "string" },
            status: { type: "string", enum: ["active", "done", "cancelled"] },
            created_by: { type: ["string", "null"] },
            created_at: { type: "string", format: "date-time" },
            completed_at: { type: ["string", "null"], format: "date-time" },
            notes: { type: ["string", "null"] },
          },
        },
        AislesResult: {
          type: "object",
          properties: {
            store_id: { type: "string", format: "uuid" },
            store: { type: "string" },
            aisles: { type: "array", items: { type: "string" } },
            source: { type: "string", enum: ["manual", "learned", "default", "group"] },
            learned: { type: "array", items: { type: "string" } },
            manual: { type: "boolean" },
          },
        },
        PrefsResult: {
          type: "object",
          properties: { prefs: { type: "array", items: { type: "object" } } },
        },
        ImportResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            dry_run: { type: "boolean" },
            imported: { type: "integer" },
            skipped: { type: "integer" },
            merged: { type: "integer", description: "Rows folded into an existing same-order item_id purchase (summed qty/price). Units must match to fold. dry_run uses the same count." },
            matched: { type: "array", items: { type: "object" } },
            unmatched: { type: "array", items: { type: "object" } },
            ambiguous: { type: "array", items: { type: "object" } },
            skipped_rows: { type: "array", items: { type: "object" } },
            rejected: { type: "array", items: { type: "object" } },
            warnings: { type: "array", items: { type: "string" }, description: "Includes a notice when any row lacked order_ref (those rows are not idempotent)." },
            purchases: { type: "array", items: { type: "object" } },
            by: { type: ["string", "null"] },
          },
        },
        ImportBody: {
          type: "object",
          required: ["rows"],
          properties: {
            rows: {
              type: "array",
              maxItems: 200,
              items: { $ref: "#/components/schemas/ImportRow" },
            },
            dry_run: { type: "boolean", description: "If true, return the match report without writing" },
            skip: {
              type: "array",
              items: { type: "string" },
              maxItems: 50,
              description: "Skip rows whose item name contains any of these (e.g. membership, fuel, prescription). Cap 50. Callers should still pre-filter non-grocery lines.",
            },
          },
        },
        ImportRow: {
          type: "object",
          required: ["item", "store", "purchased_at"],
          properties: {
            item: { type: "string", description: "Receipt text is fine, e.g. GV SHRD LETTUCE" },
            store: { type: "string", description: "Store name, slug, or id" },
            purchased_at: { type: "string", format: "date-time" },
            qty: { type: "string", description: "Free text including units, e.g. 1.90 lb or 2 ct. Stored as qty_num plus qty_unit." },
            quantity: { type: "string", description: "Alias of qty" },
            price: { type: "number", description: "May be 0" },
            order_ref: { type: "string", maxLength: 200, description: "With receipt_key (the normalized receipt name) this is the idempotency key: (group, order_ref, receipt_key). Not item_id or purchased_at. Re-sending that triple skips. Store-plus-datetime is fine." },
            item_id: { type: "string", format: "uuid", description: "Force match to this group item" },
          },
        },
        NameBody: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string" }, kind: { type: "string" }, area_id: { type: "string", format: "uuid" } },
        },
        AislesBody: {
          type: "object",
          required: ["aisles"],
          properties: { aisles: { type: "array", items: { type: "string" }, maxItems: 40 } },
        },
        TripBody: {
          type: "object",
          required: ["store"],
          properties: {
            store: { type: "string" },
            item_ids: { type: "array", items: { type: "string", format: "uuid" }, description: "Items from any lists this token can see. Checking one off updates it on its own list." },
            list_ids: { type: "array", items: { type: "string", format: "uuid" }, description: "Optional. Pull every needed item from these lists, in addition to item_ids. Existing callers that only send item_ids are unchanged." },
            notes: { type: "string" },
          },
        },
        PrefsBody: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string" }, store: { type: "string" } },
        },
        StoreRenameResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            slug: { type: "string", description: "Recomputed from the new name. If that slug is taken, the previous slug is kept." },
            kind: { type: "string" },
          },
        },
        StoreDeletePreview: {
          type: "object",
          properties: {
            store: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" }, kind: { type: "string" } } },
            items: { type: "integer", description: "Items whose preferred or checked store is this store (ids will be nulled)" },
            prefs: { type: "integer" },
            purchases: { type: "integer", description: "Purchase rows kept; store_id nulled; store_name kept" },
            trips: { type: "integer" },
            recents: { type: "integer" },
            aisle_order: { type: "object", properties: { exists: { type: "boolean" }, manual: { type: "boolean" }, aisles: { type: "integer" } } },
            purchases_kept: { type: "boolean" },
          },
        },
        StoreDeleteResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            slug: { type: "string" },
            deleted: { type: "boolean" },
            purchases_deleted: { type: "integer", description: "Always 0. Purchases are never deleted by a store delete." },
            preview: { $ref: "#/components/schemas/StoreDeletePreview" },
          },
        },
        StoreDeleteNeedsConfirm: {
          type: "object",
          properties: {
            ok: { type: "boolean", enum: [false] },
            error: { type: "string", enum: ["needs_confirm"] },
            message: { type: "string" },
            preview: { $ref: "#/components/schemas/StoreDeletePreview" },
          },
        },
        ListDeletePreview: {
          type: "object",
          properties: {
            list: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" }, kind: { type: "string" } } },
            items: { type: "integer", description: "Items on this list. They are permanently deleted with the list." },
            on_confirm: {
              type: "object",
              properties: {
                items: { type: "string" },
                trips: { type: "string" },
                list_scoped_tokens: { type: "string" },
              },
            },
          },
        },
        ListDeleteResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            slug: { type: "string" },
            deleted: { type: "boolean" },
            items_deleted: { type: "integer" },
            preview: { $ref: "#/components/schemas/ListDeletePreview" },
          },
        },
        ListDeleteNeedsConfirm: {
          type: "object",
          properties: {
            ok: { type: "boolean", enum: [false] },
            error: { type: "string", enum: ["needs_confirm"] },
            message: { type: "string" },
            preview: { $ref: "#/components/schemas/ListDeletePreview" },
          },
        },
        AliasResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            from: { type: "string" },
            from_key: { type: "string" },
            to: { type: "string" },
            to_key: { type: "string" },
            by: { type: "string" },
          },
        },
        AliasDeleteResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            deleted: { type: "boolean" },
            from_key: { type: "string" },
            by: { type: "string" },
          },
        },
        NudgeResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            action: { type: "string", enum: ["snooze", "never", "unsnooze", "resume"] },
            name: { type: "string" },
            name_key: { type: "string" },
            snooze_until: { type: ["string", "null"], format: "date-time" },
            never_ask: { type: "boolean" },
            days: { type: "integer" },
            by: { type: "string" },
          },
        },
      },
      responses: {
        Error: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
        RateLimited: {
          description: "Too many requests. Limit is 60 per minute per IP and per token.",
          headers: { "Retry-After": { schema: { type: "integer" }, description: "Seconds until a slot opens." } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    },
  };
  spec.tags = [
    { name: "list" },
    { name: "wishlist" },
    { name: "items" },
    { name: "stores" },
    { name: "meta" },
  ];
  spec.paths = mergeOpenApiPaths(spec.paths as Record<string, unknown>) as typeof spec.paths;
  return spec;
}

async function groceryListId(token: AgentToken, requestedListId: string | null) {
  const lists = await loadGroupLists(token);
  if (requestedListId) {
    const hit = lists.find((row) => row.id === requestedListId);
    return hit ? hit.id : "missing";
  }
  if (token.list_id) {
    const scoped = lists.find((row) => row.id === token.list_id);
    return scoped ? scoped.id : null;
  }
  const needs = lists
    .filter((row) => row.kind === "needs")
    .slice()
    .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
  if (needs[0]) return needs[0].id;
  const other = lists.filter((row) => row.kind !== "wish");
  return other[0] ? other[0].id : null;
}

function optionalText(value: unknown, field: string, max: number): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string" && typeof value !== "number") return { error: `${field} must be a string.` };
  const v = String(value).replace(/\s+/g, " ").trim();
  if (!v) return { value: null };
  if (v.length > max) return { error: `${field} must be ${max} characters or fewer.` };
  return { value: v };
}

async function addItem(token: AgentToken, body: { name?: unknown; quantity?: unknown; store?: unknown; note?: unknown; list_id?: unknown } & Record<string, unknown>) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  const groupId = token.group_id;
  const name = typeof body?.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (!name) return { code: 400, body: { error: "bad_name", message: "name is required." } };
  if (name.length > MAX_NAME) return { code: 400, body: { error: "bad_name", message: `name must be ${MAX_NAME} characters or fewer.` } };
  const qty = optionalText(body?.quantity !== undefined ? body.quantity : body?.qty, "quantity", MAX_QTY);
  if ("error" in qty) return { code: 400, body: { error: "bad_quantity", message: qty.error } };
  const note = optionalText(body?.note !== undefined ? body.note : body?.notes, "note", MAX_NOTE);
  if ("error" in note) return { code: 400, body: { error: "bad_note", message: note.error } };
  const storeIn = optionalText(body?.store, "store", 80);
  if ("error" in storeIn) return { code: 400, body: { error: "bad_store", message: storeIn.error } };
  const extra = parseItemExtras(body, optionalText);
  if ("error" in extra) return { code: 400, body: extra.error };
  const listIn = typeof body?.list_id === "string" ? body.list_id.trim() : "";
  if (token.list_id && listIn && listIn !== token.list_id) {
    return { code: 403, body: { error: "forbidden", message: "This token can only add items to its own list." } };
  }
  let store: { id: string; name: string } | null = null;
  if (storeIn.value) {
    store = await resolveStore(groupId, storeIn.value);
    if (!store) {
      const { data: stores } = await hub.from("stores").select("name").eq("group_id", groupId);
      const names = (stores || []).map((s: { name: string }) => s.name);
      return { code: 400, body: { error: "unknown_store", message: `No store named "${storeIn.value}". Known stores: ${names.join(", ") || "none"}.`, stores: names } };
    }
  }
  const listId = await groceryListId(token, listIn || null);
  if (listId === "missing") return { code: 404, body: { error: "not_found", message: "No list with that id for this token." } };
  if (!listId) return { code: 404, body: { error: "not_found", message: "No grocery list." } };
  const { data, error } = await hub
    .from("items")
    .insert({
      list_id: listId,
      name,
      qty: qty.value,
      notes: note.value,
      preferred_store_id: store ? store.id : null,
      status: "needed",
      added_by_kind: "assistant",
      added_by_token_id: token.id,
      ...extra.patch,
    })
    .select("id, name, qty, notes, category, subsection, preferred_store_id, status, discreet, barcode, target_price, preferred_source, product_links, agent_state, agent_note, created_by, list_id")
    .single();
  if (error) throw error;
  const lists = await loadGroupLists(token);
  const listName = lists.find((row) => row.id === listId)?.name || null;
  const exported = {
    ...exportItem({ ...data, store_name: store ? store.name : null }),
    list_id: data.list_id || listId,
    list_name: listName,
  };
  const withAisle = await attachKrogerAisles(groupId, [exported]);
  return {
    code: 200,
    body: {
      ok: true,
      added_by: data.created_by || token.label,
      item: withAisle.items[0],
    },
  };
}

async function removeItem(token: AgentToken, itemId: string) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  // Same hard delete as the app remove button, done in lh_agent_remove_item so the
  // items_log_removal trigger records this token in list_hub.item_removals.
  // Wishlist items can be removed too. No purchase is recorded.
  const { data, error } = await svc.rpc("lh_agent_remove_item", { p_item_id: itemId, p_token_id: token.id });
  if (error) throw error;
  if (!data || !data.ok) {
    if (data && data.error === "forbidden") {
      return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
    }
    return { code: 404, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  return { code: 200, body: { ok: true, id: data.id, name: data.name, removed: "deleted", removed_by: data.removed_by } };
}

async function loadGroupStores(groupId: string) {
  let { data, error } = await hub
    .from("stores")
    .select("id, slug, name, kind, sort_order")
    .eq("group_id", groupId)
    .eq("active", true)
    .order("sort_order", { ascending: true });
  if (error && /group_id/i.test(error.message || "")) {
    ({ data, error } = await hub
      .from("stores")
      .select("id, slug, name, kind, sort_order")
      .eq("household_id", groupId)
      .eq("active", true)
      .order("sort_order", { ascending: true }));
  }
  if (error) throw error;
  return data || [];
}

async function loadAisleMeta(groupId: string, storeId: string): Promise<{ aisles: string[] | null; source: string }> {
  let { data, error } = await hub
    .from("store_aisle_orders")
    .select("aisles, learned_aisles, manual_override")
    .eq("group_id", groupId)
    .eq("store_id", storeId)
    .maybeSingle();
  if (error && /learned_aisles|manual_override/i.test(error.message || "")) {
    ({ data, error } = await hub
      .from("store_aisle_orders")
      .select("aisles")
      .eq("group_id", groupId)
      .eq("store_id", storeId)
      .maybeSingle());
  }
  if (error && /group_id/i.test(error.message || "")) {
    ({ data, error } = await hub
      .from("store_aisle_orders")
      .select("aisles")
      .eq("household_id", groupId)
      .eq("store_id", storeId)
      .maybeSingle());
  }
  if (error && /store_aisle_orders/i.test(error.message || "")) return { aisles: null, source: "default" };
  if (error) throw error;
  const aisles = data && Array.isArray(data.aisles) ? data.aisles.map((a: unknown) => String(a).trim()).filter(Boolean) : [];
  const learned = data && Array.isArray((data as { learned_aisles?: unknown }).learned_aisles)
    ? (data as { learned_aisles: unknown[] }).learned_aisles.map((a) => String(a).trim()).filter(Boolean)
    : [];
  let source = "default";
  if ((data as { manual_override?: boolean } | null)?.manual_override && aisles.length) source = "manual";
  else if (learned.length) source = "learned";
  else if (aisles.length) source = "group";
  return { aisles: aisles.length ? aisles : null, source };
}

async function loadAisleOrder(groupId: string, storeId: string): Promise<string[] | null> {
  return (await loadAisleMeta(groupId, storeId)).aisles;
}

async function buildStoreList(token: AgentToken, storeQ: string) {
  const store = await resolveStore(token.group_id, storeQ);
  if (!store) {
    const stores = await loadGroupStores(token.group_id);
    const names = stores.map((s: { name: string }) => s.name);
    return {
      code: 400,
      body: {
        error: "unknown_store",
        message: `No store named "${storeQ}". Known stores: ${names.join(", ") || "none"}.`,
        stores: names,
      },
    };
  }
  const rows = await loadOpenItems(token, false);
  const forStore = rows.filter((row) => {
    const pref = (row.preferred_store || "").trim().toLowerCase();
    return !pref || pref === store.name.toLowerCase();
  });
  const meta = await loadAisleMeta(token.group_id, store.id);
  const custom = meta.aisles;
  const withAisle = await attachKrogerAisles(token.group_id, forStore);
  const ordered = orderForStore(withAisle.items, custom);
  const groups: { aisle: string; items: typeof ordered }[] = [];
  for (const item of ordered) {
    const aisle = aisleLabel(item, custom);
    const last = groups[groups.length - 1];
    if (!last || last.aisle !== aisle) groups.push({ aisle, items: [item] });
    else last.items.push(item);
  }
  return {
    code: 200,
    body: {
      store: store.name,
      store_id: store.id,
      generated_at: new Date().toISOString(),
      order: custom && custom.length ? "group" : "default",
      order_source: meta.source,
      kroger_aisles: withAisle.kroger_aisles,
      count: ordered.length,
      groups,
      items: ordered,
    },
    storeName: store.name,
    custom,
    items: ordered,
  };
}

async function tokenMe(token: AgentToken) {
  let { data: grp } = await hub.from("groups").select("id, name, kroger_location_id").eq("id", token.group_id).maybeSingle();
  if (!grp) {
    ({ data: grp } = await hub.from("households").select("id, name, kroger_location_id").eq("id", token.group_id).maybeSingle());
  }
  const lists = await loadGroupLists(token);
  const stores = await loadGroupStores(token.group_id);
  const kroger = await loadKrogerSetup(token.group_id);
  const hook = await svc.rpc("lh_agent_webhook_status", { p_token_id: token.id });
  const webhook = hook.error || !hook.data
    ? { configured: false, url: null }
    : {
      configured: !!hook.data.configured,
      url: hook.data.url || null,
      last_ok: hook.data.last_ok ?? null,
      last_attempt_at: hook.data.last_attempt_at || null,
      last_status_code: hook.data.last_status_code ?? null,
    };
  const groupObj = grp ? { id: grp.id, name: grp.name } : { id: token.group_id, name: null };
  return {
    token: {
      id: token.id,
      label: token.label,
      capability: token.capability,
      scope: token.list_id ? "list" : "group",
      list_id: token.list_id,
      group_id: token.group_id,
      household_id: token.household_id,
    },
    webhook,
    group: groupObj,
    household: groupObj,
    kroger_aisles: kroger,
    lists: lists.map((l) => ({
      id: l.id,
      name: l.name,
      slug: l.slug,
      kind: l.kind,
      area_id: l.area_id,
      visibility: l.visibility || "group",
    })),
    stores: stores.map((s: { id: string; name: string; slug: string; kind: string }) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      kind: s.kind,
    })),
    first_run_brief: firstRunBrief(),
  };
}

async function setKrogerLocation(token: AgentToken, locationId: unknown) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  const loc = locationId == null || locationId === "" ? null : String(locationId).trim();
  if (loc && !/^[A-Za-z0-9_-]{4,32}$/.test(loc)) {
    return { code: 400, body: { error: "bad_location", message: "location_id must be 4 to 32 letters, numbers, underscores, or hyphens." } };
  }
  let { error } = await hub.from("groups").update({ kroger_location_id: loc }).eq("id", token.group_id);
  if (error && /kroger_location_id|schema cache|does not exist/i.test(error.message || "")) {
    return { code: 400, body: { error: "not_available", message: "Kroger aisle setup is not on the server yet. Apply the phase-one migration first." } };
  }
  if (error) throw error;
  const setup = await loadKrogerSetup(token.group_id);
  return {
    code: 200,
    body: {
      ok: true,
      kroger_aisles: setup,
      group_id: token.group_id,
      household_id: token.household_id,
    },
  };
}

function firstRunBrief() {
  return [
    "You are connected to List Hub. Here is what I can do for you now:",
    "- Add things the moment you mention them, so nothing gets forgotten",
    "- Build a trip list for a store in aisle order, so it is one pass through the store",
    "- Tell you what you are low on, and when you last bought it",
    "- Invite family so everyone shares one list",
    "Which do you want first?",
  ].join("\n");
}

function helperTips() {
  return [
    "First action is always GET /me. Tell the user first_run_brief from this response, speaking as I can, then wait until they pick.",
    "Read before you write. Before adding, call GET /list?format=json&status=open. Skip what is already on it. If every requested item is already there, skip the write and say so.",
    "Never say you added, marked, removed, or invited until that write came back ok.",
    "The app shows every open list this person can see, including an All view of shared group lists plus their Personal lists. GET /lists then GET /items (every kind) or GET /list?list_id= / GET /wishlist?list_id= for one kind. A token belongs to one group: a shared household, or that user's Personal space. Group-wide tokens do not see private or specific-people lists, and never see another person's Personal lists. A list-scoped token can see that one list even if it is private. POST /items with list_id to add. PATCH /items/{id} with list_id to move an item (same as the app Move to chips).",
    "For a store run, use GET /store-list?store=... so items are in aisle order, then POST /trips with store and those item ids. item_ids may come from more than one list. Optional list_ids pulls every needed item from those lists. Checking a trip item off updates it on its own list.",
    "Use GET /recents for recently checked items (time, trip, store). Use GET /repurchase for restocks (it includes last purchase dates). Say last bought <Mon D> at <store>. Before suggesting a merge, GET /possible-duplicates?name=X (one name vs the group's names). Ask the user, then POST /aliases {from, to}. POST /repurchase/{item}/snooze or /never to dismiss a nudge on their behalf when they say so.",
    "Confirm before removing or clearing more than one item. A single matched item can be removed right away. Ask first for more than one item, a custom list delete, or a store delete. Store delete and custom list delete: call DELETE without confirm, show the preview, then ?confirm=true only after they say yes. If they ask to delete the built-in List or Wishlist, refuse and offer rename or archive (400 protected_list). clear-done only marks already-checked items bought; never use it to empty an open list.",
    "Rate limit is 60 requests per minute per IP and per token. A 429 includes a Retry-After header (seconds).",
    "POST /purchases/import writes backdated purchase history without checking items off the list. Receipt qty like 1.90 lb or 2 ct is stored as a number plus unit. Same group + order_ref + receipt_key (normalized receipt name) skips on re-send; purchased_at and matched item_id are not in that key. Different receipt names that map to one item_id in one order become one summed purchase only when qty units match. dry_run reports the same imported/merged counts without writing. Rows without order_ref are not idempotent (see warnings). skip drops membership/fuel/prescription lines. Unmatched rows still count as history. Import does not create prefs.",
    "Find options: GET the item id, then POST /items/{id}/find-request { frequency, max_price?, notes? }. Never invent a price. List Hub queues the job for the group's connected agent (webhook or GET /find-requests). If you can search the web, POST /items/{id}/finds and POST /find-requests/{id}/complete { summary }. PUT /me/webhook { url } (write tokens; list-locked only for that list) sets the URL and returns the secret once.",
  ];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  const { url, path } = routePath(req);
  try {
    if (req.method === "GET" && (path === "/openapi.json" || path === "/openapi")) {
      return json(req, 200, openApiSpec(req));
    }
    if (req.method === "POST" && path === "/webhooks/deliver") {
      const ipEarly = clientIp(req);
      if (ipEarly) {
        const ipRetry = rateLimitRetryAfter("ip:" + ipEarly);
        if (ipRetry) return rateLimitedResponse(req, ipRetry, "ip");
      }
      const raw = bearerToken(req);
      const body = await req.json().catch(() => ({}));
      const requestId = typeof body?.find_request_id === "string" && body.find_request_id ? body.find_request_id : null;
      const groupFromBody = typeof body?.group_id === "string" && body.group_id ? body.group_id : null;
      const sweep = body?.sweep === true || body?.mode === "sweep";
      const sweepSecret = Deno.env.get("LISTHUB_WEBHOOK_SWEEP_SECRET") || "";
      const sweepHdr = req.headers.get("x-list-hub-sweep") || "";
      const secretOk = !!(sweepSecret && timingSafeEqualString(sweepHdr, sweepSecret));
      const service = isServiceRoleBearer(raw);
      if (sweep) {
        if (!service && !secretOk) {
          return json(req, 403, {
            error: "forbidden",
            message: "A global webhook sweep needs the service role or X-List-Hub-Sweep matching LISTHUB_WEBHOOK_SWEEP_SECRET.",
          });
        }
        const result = await deliverPending(svc, {});
        return json(req, 200, { ok: true, sweep: true, delivered: result.delivered || [] });
      }
      if (service) {
        const result = await deliverPending(svc, { groupId: groupFromBody });
        return json(req, 200, { ok: true, sweep: !groupFromBody, delivered: result.delivered || [] });
      }
      if (raw && raw.startsWith("lh_")) {
        const authedTok = await authAgent(req);
        if ("error" in authedTok) return authedTok.error;
        const result = await deliverPending(svc, { groupId: authedTok.token.group_id });
        return json(req, 200, { ok: true, delivered: result.delivered || [] });
      }
      const { data: userData, error: userErr } = await svc.auth.getUser(raw);
      const uid = userData?.user?.id ? String(userData.user.id) : "";
      const memberUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid);
      if (userErr || !userData?.user || !memberUuid) {
        if (raw) {
          return json(req, 403, { error: "forbidden", message: "Sign in, or send an lh_ agent token, to deliver webhooks." });
        }
        return json(req, 401, { error: "unauthorized", message: "Sign in, or send an lh_ agent token, to deliver webhooks." });
      }
      const email = String(userData.user.email || "").toLowerCase();
      let groupId = groupFromBody;
      if (requestId) {
        const { data: reqRow } = await hub.from("find_requests").select("id, group_id").eq("id", requestId).maybeSingle();
        if (reqRow) groupId = groupIdOf(reqRow);
      }
      let memberQ = hub.from("members").select("group_id, email, user_id").or(`user_id.eq.${uid},email.eq.${email}`);
      if (groupId) memberQ = memberQ.eq("group_id", groupId);
      const { data: mems, error: memErr } = await memberQ.limit(5);
      if (memErr) throw memErr;
      const member = (mems || [])[0];
      if (!member) return json(req, 403, { error: "forbidden", message: "Only a group member can kick webhook delivery." });
      const result = await deliverPending(svc, { groupId: groupIdOf(member) });
      return json(req, 200, { ok: true, delivered: result.delivered || [] });
    }
    const ip = clientIp(req);
    if (ip) {
      const ipRetry = rateLimitRetryAfter("ip:" + ip);
      if (ipRetry) return rateLimitedResponse(req, ipRetry, "ip");
    }

    const authed = await authAgent(req);
    if ("error" in authed) return authed.error;
    const tokRetry = rateLimitRetryAfter("tok:" + authed.token.id);
    if (tokRetry) return rateLimitedResponse(req, tokRetry, "token");

    if (req.method === "GET" && path === "/me") {
      return json(req, 200, await tokenMe(authed.token));
    }

    if (req.method === "GET" && path === "/lists") {
      const lists = await loadGroupLists(authed.token);
      return json(req, 200, { lists });
    }

    if (req.method === "GET" && path === "/stores") {
      const stores = await loadGroupStores(authed.token.group_id);
      return json(req, 200, { stores });
    }

    if (req.method === "GET" && (path === "/kroger-aisles" || path === "/kroger_aisles")) {
      const setup = await loadKrogerSetup(authed.token.group_id);
      return json(req, 200, { kroger_aisles: setup, group_id: authed.token.group_id, household_id: authed.token.household_id });
    }

    if (req.method === "PUT" && (path === "/kroger-aisles" || path === "/kroger_aisles")) {
      const body = await req.json().catch(() => ({}));
      const result = await setKrogerLocation(authed.token, body && (body.location_id ?? body.locationId));
      return json(req, result.code, result.body);
    }

    if (req.method === "GET" && (path === "/store-list" || path === "/store_list")) {
      const storeQ = (url.searchParams.get("store") || "").trim();
      if (!storeQ) return json(req, 400, { error: "bad_store", message: "store is required (name, slug, or id)." });
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      if (!["json", "markdown", "md"].includes(format)) {
        return json(req, 400, { error: "bad_format", message: "format must be json or markdown." });
      }
      const result = await buildStoreList(authed.token, storeQ);
      if (result.code !== 200) return json(req, result.code, result.body);
      if (format === "markdown" || format === "md") {
        return text(req, 200, toStoreMarkdown(result.storeName as string, result.items as ReturnType<typeof exportItem>[], result.custom as string[] | null), "text/markdown; charset=utf-8");
      }
      return json(req, 200, result.body);
    }

    if (req.method === "GET" && (path === "/list" || path === "/wishlist")) {
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      const status = (url.searchParams.get("status") || "open").toLowerCase();
      if (!["open", "needed", "checked", "all"].includes(status)) {
        return json(req, 400, { error: "bad_status", message: "status must be open, checked, or all." });
      }
      if (!["json", "markdown", "md", "csv"].includes(format)) {
        return json(req, 400, { error: "bad_format", message: "format must be json, markdown, or csv." });
      }
      const listId = (url.searchParams.get("list_id") || "").trim() || null;
      if (listId) {
        const lists = await loadGroupLists(authed.token);
        const hit = lists.find((row) => row.id === listId);
        if (!hit) return json(req, 404, { error: "not_found", message: "No list with that id for this token." });
        const wish = path === "/wishlist";
        if (wish ? hit.kind !== "wish" : hit.kind === "wish") {
          return json(req, 404, { error: "not_found", message: "No list with that id for this token." });
        }
      }
      const kind = path === "/wishlist" ? "wishlist" : "list";
      const rows = await loadOpenItems(authed.token, kind === "wishlist", { listId, status });
      const withAisle = format === "json" || !format ? await attachKrogerAisles(authed.token.group_id, rows) : { items: rows, kroger_aisles: await loadKrogerSetup(authed.token.group_id) };
      const payload = formatPayload(kind, format, withAisle.items, status === "needed" ? "open" : status);
      if (payload.kind === "json" && payload.body && typeof payload.body === "object") {
        (payload.body as { kroger_aisles?: unknown }).kroger_aisles = withAisle.kroger_aisles;
      }
      if (payload.kind === "text") return text(req, 200, payload.body as string, payload.type as string);
      return json(req, 200, payload.body);
    }

    if (req.method === "GET" && path === "/items") {
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      const status = (url.searchParams.get("status") || "open").toLowerCase();
      const kindFilter = (url.searchParams.get("kind") || "").trim().toLowerCase();
      if (!["open", "needed", "checked", "all"].includes(status)) {
        return json(req, 400, { error: "bad_status", message: "status must be open, checked, or all." });
      }
      if (!["json", "markdown", "md", "csv"].includes(format)) {
        return json(req, 400, { error: "bad_format", message: "format must be json, markdown, or csv." });
      }
      if (kindFilter && !["needs", "grocery", "wish", "watch", "other"].includes(kindFilter)) {
        return json(req, 400, { error: "bad_kind", message: "kind must be needs, grocery, wish, watch, or other." });
      }
      const listId = (url.searchParams.get("list_id") || "").trim() || null;
      if (listId) {
        const lists = await loadGroupLists(authed.token);
        const hit = lists.find((row) => row.id === listId);
        if (!hit) return json(req, 404, { error: "not_found", message: "No list with that id for this token." });
      }
      const rows = await loadOpenItems(authed.token, false, {
        listId,
        status,
        kind: kindFilter || null,
        allKinds: true,
      });
      const withAisle = format === "json" || !format ? await attachKrogerAisles(authed.token.group_id, rows) : { items: rows, kroger_aisles: await loadKrogerSetup(authed.token.group_id) };
      const payload = formatPayload("all", format, withAisle.items, status === "needed" ? "open" : status);
      if (payload.kind === "json" && payload.body && typeof payload.body === "object") {
        (payload.body as { kroger_aisles?: unknown }).kroger_aisles = withAisle.kroger_aisles;
      }
      if (payload.kind === "text") return text(req, 200, payload.body as string, payload.type as string);
      return json(req, 200, payload.body);
    }

    if (req.method === "POST" && path === "/items") {
      const body = await req.json().catch(() => ({}));
      const result = await addItem(authed.token, body || {});
      return json(req, result.code, result.body);
    }

    const statusMatch = path.match(/^\/items\/([0-9a-f-]{36})\/status$/i);
    if (req.method === "POST" && statusMatch) {
      const body = await req.json().catch(() => ({}));
      const result = await updateItemStatus(authed.token, statusMatch[1], body || {});
      return json(req, result.code, result.body);
    }

    const removeMatch = path.match(/^\/items\/([0-9a-f-]{36})\/remove$/i);
    if (req.method === "POST" && removeMatch) {
      const result = await removeItem(authed.token, removeMatch[1]);
      return json(req, result.code, result.body);
    }

    const extra = await handleParity({
      req,
      method: req.method,
      path,
      url,
      token: authed.token,
      json,
      hub,
      svc,
      tokenCanWrite,
      loadGroupLists,
      groceryListId,
      resolveStore,
      optionalText,
      exportItem,
      loadOpenItems,
      loadGroupStores,
      loadAisleOrder,
      addItem,
      limits: { name: MAX_NAME, qty: MAX_QTY, note: MAX_NOTE },
    });
    if (extra) return extra;

    if (path === "/" || path === "") {
      return json(req, 200, {
        name: "List Hub Agent API",
        docs: apiBase(req) + "/openapi.json",
        tips: helperTips(),
        first_run_brief: firstRunBrief(),
        examples: [
          "add milk and eggs",
          "what do I need at Publix",
          "plan my Costco run",
          "what are we low on",
          "mark the milk bought",
        ],
        endpoints: uniqueEndpoints([
          "GET /me",
          "GET /list",
          "GET /wishlist",
          "GET /items",
          "GET /lists",
          "POST /lists",
          "PATCH /lists/{id}",
          "DELETE /lists/{id}",
          "GET /areas",
          "POST /areas",
          "GET /stores",
          "POST /stores",
          "PATCH /stores/{id}",
          "DELETE /stores/{id}",
          "GET /stores/{id}/aisles",
          "PUT /stores/{id}/aisles",
          "DELETE /stores/{id}/aisles",
          "GET /store-list?store=",
          "GET /kroger-aisles",
          "PUT /kroger-aisles",
          "POST /items",
          "POST /items/batch",
          "POST /items/{id}/remove",
          "POST /items/{id}/status",
          "POST /items/{id}/check",
          "PATCH /items/{id}",
          "GET /members",
          "GET /invites",
          "POST /invites",
          "GET /trips",
          "POST /trips",
          "GET /trips/{id}",
          "DELETE /trips/{id}",
          "GET /history",
          "GET /recents",
          "GET /repurchase",
          "GET /possible-duplicates",
          "POST /repurchase/{item}/snooze",
          "POST /repurchase/{item}/never",
          "GET /aliases",
          "POST /aliases",
          "DELETE /aliases/{from}",
          "GET /prefs",
          "POST /purchases/import",
          "GET /lookup",
          "POST /recipes/import",
          "GET /find-requests",
          "POST /find-requests/{id}/ack",
          "POST /find-requests/{id}/complete",
          "PUT /me/webhook",
          "DELETE /me/webhook",
          "GET /openapi.json",
          ...extraDiscoveryEndpoints(),
        ]),
      });
    }

    return json(req, 404, { error: "not_found", message: `No endpoint ${req.method} ${path}. See GET /openapi.json.` });
  } catch (err) {
    const detail = err && typeof err === "object" && "message" in err
      ? String((err as { message?: unknown }).message || JSON.stringify(err))
      : String(err);
    console.error("lh-agent-api", detail);
    return json(req, 500, { error: "failed", message: "Something went wrong.", detail: detail.slice(0, 200) });
  }
});
