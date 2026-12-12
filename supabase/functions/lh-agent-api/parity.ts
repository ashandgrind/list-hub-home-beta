// Extra household actions for lh-agent-api. Does not mint tokens or change passwords.
import { kickDeliverPending } from "./webhooks.ts";
export type AgentToken = {
  id: string;
  group_id: string;
  household_id: string;
  name: string;
  label: string;
  capability: "read" | "write";
  list_id: string | null;
};

export type ParityCtx = {
  req: Request;
  method: string;
  path: string;
  url: URL;
  token: AgentToken;
  json: (req: Request, status: number, body: unknown, extra?: Record<string, string>) => Response;
  hub: { from: (table: string) => any };
  svc: { rpc: (name: string, args?: Record<string, unknown>) => Promise<{ data: any; error: any }> };
  tokenCanWrite: (token: AgentToken) => boolean;
  loadGroupLists: (token: AgentToken) => Promise<any[]>;
  groceryListId: (token: AgentToken, requested: string | null) => Promise<string | null | "missing">;
  resolveStore: (groupId: string, store: string | null) => Promise<{ id: string; name: string; slug?: string } | null>;
  optionalText: (value: unknown, field: string, max: number) => { value: string | null } | { error: string };
  exportItem: (row: any) => any;
  loadOpenItems: (token: AgentToken, wish: boolean, opts?: { listId?: string | null; status?: string; kind?: string | null; allKinds?: boolean }) => Promise<any[]>;
  loadGroupStores: (groupId: string) => Promise<any[]>;
  loadAisleOrder: (groupId: string, storeId: string) => Promise<string[] | null>;
  addItem: (token: AgentToken, body: any) => Promise<{ code: number; body: unknown }>;
  limits: { name: number; qty: number; note: number };
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SECTIONS = [
  "Food",
  "Household",
  "Personal care",
  "Personal Care",
  "Health",
  "Electronics",
  "Pets",
  "Baby",
  "Hardware",
  "Clothing",
  "Other",
  "Outdoor & Sports",
  "Auto",
];
const ITEM_SELECT =
  "id, list_id, name, qty, notes, category, subsection, preferred_store_id, status, discreet, barcode, target_price, preferred_source, product_links, agent_state, agent_note, created_by, added_by_token_id";
const BATCH_MAX = 40;
const FINDS_MAX = 40;
const HISTORY_MAX = 200;
const IMPORT_MAX = 200;
const IMPORT_SKIP_MAX = 50;
const IMPORT_TZ = "America/Chicago";

function purchaseNameKey(s: string) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 120);
}

function chicagoToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: IMPORT_TZ });
}

function parseImportDate(raw: unknown): { value: string } | { error: string; code: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { error: "purchased_at must be an ISO date.", code: "bad_date" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    if (s > chicagoToday()) return { error: "purchased_at cannot be in the future.", code: "future_date" };
    return { value: s };
  }
  const at = new Date(s);
  if (Number.isNaN(at.getTime())) return { error: "purchased_at must be an ISO date.", code: "bad_date" };
  if (at.getTime() > Date.now() + 120_000) return { error: "purchased_at cannot be in the future.", code: "future_date" };
  return { value: at.toISOString() };
}

function parseQtyParts(raw: string | null): { num: number | null; unit: string } {
  if (!raw) return { num: null, unit: "" };
  const m = String(raw).trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*(.*)$/);
  if (!m) return { num: null, unit: "" };
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return { num: null, unit: "" };
  return { num, unit: (m[2] || "").trim() };
}

type ImportCleanRow = {
  item: string;
  store: string;
  purchased_at: string;
  qty: string | null;
  price: number | null;
  order_ref: string | null;
  item_id: string | null;
  index: number;
};

function collapseImportRows(rows: ImportCleanRow[]): ImportCleanRow[] {
  const out: ImportCleanRow[] = [];
  const byKey = new Map<string, ImportCleanRow>();
  for (const row of rows) {
    if (!row.order_ref) {
      out.push(row);
      continue;
    }
    const key = row.order_ref + "\0" + purchaseNameKey(row.item);
    const prev = byKey.get(key);
    if (!prev) {
      const copy = { ...row };
      byKey.set(key, copy);
      out.push(copy);
      continue;
    }
    const a = parseQtyParts(prev.qty);
    const b = parseQtyParts(row.qty);
    if (a.num != null && b.num != null && a.unit.toLowerCase() === b.unit.toLowerCase()) {
      const sum = Math.round((a.num + b.num) * 1000) / 1000;
      prev.qty = (a.unit ? `${sum} ${a.unit}` : String(sum));
    }
    if (prev.price != null || row.price != null) {
      prev.price = Math.round(((prev.price || 0) + (row.price || 0)) * 100) / 100;
    }
    if (!prev.item_id && row.item_id) prev.item_id = row.item_id;
  }
  return out;
}

export function uniqueEndpoints(list: string[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const key = String(raw || "").replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function extraDiscoveryEndpoints() {
  return [
    "GET /items",
    "PATCH /lists/{id}",
    "DELETE /lists/{id}",
    "PATCH /areas/{id}",
    "POST /items/clear-done",
    "POST /invites/{id}/cancel",
    "POST /invites/{id}/resend",
    "POST /trips/{id}/items",
    "POST /trips/{id}/items/{tid}/check",
    "POST /trips/{id}/complete",
    "POST /trips/{id}/cancel",
    "GET /items/{id}",
    "GET /items/{id}/finds",
    "POST /items/{id}/finds",
    "POST /items/{id}/finds/{fid}/remove",
    "GET /items/{id}/find-request",
    "POST /items/{id}/find-request",
    "POST /items/{id}/find-request/pause",
    "POST /items/{id}/find-request/resume",
    "POST /items/{id}/find-request/cancel",
    "GET /find-requests",
    "POST /find-requests/{id}/ack",
    "POST /find-requests/{id}/complete",
    "PUT /me/webhook",
    "DELETE /me/webhook",
    "POST /repurchase/signal",
    "POST /repurchase/{item}/snooze",
    "POST /repurchase/{item}/never",
    "DELETE /repurchase/{item}/snooze",
    "DELETE /repurchase/{item}/never",
    "GET /possible-duplicates",
    "GET /aliases",
    "POST /aliases",
    "DELETE /aliases/{from}",
    "PUT /prefs",
  ];
}

function needWrite(c: ParityCtx) {
  if (!c.tokenCanWrite(c.token)) {
    return c.json(c.req, 403, { error: "forbidden", message: "This token is read-only." });
  }
  return null;
}

function needGroupWide(c: ParityCtx, action: string) {
  if (c.token.list_id) {
    return c.json(c.req, 403, { error: "forbidden", message: `This token is limited to one list and cannot ${action}.` });
  }
  return null;
}

function isProtectedBuiltInList(list: { slug?: string | null }) {
  const slug = String(list.slug || "").toLowerCase();
  return slug === "list" || slug === "needs" || slug === "wish";
}

function gidOf(row: { group_id?: string | null; household_id?: string | null } | null | undefined) {
  return String((row && (row.group_id || row.household_id)) || "");
}

function listVisibleToToken(token: AgentToken, list: { id: string; visibility?: string | null }) {
  if (token.list_id) return list.id === token.list_id;
  return String(list.visibility || "group").toLowerCase() === "group";
}

async function loadOwnedList(c: ParityCtx, listId: string) {
  if (!UUID_RE.test(listId)) return { code: 400 as const, body: { error: "bad_id", message: "id must be a uuid." } };
  let { data: list, error } = await c.hub
    .from("lists")
    .select("id, group_id, household_id, slug, name, kind, status, area_id, visibility")
    .eq("id", listId)
    .maybeSingle();
  if (error && /group_id/i.test(error.message || "")) {
    ({ data: list, error } = await c.hub
      .from("lists")
      .select("id, household_id, slug, name, kind, status, area_id, visibility")
      .eq("id", listId)
      .maybeSingle());
  }
  if (error && /visibility/i.test(error.message || "")) {
    ({ data: list, error } = await c.hub
      .from("lists")
      .select("id, group_id, household_id, slug, name, kind, status, area_id")
      .eq("id", listId)
      .maybeSingle());
  }
  if (error) throw error;
  if (!list || gidOf(list) !== c.token.group_id) {
    return { code: 404 as const, body: { error: "not_found", message: "No list with that id for this token." } };
  }
  if (!listVisibleToToken(c.token, list)) {
    return { code: 404 as const, body: { error: "not_found", message: "No list with that id for this token." } };
  }
  return { code: 200 as const, list };
}

function nameKey(s: string) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 120);
}

async function tokenListItems(c: ParityCtx): Promise<{ id: string; name: string }[] | null> {
  if (!c.token.list_id) return null;
  const { data, error } = await c.hub.from("items").select("id, name").eq("list_id", c.token.list_id);
  if (error) throw error;
  return data || [];
}

async function tokenListItemIds(c: ParityCtx): Promise<string[] | null> {
  const rows = await tokenListItems(c);
  return rows ? rows.map((r) => r.id) : null;
}

/** Item ids on lists this token can see. Group-wide tokens omit private/selected lists. */
async function groupVisibleItemIds(c: ParityCtx): Promise<Set<string>> {
  const lists = await c.loadGroupLists(c.token);
  const listIds = lists.map((row: { id: string }) => row.id);
  if (!listIds.length) return new Set();
  const { data, error } = await c.hub.from("items").select("id").in("list_id", listIds);
  if (error) throw error;
  return new Set((data || []).map((row: { id: string }) => row.id));
}

async function tokenListNameKeys(c: ParityCtx): Promise<Set<string> | null> {
  const rows = await tokenListItems(c);
  return rows ? new Set(rows.map((r) => nameKey(r.name))) : null;
}

async function tripIdsForTokenList(c: ParityCtx): Promise<string[] | null> {
  if (!c.token.list_id) return null;
  const ids = await tokenListItemIds(c);
  const found = new Set<string>();
  if (ids && ids.length) {
    const { data, error } = await c.hub
      .from("trip_items")
      .select("trip_id")
      .eq("group_id", c.token.group_id)
      .in("item_id", ids);
    if (error) throw error;
    for (const r of data || []) found.add(r.trip_id);
  }
  const { data: created, error: ce } = await c.hub
    .from("trips")
    .select("id")
    .eq("group_id", c.token.group_id)
    .eq("created_by_token_id", c.token.id);
  if (ce && /created_by_token_id/i.test(ce.message || "")) {
    // Column not applied yet: fall back to trips this token's label created.
    const { data: byLabel } = await c.hub
      .from("trips")
      .select("id")
      .eq("group_id", c.token.group_id)
      .eq("created_by", c.token.label);
    for (const r of byLabel || []) found.add(r.id);
  } else if (ce) throw ce;
  else for (const r of created || []) found.add(r.id);
  return [...found];
}

function rpcFail(c: ParityCtx, error: { message?: string; code?: string } | null, fallback = "Something went wrong.") {
  const msg = String(error?.message || fallback);
  const low = msg.toLowerCase();
  if (/not_found|p0002/i.test(msg)) return c.json(c.req, 404, { error: "not_found", message: "Not found." });
  if (/store named that already exists/i.test(msg)) {
    return c.json(c.req, 400, { error: "duplicate_store", message: "A store with that name already exists." });
  }
  if (/already_member|23505/i.test(msg)) return c.json(c.req, 400, { error: "already_member", message: "That email already belongs to this group." });
  if (/too_many/i.test(msg)) return c.json(c.req, 400, { error: "limit", message: msg.replace(/^.*too_many[^\s]*:?\s*/i, "Limit reached. ") });
  if (/22023|required|must be|does not look/i.test(msg)) return c.json(c.req, 400, { error: "bad_request", message: msg });
  if (/not_allowed|42501/i.test(msg)) return c.json(c.req, 403, { error: "forbidden", message: "Not allowed." });
  console.error("lh-agent-api rpc", msg);
  return c.json(c.req, 500, { error: "failed", message: fallback, detail: msg.slice(0, 200) });
}

export function parseItemExtras(body: Record<string, unknown> | null | undefined, optionalText: ParityCtx["optionalText"]) {
  const patch: Record<string, unknown> = {};
  if (!body) return { patch };
  if (body.discreet !== undefined) {
    if (typeof body.discreet !== "boolean") return { error: { error: "bad_discreet", message: "discreet must be true or false." } };
    patch.discreet = body.discreet;
  }
  if (body.section !== undefined || body.category !== undefined) {
    const raw = body.section !== undefined ? body.section : body.category;
    if (raw === null || raw === "") patch.category = null;
    else if (typeof raw !== "string" || !SECTIONS.includes(raw)) {
      return { error: { error: "bad_section", message: `section must be one of: ${SECTIONS.filter((s) => s !== "Personal Care").join(", ")}.` } };
    } else patch.category = raw;
  }
  if (body.subsection !== undefined) {
    const sub = optionalText(body.subsection, "subsection", 80);
    if ("error" in sub) return { error: { error: "bad_subsection", message: sub.error } };
    patch.subsection = sub.value;
  }
  if (body.barcode !== undefined) {
    if (body.barcode === null || body.barcode === "") patch.barcode = null;
    else {
      const digits = String(body.barcode).replace(/\D/g, "");
      if (digits.length < 8 || digits.length > 14) return { error: { error: "bad_barcode", message: "barcode must be 8 to 14 digits." } };
      patch.barcode = digits;
    }
  }
  if (body.target_price !== undefined) {
    if (body.target_price === null || body.target_price === "") patch.target_price = null;
    else {
      const n = typeof body.target_price === "number" ? body.target_price : Number(body.target_price);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return { error: { error: "bad_price", message: "target_price must be a number from 0 to 1000000." } };
      patch.target_price = Math.round(n * 100) / 100;
    }
  }
  if (body.preferred_source !== undefined) {
    const src = optionalText(body.preferred_source, "preferred_source", 80);
    if ("error" in src) return { error: { error: "bad_source", message: src.error } };
    patch.preferred_source = src.value;
  }
  if (body.product_links !== undefined) {
    const links = parseProductLinks(body.product_links);
    if ("error" in links) return { error: links.error };
    patch.product_links = links.value;
  }
  if (body.category_source !== undefined && typeof body.category_source === "string") {
    if (!["ai", "local", "user", "barcode", "cache"].includes(body.category_source)) {
      return { error: { error: "bad_section", message: "category_source must be user, local, barcode, cache, or ai." } };
    }
    patch.category_source = body.category_source;
  } else if (patch.category !== undefined) {
    patch.category_source = "user";
  }
  return { patch };
}

function parseProductLinks(raw: unknown): { value: unknown[] } | { error: { error: string; message: string } } {
  if (raw === null) return { value: [] };
  if (!Array.isArray(raw)) return { error: { error: "bad_links", message: "product_links must be an array of URLs or {url, label} objects." } };
  if (raw.length > 10) return { error: { error: "bad_links", message: "product_links is limited to 10 links." } };
  const out: unknown[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const url = item.trim();
      if (!/^https?:\/\/\S{3,500}$/i.test(url)) return { error: { error: "bad_links", message: "Each product link must be an http(s) URL." } };
      out.push(url.slice(0, 500));
    } else if (item && typeof item === "object") {
      const url = String((item as { url?: unknown }).url || "").trim();
      const label = String((item as { label?: unknown }).label || "").trim().slice(0, 80);
      if (!/^https?:\/\/\S{3,500}$/i.test(url)) return { error: { error: "bad_links", message: "Each product link must be an http(s) URL." } };
      out.push(label ? { url: url.slice(0, 500), label } : { url: url.slice(0, 500) });
    } else {
      return { error: { error: "bad_links", message: "Each product link must be an http(s) URL." } };
    }
  }
  return { value: out };
}

function exportFull(c: ParityCtx, row: any, storeName: string | null = null) {
  return {
    ...c.exportItem({ ...row, store_name: storeName }),
    status: row.status || null,
    discreet: !!row.discreet,
    barcode: row.barcode || null,
    target_price: row.target_price == null ? null : Number(row.target_price),
    preferred_source: row.preferred_source || null,
    product_links: Array.isArray(row.product_links) ? row.product_links : [],
    list_id: row.list_id || null,
    list_name: row.list_name || null,
    list_kind: row.list_kind || null,
    created_by: row.created_by || null,
  };
}

async function storeNameOf(c: ParityCtx, storeId: string | null) {
  if (!storeId) return null;
  const { data } = await c.hub.from("stores").select("name").eq("id", storeId).maybeSingle();
  return data?.name || null;
}

async function loadOwnedItem(c: ParityCtx, itemId: string) {
  if (!UUID_RE.test(itemId)) return { code: 400 as const, body: { error: "bad_id", message: "id must be a uuid." } };
  const { data: item, error } = await c.hub.from("items").select(ITEM_SELECT).eq("id", itemId).maybeSingle();
  if (error) throw error;
  if (!item) return { code: 404 as const, body: { error: "not_found", message: "No item with that id." } };
  let { data: list } = await c.hub.from("lists").select("id, group_id, household_id, kind, name, visibility").eq("id", item.list_id).maybeSingle();
  if (!list) ({ data: list } = await c.hub.from("lists").select("id, household_id, kind, name, visibility").eq("id", item.list_id).maybeSingle());
  const gid = String((list && (list.group_id || list.household_id)) || "");
  if (!list || gid !== c.token.group_id) {
    return { code: 404 as const, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  if (!listVisibleToToken(c.token, list)) {
    return { code: 404 as const, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  return { code: 200 as const, item, list };
}

async function stampPurchase(c: ParityCtx, itemId: string) {
  await c.hub
    .from("purchases")
    .update({ created_by: c.token.label })
    .eq("item_id", itemId)
    .eq("source", "checkoff")
    .eq("created_by", "system")
    .gte("purchased_at", new Date(Date.now() - 24 * 3600 * 1000).toISOString())
    .then(() => {}, (err: unknown) => console.error("lh-agent-api purchase stamp", String(err)));
}

function inviteStatus(row: { used_at?: string | null; cancelled_at?: string | null; expires_at?: string | null }) {
  if (row.used_at) return "used";
  if (row.cancelled_at) return "cancelled";
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return "expired";
  return "pending";
}

function publicInvite(row: any, token?: string) {
  const out: Record<string, unknown> = {
    id: row.id,
    email: row.email || null,
    display_name: row.display_name || null,
    role: row.role || "member",
    status: inviteStatus(row),
    created_at: row.created_at,
    expires_at: row.expires_at,
    created_by: row.created_by_name || null,
  };
  if (token) out.token = token;
  return out;
}

export function parseRecipeText(text: string, titleHint = "") {
  const lines = String(text || "").split(/\n+/).map((s) => s.trim()).filter(Boolean);
  let title = titleHint;
  const ingredients: { name: string; quantity: string | null; note: string | null }[] = [];
  for (const line of lines) {
    if (/^#+\s*/.test(line)) {
      if (!title) title = line.replace(/^#+\s*/, "").slice(0, 120);
      continue;
    }
    if (/^(ingredients|directions|instructions|method|steps)\b/i.test(line)) continue;
    const cleaned = line.replace(/^[-*•]\s+/, "");
    const m = cleaned.match(/^(\d[\d\/.\s]*(?:cups?|tbsps?|tsps?|oz|lbs?|g|kg|ml|l|pinch(?:es)?|cloves?)?)\s+(.+)$/i);
    const quantity = m ? m[1].trim().slice(0, 60) : null;
    const rest = (m ? m[2] : cleaned).trim();
    const name = rest.replace(/\s+\(.+\)\s*$/, "").slice(0, 200);
    if (name.length < 2) continue;
    ingredients.push({ name, quantity, note: null });
    if (ingredients.length >= 80) break;
  }
  return { title: title || "Recipe", ingredients };
}

async function lookupBarcode(code: string) {
  const digits = String(code || "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 14) {
    return { http: 400, body: { found: false, error: "bad_code", message: "code must be 8 to 14 digits." } };
  }
  try {
    const r = await fetch(`https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(digits)}`, {
      headers: { Accept: "application/json", "User-Agent": "ListHubHomeBeta/1.0" },
    });
    const t = await r.text();
    let j: any = {};
    try {
      j = JSON.parse(t);
    } catch {
      j = {};
    }
    if (!(r.status === 429 || j.code === "EXCEED_LIMIT" || j.code === "TOO_FAST")) {
      const it = j?.items?.[0];
      if (r.ok && it) {
        return {
          http: 200,
          body: {
            found: true,
            code: digits,
            name: String(it.title || "").trim().slice(0, 200),
            brand: String(it.brand || "").trim().slice(0, 80),
            quantity: String(it.size || "").trim().slice(0, 60),
            source: "upcitemdb",
          },
        };
      }
    }
  } catch (err) {
    console.error("lh-agent-api upcitemdb", String(err));
  }
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(digits)}.json`, {
      headers: { Accept: "application/json", "User-Agent": "ListHubHomeBeta/1.0" },
    });
    const j = await r.json().catch(() => ({})) as any;
    const p = j && j.product;
    const name = String((p && (p.product_name || p.generic_name)) || "").trim();
    if (r.ok && j.status === 1 && name) {
      return {
        http: 200,
        body: {
          found: true,
          code: digits,
          name: name.slice(0, 200),
          brand: String(p.brands || "").split(",")[0].trim().slice(0, 80),
          quantity: String(p.quantity || "").trim().slice(0, 60),
          source: "openfoodfacts",
        },
      };
    }
  } catch (err) {
    console.error("lh-agent-api openfoodfacts", String(err));
  }
  return { http: 200, body: { found: false, code: digits, reason: "not_found" } };
}

export async function handleParity(c: ParityCtx): Promise<Response | null> {
  const { req, method, path, url, token } = c;

  if (method === "GET" && path === "/areas") {
    const { data, error } = await c.hub.from("areas").select("id, name, slug, sort_order, created_at").eq("group_id", token.group_id).order("sort_order");
    if (error) throw error;
    return c.json(req, 200, { areas: data || [] });
  }

  if (method === "POST" && path === "/areas") {
    const blocked = needWrite(c) || needGroupWide(c, "create areas");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name) return c.json(req, 400, { error: "bad_name", message: name.error });
    if (!name.value) return c.json(req, 400, { error: "bad_name", message: "name is required." });
    const { data, error } = await c.svc.rpc("lh_agent_create_area", { p_group_id: token.group_id, p_name: name.value, p_by: token.label });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  const areaPatch = path.match(/^\/areas\/([0-9a-f-]{36})$/i);
  if (method === "PATCH" && areaPatch) {
    const blocked = needWrite(c) || needGroupWide(c, "rename areas");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name || !name.value) return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
    const { data, error } = await c.svc.rpc("lh_agent_rename_area", { p_group_id: token.group_id, p_id: areaPatch[1], p_name: name.value });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "POST" && path === "/lists") {
    const blocked = needWrite(c) || needGroupWide(c, "create lists");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name) return c.json(req, 400, { error: "bad_name", message: name.error });
    if (!name.value) return c.json(req, 400, { error: "bad_name", message: "name is required." });
    const kind = typeof body?.kind === "string" ? body.kind.trim() : "needs";
    const areaId = typeof body?.area_id === "string" && UUID_RE.test(body.area_id) ? body.area_id : null;
    const { data, error } = await c.svc.rpc("lh_agent_create_list", {
      p_group_id: token.group_id,
      p_name: name.value,
      p_kind: kind,
      p_area_id: areaId,
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  const listOne = path.match(/^\/lists\/([0-9a-f-]{36})$/i);
  if (listOne && (method === "PATCH" || method === "DELETE")) {
    const blocked = needWrite(c) || needGroupWide(c, method === "DELETE" ? "delete lists" : "rename lists");
    if (blocked) return blocked;
    const got = await loadOwnedList(c, listOne[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    if (method === "DELETE") {
      if (isProtectedBuiltInList(got.list)) {
        return c.json(req, 400, {
          error: "protected_list",
          message: "The built-in List and Wishlist cannot be deleted. Rename or archive them, or delete a custom list.",
        });
      }
      const body = await req.json().catch(() => ({}));
      const q = (url.searchParams.get("confirm") || "").trim().toLowerCase();
      const confirm = body?.confirm === true || body?.confirm === "true" || q === "true" || q === "1" || q === "yes";
      const { data: itemRows, error: itemErr } = await c.hub.from("items").select("id").eq("list_id", got.list.id);
      if (itemErr) throw itemErr;
      const itemsDeleted = (itemRows || []).length;
      const preview = {
        list: { id: got.list.id, name: got.list.name, slug: got.list.slug, kind: got.list.kind },
        items: itemsDeleted,
        on_confirm: {
          items: "permanently deleted with the list",
          trips: "trip rows keep their name and are marked item_removed",
          list_scoped_tokens: "removed",
        },
      };
      if (!confirm) {
        return c.json(req, 409, {
          ok: false,
          error: "needs_confirm",
          message: `Deleting "${got.list.name}" needs confirm=true. This permanently deletes the list and its items.`,
          preview,
        });
      }
      const { data, error } = await c.hub
        .from("lists")
        .delete()
        .eq("id", got.list.id)
        .eq("group_id", token.group_id)
        .select("id, name, slug")
        .maybeSingle();
      if (error && /group_id/i.test(error.message || "")) {
        const retry = await c.hub.from("lists").delete().eq("id", got.list.id).select("id, name, slug").maybeSingle();
        if (retry.error) return rpcFail(c, retry.error);
        if (!retry.data) return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
        return c.json(req, 200, { ok: true, id: retry.data.id, name: retry.data.name, slug: retry.data.slug, deleted: true, items_deleted: itemsDeleted, preview });
      }
      if (error) return rpcFail(c, error);
      if (!data) return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
      return c.json(req, 200, { ok: true, id: data.id, name: data.name, slug: data.slug, deleted: true, items_deleted: itemsDeleted, preview });
    }
    const body = await req.json().catch(() => ({}));
    // INSTEAD OF UPDATE on lh_lists writes NEW.slug/kind/status/area_id as given.
    // Keep current values unless the body overrides them so a name-only patch cannot
    // wipe the slug (which would also drop built-in delete protection).
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
      slug: got.list.slug,
      name: got.list.name,
      kind: got.list.kind,
      status: got.list.status,
      area_id: got.list.area_id ?? null,
    };
    if (body.name !== undefined) {
      const name = c.optionalText(body.name, "name", 80);
      if ("error" in name || !name.value) {
        return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
      }
      patch.name = name.value;
    }
    if (body.status !== undefined) {
      const st = String(body.status || "").trim().toLowerCase();
      if (st !== "open" && st !== "archived") {
        return c.json(req, 400, { error: "bad_status", message: "status must be open or archived." });
      }
      patch.status = st;
    }
    if (body.area_id !== undefined) {
      if (body.area_id === null || body.area_id === "") {
        patch.area_id = null;
      } else {
        const areaId = String(body.area_id).trim();
        if (!UUID_RE.test(areaId)) return c.json(req, 400, { error: "bad_id", message: "area_id must be a uuid." });
        const { data: area } = await c.hub.from("areas").select("id, group_id, household_id").eq("id", areaId).maybeSingle();
        if (!area || gidOf(area) !== token.group_id) {
          return c.json(req, 404, { error: "not_found", message: "No area with that id for this token." });
        }
        patch.area_id = areaId;
      }
    }
    if (body.name === undefined && body.status === undefined && body.area_id === undefined) {
      return c.json(req, 400, { error: "bad_request", message: "Send name, status (open or archived), or area_id." });
    }
    let q = c.hub.from("lists").update(patch).eq("id", got.list.id).eq("group_id", token.group_id);
    let { data, error } = await q.select("id, name, slug, kind, status, area_id").maybeSingle();
    if (error && /group_id/i.test(error.message || "")) {
      ({ data, error } = await c.hub.from("lists").update(patch).eq("id", got.list.id).select("id, name, slug, kind, status, area_id").maybeSingle());
    }
    if (error) return rpcFail(c, error);
    if (!data) return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
    return c.json(req, 200, { ok: true, id: data.id, name: data.name, slug: data.slug, kind: data.kind, status: data.status, area_id: data.area_id || null });
  }

  if (method === "POST" && path === "/stores") {
    const blocked = needWrite(c) || needGroupWide(c, "add stores");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name) return c.json(req, 400, { error: "bad_name", message: name.error });
    if (!name.value) return c.json(req, 400, { error: "bad_name", message: "name is required." });
    const kind = typeof body?.kind === "string" ? body.kind.trim().slice(0, 32) : "other";
    const { data, error } = await c.svc.rpc("lh_agent_create_store", {
      p_group_id: token.group_id,
      p_name: name.value,
      p_kind: kind || "other",
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  const aisleMatch = path.match(/^\/stores\/([^/]+)\/aisles$/i);
  if (aisleMatch && (method === "GET" || method === "PUT" || method === "DELETE")) {
    const store = await c.resolveStore(token.group_id, decodeURIComponent(aisleMatch[1]));
    if (!store) return c.json(req, 404, { error: "not_found", message: "No store with that id, name, or slug." });
    if (method === "GET") {
      const { data, error } = await c.svc.rpc("lh_agent_aisle_order", { p_group_id: token.group_id, p_store_id: store.id });
      if (!error && data) return c.json(req, 200, data);
      const aisles = await c.loadAisleOrder(token.group_id, store.id);
      return c.json(req, 200, {
        store_id: store.id,
        store: store.name,
        aisles: aisles || [],
        source: aisles && aisles.length ? "group" : "default",
      });
    }
    const blocked = needWrite(c) || needGroupWide(c, method === "DELETE" ? "reset aisle order" : "set aisle order");
    if (blocked) return blocked;
    if (method === "DELETE") {
      const { data, error } = await c.svc.rpc("lh_agent_reset_aisle_order", {
        p_group_id: token.group_id,
        p_store_id: store.id,
        p_by: token.label,
      });
      if (error) return rpcFail(c, error);
      return c.json(req, 200, data);
    }
    const body = await req.json().catch(() => ({}));
    const aisles = Array.isArray(body?.aisles) ? body.aisles : null;
    if (!aisles) return c.json(req, 400, { error: "bad_aisles", message: "aisles must be an array of names." });
    if (aisles.length > 40) return c.json(req, 400, { error: "limit", message: "aisles is limited to 40 names." });
    const { data, error } = await c.svc.rpc("lh_agent_set_aisle_order", {
      p_group_id: token.group_id,
      p_store_id: store.id,
      p_aisles: aisles.map((a: unknown) => String(a)),
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  const storeOne = path.match(/^\/stores\/([^/]+)$/i);
  if (storeOne && (method === "PATCH" || method === "DELETE")) {
    const blocked = needWrite(c) || needGroupWide(c, method === "DELETE" ? "delete stores" : "rename stores");
    if (blocked) return blocked;
    const store = await c.resolveStore(token.group_id, decodeURIComponent(storeOne[1]));
    if (!store) return c.json(req, 404, { error: "not_found", message: "No store with that id, name, or slug." });
    if (method === "DELETE") {
      const body = await req.json().catch(() => ({}));
      const q = (url.searchParams.get("confirm") || "").trim().toLowerCase();
      const confirm = body?.confirm === true || body?.confirm === "true" || q === "true" || q === "1" || q === "yes";
      const { data, error } = await c.svc.rpc("lh_agent_delete_store", {
        p_group_id: token.group_id,
        p_store_id: store.id,
        p_confirm: confirm,
      });
      if (error) return rpcFail(c, error);
      if (data && data.ok === false && data.error === "needs_confirm") {
        return c.json(req, 409, data);
      }
      return c.json(req, 200, data);
    }
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name || !name.value) return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
    const { data, error } = await c.svc.rpc("lh_agent_rename_store", {
      p_group_id: token.group_id,
      p_store_id: store.id,
      p_name: name.value,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "POST" && path === "/items/batch") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || !items.length) return c.json(req, 400, { error: "bad_items", message: "items must be a non-empty array." });
    if (items.length > BATCH_MAX) return c.json(req, 400, { error: "limit", message: `items is limited to ${BATCH_MAX} per call.` });
    const added = [];
    for (const row of items) {
      const result = await c.addItem(token, { ...(row || {}), list_id: row?.list_id || body?.list_id });
      if (result.code !== 200) return c.json(req, result.code, { ...result.body as object, added });
      added.push((result.body as { item?: unknown }).item);
    }
    return c.json(req, 200, { ok: true, count: added.length, added_by: token.label, items: added });
  }

  if (method === "POST" && path === "/items/clear-done") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const listIn = typeof body?.list_id === "string" ? body.list_id.trim() : "";
    const lists = await c.loadGroupLists(token);
    let listIds = lists.filter((row) => row.kind !== "wish").map((row) => row.id);
    if (listIn) {
      if (!listIds.includes(listIn) || (token.list_id && token.list_id !== listIn)) {
        return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
      }
      listIds = [listIn];
    } else if (token.list_id) listIds = listIds.filter((id) => id === token.list_id);
    if (!listIds.length) return c.json(req, 200, { ok: true, updated: 0, by: token.label });
    const now = new Date().toISOString();
    const { data, error } = await c.hub
      .from("items")
      .update({ status: "bought", bought_at: now, updated_at: now, agent_by_token_id: token.id })
      .in("list_id", listIds)
      .in("status", ["checked", "have"])
      .select("id");
    if (error) throw error;
    return c.json(req, 200, { ok: true, updated: (data || []).length, by: token.label });
  }

  const itemGet = path.match(/^\/items\/([0-9a-f-]{36})$/i);
  if (method === "GET" && itemGet) {
    const got = await loadOwnedItem(c, itemGet[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const store = await storeNameOf(c, got.item.preferred_store_id);
    return c.json(req, 200, {
      item: exportFull(c, {
        ...got.item,
        list_name: got.list?.name || null,
        list_kind: got.list?.kind || null,
      }, store),
    });
  }

  if (method === "PATCH" && itemGet) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, itemGet[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const body = await req.json().catch(() => ({}));
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString(), agent_by_token_id: token.id };
    let destList = got.list;
    if (body.list_id !== undefined) {
      const destId = typeof body.list_id === "string" ? body.list_id.trim() : "";
      if (!UUID_RE.test(destId)) return c.json(req, 400, { error: "bad_id", message: "list_id must be a uuid." });
      if (token.list_id && (destId !== token.list_id || got.item.list_id !== token.list_id)) {
        return c.json(req, 403, { error: "forbidden", message: "This token is limited to one list and cannot move items into or out of another list." });
      }
      if (destId !== got.item.list_id) {
        const lists = await c.loadGroupLists(token);
        const dest = lists.find((row: { id: string }) => row.id === destId);
        if (!dest) return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
        patch.list_id = destId;
        destList = dest;
      }
    }
    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
      if (!name) return c.json(req, 400, { error: "bad_name", message: "name is required." });
      if (name.length > c.limits.name) return c.json(req, 400, { error: "bad_name", message: `name must be ${c.limits.name} characters or fewer.` });
      patch.name = name;
    }
    if (body.quantity !== undefined || body.qty !== undefined) {
      const qty = c.optionalText(body.quantity !== undefined ? body.quantity : body.qty, "quantity", c.limits.qty);
      if ("error" in qty) return c.json(req, 400, { error: "bad_quantity", message: qty.error });
      patch.qty = qty.value;
    }
    if (body.note !== undefined || body.notes !== undefined) {
      const note = c.optionalText(body.note !== undefined ? body.note : body.notes, "note", c.limits.note);
      if ("error" in note) return c.json(req, 400, { error: "bad_note", message: note.error });
      patch.notes = note.value;
    }
    if (body.store !== undefined) {
      if (body.store === null || body.store === "") patch.preferred_store_id = null;
      else {
        const storeIn = c.optionalText(body.store, "store", 80);
        if ("error" in storeIn) return c.json(req, 400, { error: "bad_store", message: storeIn.error });
        const store = storeIn.value ? await c.resolveStore(token.group_id, storeIn.value) : null;
        if (storeIn.value && !store) {
          const known = await c.loadGroupStores(token.group_id);
          const names = known.map((s: { name: string }) => s.name);
          return c.json(req, 400, { error: "unknown_store", message: `No store named "${storeIn.value}". Known stores: ${names.join(", ") || "none"}.`, stores: names });
        }
        patch.preferred_store_id = store ? store.id : null;
      }
    }
    const extra = parseItemExtras(body, c.optionalText);
    if ("error" in extra) return c.json(req, 400, extra.error);
    Object.assign(patch, extra.patch);
    const { data, error } = await c.hub.from("items").update(patch).eq("id", got.item.id).select(ITEM_SELECT).maybeSingle();
    if (error) throw error;
    const storeName = await storeNameOf(c, data.preferred_store_id);
    return c.json(req, 200, {
      ok: true,
      by: token.label,
      item: exportFull(c, {
        ...data,
        list_name: destList?.name || null,
        list_kind: destList?.kind || null,
      }, storeName),
    });
  }

  const checkMatch = path.match(/^\/items\/([0-9a-f-]{36})\/check$/i);
  if (method === "POST" && checkMatch) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, checkMatch[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const next = got.item.status === "needed" ? "checked" : "needed";
    const now = new Date().toISOString();
    const patch: Record<string, unknown> = { status: next, updated_at: now, agent_by_token_id: token.id };
    if (next === "checked") patch.bought_at = now;
    const { data, error } = await c.hub.from("items").update(patch).eq("id", got.item.id).select(ITEM_SELECT).maybeSingle();
    if (error) throw error;
    if (next === "checked") await stampPurchase(c, got.item.id);
    return c.json(req, 200, { ok: true, id: got.item.id, status: next, by: token.label, item: exportFull(c, data, await storeNameOf(c, data.preferred_store_id)) });
  }

  const findRemove = path.match(/^\/items\/([0-9a-f-]{36})\/finds\/([0-9a-f-]{36})\/remove$/i);
  if (method === "POST" && findRemove) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, findRemove[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const { data, error } = await c.hub.from("finds").delete().eq("id", findRemove[2]).eq("item_id", got.item.id).eq("group_id", token.group_id).select("id").maybeSingle();
    if (error) throw error;
    if (!data) return c.json(req, 404, { error: "not_found", message: "No find with that id." });
    return c.json(req, 200, { ok: true, id: data.id, removed: "deleted", removed_by: token.label });
  }

  const findsMatch = path.match(/^\/items\/([0-9a-f-]{36})\/finds$/i);
  if (findsMatch && (method === "GET" || method === "POST")) {
    const got = await loadOwnedItem(c, findsMatch[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    if (method === "GET") {
      const { data, error } = await c.hub
        .from("finds")
        .select("id, title, price, source, url, condition, notes, found_at, found_by, found_by_kind")
        .eq("item_id", got.item.id)
        .eq("group_id", token.group_id)
        .order("found_at", { ascending: false })
        .limit(FINDS_MAX);
      if (error) throw error;
      return c.json(req, 200, { item_id: got.item.id, finds: data || [] });
    }
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const title = c.optionalText(body?.title, "title", 200);
    if ("error" in title) return c.json(req, 400, { error: "bad_title", message: title.error });
    if (!title.value) return c.json(req, 400, { error: "bad_title", message: "title is required." });
    let price: number | null = null;
    if (body?.price !== undefined && body.price !== null && body.price !== "") {
      const n = typeof body.price === "number" ? body.price : Number(body.price);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return c.json(req, 400, { error: "bad_price", message: "price must be a number from 0 to 1000000." });
      price = Math.round(n * 100) / 100;
    }
    const source = c.optionalText(body?.source, "source", 80);
    if ("error" in source) return c.json(req, 400, { error: "bad_source", message: source.error });
    const urlIn = c.optionalText(body?.url, "url", 500);
    if ("error" in urlIn) return c.json(req, 400, { error: "bad_url", message: urlIn.error });
    if (urlIn.value && !/^https?:\/\//i.test(urlIn.value)) return c.json(req, 400, { error: "bad_url", message: "url must be http(s)." });
    const cond = typeof body?.condition === "string" ? body.condition.trim().toLowerCase() : "";
    if (cond && !["new", "used", "refurb"].includes(cond)) return c.json(req, 400, { error: "bad_condition", message: "condition must be new, used, or refurb." });
    const notes = c.optionalText(body?.notes, "notes", 240);
    if ("error" in notes) return c.json(req, 400, { error: "bad_note", message: notes.error });
    const { data, error } = await c.hub
      .from("finds")
      .insert({
        item_id: got.item.id,
        group_id: token.group_id,
        title: title.value,
        price,
        source: source.value,
        url: urlIn.value,
        condition: cond || null,
        notes: notes.value,
        found_by: token.label,
        found_by_kind: "assistant",
      })
      .select("id, title, price, source, url, condition, notes, found_at, found_by")
      .single();
    if (error) throw error;
    return c.json(req, 200, { ok: true, found_by: token.label, find: data });
  }

  const findReqAction = path.match(/^\/items\/([0-9a-f-]{36})\/find-request\/(pause|resume|cancel)$/i);
  if (method === "POST" && findReqAction) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, findReqAction[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const action = findReqAction[2].toLowerCase();
    const { data: existing } = await c.hub.from("find_requests").select("id, status").eq("item_id", got.item.id).eq("group_id", token.group_id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!existing) return c.json(req, 404, { error: "not_found", message: "No find request for that item." });
    if (action === "resume" && !["paused", "pending"].includes(existing.status)) {
      return c.json(req, 400, { error: "bad_status", message: "Only paused or pending requests can be resumed." });
    }
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (action === "pause") patch.status = "paused";
    else if (action === "cancel") patch.status = "cancelled";
    else {
      patch.status = "pending";
      patch.next_run_at = new Date().toISOString();
    }
    const { data, error } = await c.hub.from("find_requests").update(patch).eq("id", existing.id).select("id, status, frequency, max_price, condition_pref, notes, next_run_at, assigned_token_id").maybeSingle();
    if (error) throw error;
    if (action === "resume") kickDeliverPending(c.svc, { groupId: token.group_id });
    return c.json(req, 200, { ok: true, by: token.label, find_request: data });
  }

  const findReqMatch = path.match(/^\/items\/([0-9a-f-]{36})\/find-request$/i);
  if (findReqMatch && (method === "GET" || method === "POST")) {
    const got = await loadOwnedItem(c, findReqMatch[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    if (method === "GET") {
      const { data, error } = await c.hub
        .from("find_requests")
        .select("id, frequency, max_price, condition_pref, notes, status, last_run_at, next_run_at, last_summary, requested_by, created_at, assigned_token_id, fetched_at, fetched_by_token_id, webhook_last_ok, webhook_last_attempt_at, webhook_last_status_code")
        .eq("item_id", got.item.id)
        .eq("group_id", token.group_id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return c.json(req, 200, { item_id: got.item.id, find_request: data || null });
    }
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const frequency = String(body?.frequency || "once").trim().toLowerCase();
    if (!["once", "daily", "weekly"].includes(frequency)) return c.json(req, 400, { error: "bad_frequency", message: "frequency must be once, daily, or weekly." });
    let maxPrice: number | null = null;
    if (body?.max_price !== undefined && body.max_price !== null && body.max_price !== "") {
      const n = typeof body.max_price === "number" ? body.max_price : Number(body.max_price);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return c.json(req, 400, { error: "bad_price", message: "max_price must be a number from 0 to 1000000." });
      maxPrice = Math.round(n * 100) / 100;
    }
    const cond = typeof body?.condition === "string" ? body.condition.trim().toLowerCase() : typeof body?.condition_pref === "string" ? body.condition_pref.trim().toLowerCase() : "";
    if (cond && !["new", "used", "any"].includes(cond)) return c.json(req, 400, { error: "bad_condition", message: "condition must be new, used, or any." });
    const notes = c.optionalText(body?.notes, "notes", 240);
    if ("error" in notes) return c.json(req, 400, { error: "bad_note", message: notes.error });
    let assigned: string | null = null;
    if (body?.assigned_token_id) {
      const id = String(body.assigned_token_id);
      if (!UUID_RE.test(id)) return c.json(req, 400, { error: "bad_token", message: "assigned_token_id must be a uuid." });
      assigned = id;
    }
    const { data, error } = await c.hub
      .from("find_requests")
      .insert({
        group_id: token.group_id,
        item_id: got.item.id,
        requested_by: token.label,
        frequency,
        max_price: maxPrice,
        condition_pref: cond || null,
        notes: notes.value,
        status: "pending",
        next_run_at: new Date().toISOString(),
        assigned_token_id: assigned,
      })
      .select("id, frequency, max_price, condition_pref, notes, status, requested_by, created_at, assigned_token_id, next_run_at")
      .single();
    if (error) throw error;
    kickDeliverPending(c.svc, { groupId: token.group_id });
    return c.json(req, 200, { ok: true, requested_by: token.label, find_request: data });
  }

  if (method === "GET" && path === "/find-requests") {
    const due = String(url.searchParams.get("due") || "1") !== "0";
    const statusFilter = String(url.searchParams.get("status") || (due ? "" : "open")).toLowerCase();
    let q = c.hub
      .from("find_requests")
      .select("id, item_id, frequency, max_price, condition_pref, notes, status, last_run_at, next_run_at, last_summary, requested_by, created_at, assigned_token_id, fetched_at, fetched_by_token_id, webhook_last_ok")
      .eq("group_id", token.group_id)
      .order("created_at", { ascending: false })
      .limit(80);
    if (statusFilter === "open") q = q.in("status", ["pending", "active", "paused"]);
    else if (["pending", "active", "paused", "done", "cancelled"].includes(statusFilter)) q = q.eq("status", statusFilter);
    else q = q.in("status", ["pending", "active"]);
    const { data, error } = await q;
    if (error) throw error;
    let rows = data || [];
    if (due) {
      const now = Date.now();
      rows = rows.filter((r: any) => r.status === "pending" || (r.status === "active" && r.next_run_at && new Date(r.next_run_at).getTime() <= now));
    }
    if (token.list_id) {
      const ids = await tokenListItemIds(c);
      const allow = new Set(ids || []);
      rows = rows.filter((r: any) => allow.has(r.item_id));
    } else {
      const allow = await groupVisibleItemIds(c);
      rows = rows.filter((r: any) => r.item_id && allow.has(r.item_id));
    }
    const itemIds = [...new Set(rows.map((r: any) => r.item_id).filter(Boolean))];
    let names: Record<string, string> = {};
    if (itemIds.length) {
      const { data: items } = await c.hub.from("items").select("id, name").in("id", itemIds);
      for (const it of items || []) names[it.id] = it.name;
    }
    for (const row of rows) {
      if (row.status === "pending" || row.status === "active") {
        const stamped = await c.svc.rpc("lh_claim_find_request", { p_request_id: row.id, p_token_id: token.id });
        if (!stamped.error && stamped.data) {
          const data = stamped.data as { fetched_at?: string; fetched_by_token_id?: string };
          if (data.fetched_at) row.fetched_at = data.fetched_at;
          if (data.fetched_by_token_id) row.fetched_by_token_id = data.fetched_by_token_id;
        }
      }
    }
    return c.json(req, 200, {
      count: rows.length,
      due,
      find_requests: rows.map((r: any) => ({
        ...r,
        item_name: names[r.item_id] || null,
      })),
    });
  }

  const findAck = path.match(/^\/find-requests\/([0-9a-f-]{36})\/ack$/i);
  if (method === "POST" && findAck) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const claimed = await c.svc.rpc("lh_claim_find_request", { p_request_id: findAck[1], p_token_id: token.id });
    if (claimed.error) {
      const msg = String(claimed.error.message || claimed.error);
      if (/not_found/i.test(msg)) return c.json(req, 404, { error: "not_found", message: "No find request with that id." });
      if (/not_runnable/i.test(msg)) return c.json(req, 400, { error: "bad_status", message: "Only pending or active requests can be acknowledged." });
      throw claimed.error;
    }
    return c.json(req, 200, { ok: true, by: token.label, find_request: claimed.data });
  }

  const findComplete = path.match(/^\/find-requests\/([0-9a-f-]{36})\/complete$/i);
  if (method === "POST" && findComplete) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const summary = c.optionalText(body?.summary, "summary", 240);
    if ("error" in summary) return c.json(req, 400, { error: "bad_note", message: summary.error });
    const { data: existing } = await c.hub.from("find_requests").select("id, group_id, item_id, status").eq("id", findComplete[1]).eq("group_id", token.group_id).maybeSingle();
    if (!existing) return c.json(req, 404, { error: "not_found", message: "No find request with that id." });
    if (token.list_id) {
      const got = await loadOwnedItem(c, existing.item_id);
      if (got.code !== 200) return c.json(req, got.code, got.body);
    }
    const done = await c.svc.rpc("lh_complete_find_run", { p_request_id: existing.id, p_summary: summary.value });
    if (done.error) {
      const msg = String(done.error.message || done.error);
      if (/not_runnable/i.test(msg)) return c.json(req, 400, { error: "bad_status", message: "Only pending or active requests can be completed." });
      throw done.error;
    }
    const row = Array.isArray(done.data) ? done.data[0] : done.data;
    return c.json(req, 200, { ok: true, by: token.label, find_request: row });
  }

  if ((method === "PUT" || method === "POST") && path === "/me/webhook") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    if (!url) return c.json(req, 400, { error: "bad_url", message: "url is required and must be https." });
    const set = await c.svc.rpc("lh_agent_set_webhook", { p_token_id: token.id, p_url: url });
    if (set.error) {
      const msg = String(set.error.message || set.error);
      if (/https|private/i.test(msg)) return c.json(req, 400, { error: "bad_url", message: "url must be https and must not point at a private address." });
      throw set.error;
    }
    return c.json(req, 200, set.data);
  }

  if (method === "DELETE" && path === "/me/webhook") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const cleared = await c.svc.rpc("lh_agent_clear_webhook", { p_token_id: token.id });
    if (cleared.error) throw cleared.error;
    return c.json(req, 200, cleared.data);
  }

  if (method === "GET" && path === "/members") {
    const blocked = needGroupWide(c, "list members");
    if (blocked) return blocked;
    const { data, error } = await c.hub.from("members").select("display_name, role, created_at").eq("group_id", token.group_id).order("created_at");
    if (error) throw error;
    return c.json(req, 200, { members: (data || []).map((m: any) => ({ display_name: m.display_name, role: m.role, created_at: m.created_at })) });
  }

  if (method === "GET" && path === "/invites") {
    const blocked = needGroupWide(c, "list invites");
    if (blocked) return blocked;
    const { data, error } = await c.hub
      .from("group_invites")
      .select("id, email, display_name, role, created_by_name, created_at, expires_at, used_at, cancelled_at")
      .eq("group_id", token.group_id)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw error;
    return c.json(req, 200, { invites: (data || []).map((row: any) => publicInvite(row)) });
  }

  if (method === "POST" && path === "/invites") {
    const blocked = needWrite(c) || needGroupWide(c, "create invites");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const email = body?.email == null || body.email === "" ? null : String(body.email).trim().slice(0, 200);
    const display = body?.display_name == null ? null : String(body.display_name).trim().slice(0, 80);
    const { data, error } = await c.svc.rpc("lh_agent_create_invite", {
      p_group_id: token.group_id,
      p_email: email,
      p_display_name: display,
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { ok: true, ...data, created_by: token.label });
  }

  const inviteAction = path.match(/^\/invites\/([0-9a-f-]{36})\/(cancel|resend)$/i);
  if (method === "POST" && inviteAction) {
    const blocked = needWrite(c) || needGroupWide(c, "manage invites");
    if (blocked) return blocked;
    const fn = inviteAction[2].toLowerCase() === "cancel" ? "lh_agent_cancel_invite" : "lh_agent_resend_invite";
    const args: Record<string, unknown> = { p_group_id: token.group_id, p_invite_id: inviteAction[1] };
    if (fn === "lh_agent_resend_invite") args.p_by = token.label;
    const { data, error } = await c.svc.rpc(fn, args);
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "GET" && path === "/trips") {
    const scopedIds = await tripIdsForTokenList(c);
    if (scopedIds && !scopedIds.length) return c.json(req, 200, { trips: [] });
    const include = (url.searchParams.get("include") || "").toLowerCase();
    let q = c.hub
      .from("trips")
      .select("id, store_id, store_name, status, created_by, created_at, completed_at, notes, created_by_token_id")
      .eq("group_id", token.group_id)
      .order("created_at", { ascending: false })
      .limit(30);
    if (include !== "cancelled") q = q.neq("status", "cancelled");
    if (scopedIds) q = q.in("id", scopedIds);
    const { data, error } = await q;
    if (error && /created_by_token_id/i.test(error.message || "")) {
      let q2 = c.hub
        .from("trips")
        .select("id, store_id, store_name, status, created_by, created_at, completed_at, notes")
        .eq("group_id", token.group_id)
        .order("created_at", { ascending: false })
        .limit(30);
      if (include !== "cancelled") q2 = q2.neq("status", "cancelled");
      if (scopedIds) q2 = q2.in("id", scopedIds);
      const retry = await q2;
      if (retry.error) throw retry.error;
      return c.json(req, 200, { trips: retry.data || [] });
    }
    if (error) throw error;
    return c.json(req, 200, { trips: data || [] });
  }

  if (method === "POST" && path === "/trips") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const storeIn = c.optionalText(body?.store, "store", 80);
    if ("error" in storeIn) return c.json(req, 400, { error: "bad_store", message: storeIn.error });
    if (!storeIn.value) return c.json(req, 400, { error: "bad_store", message: "store is required (name, slug, or id)." });
    const store = await c.resolveStore(token.group_id, storeIn.value);
    if (!store) return c.json(req, 400, { error: "unknown_store", message: `No store named "${storeIn.value}".` });
    const notes = c.optionalText(body?.notes, "notes", 240);
    if ("error" in notes) return c.json(req, 400, { error: "bad_note", message: notes.error });
    const created = await c.svc.rpc("lh_agent_create_trip", {
      p_group_id: token.group_id,
      p_store_id: store.id,
      p_store_name: store.name,
      p_by: token.label,
      p_notes: notes.value,
      p_token_id: token.id,
    });
    if (created.error) return rpcFail(c, created.error);
    const trip = created.data;
    const itemIds = Array.isArray(body?.item_ids) ? body.item_ids.map((id: unknown) => String(id)).filter((id: string) => UUID_RE.test(id)) : [];
    const listIdsRaw = Array.isArray(body?.list_ids) ? body.list_ids.map((id: unknown) => String(id)).filter((id: string) => UUID_RE.test(id)) : [];
    if (itemIds.length > 80) return c.json(req, 400, { error: "limit", message: "item_ids is limited to 80." });
    if (listIdsRaw.length > 30) return c.json(req, 400, { error: "limit", message: "list_ids is limited to 30." });
    const fromLists: string[] = [];
    if (listIdsRaw.length) {
      const lists = await c.loadGroupLists(token);
      const allowed = new Set(lists.map((row: { id: string }) => row.id));
      for (const lid of listIdsRaw) {
        if (!allowed.has(lid) || (token.list_id && token.list_id !== lid)) {
          return c.json(req, 404, { error: "not_found", message: "No list with that id for this token." });
        }
      }
      const { data: extras, error: le } = await c.hub
        .from("items")
        .select("id")
        .in("list_id", listIdsRaw)
        .eq("status", "needed");
      if (le) throw le;
      for (const row of extras || []) fromLists.push(row.id);
    }
    const combined = [...new Set([...itemIds, ...fromLists])];
    if (combined.length > 80) return c.json(req, 400, { error: "limit", message: "A trip is limited to 80 items." });
    if (combined.length) {
      const added = await addTripItems(c, trip.id, combined);
      if (added.error) return c.json(req, added.error.code, added.error.body);
    }
    const items = await loadTripItems(c, trip.id);
    return c.json(req, 200, { ok: true, created_by: token.label, trip, items });
  }

  const tripItemCheck = path.match(/^\/trips\/([0-9a-f-]{36})\/items\/([0-9a-f-]{36})\/check$/i);
  if (method === "POST" && tripItemCheck) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const trip = await loadOwnedTrip(c, tripItemCheck[1]);
    if (trip.code !== 200) return c.json(req, trip.code, trip.body);
    const { data: row, error } = await c.hub.from("trip_items").select("id, checked").eq("id", tripItemCheck[2]).eq("trip_id", trip.trip.id).maybeSingle();
    if (error) throw error;
    if (!row) return c.json(req, 404, { error: "not_found", message: "No trip item with that id." });
    const next = !row.checked;
    const { data, error: ue } = await c.hub
      .from("trip_items")
      .update({ checked: next, checked_at: next ? new Date().toISOString() : null })
      .eq("id", row.id)
      .select("id, name, qty, checked, checked_at, item_id")
      .maybeSingle();
    if (ue) throw ue;
    if (next && data?.item_id) {
      const owned = await loadOwnedItem(c, data.item_id);
      if (owned.code === 200 && owned.item.status === "needed") {
        await c.hub.from("items").update({ status: "checked", updated_at: new Date().toISOString() }).eq("id", data.item_id);
      }
    }
    return c.json(req, 200, { ok: true, by: token.label, item: data });
  }

  const tripItems = path.match(/^\/trips\/([0-9a-f-]{36})\/items$/i);
  if (method === "POST" && tripItems) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const trip = await loadOwnedTrip(c, tripItems[1]);
    if (trip.code !== 200) return c.json(req, trip.code, trip.body);
    if (trip.trip.status !== "active") return c.json(req, 400, { error: "bad_status", message: "Trip is not active." });
    const body = await req.json().catch(() => ({}));
    const itemIds = Array.isArray(body?.item_ids) ? body.item_ids.map((id: unknown) => String(id)).filter((id: string) => UUID_RE.test(id)) : [];
    const name = c.optionalText(body?.name, "name", c.limits.name);
    if ("error" in name) return c.json(req, 400, { error: "bad_name", message: name.error });
    if (itemIds.length) {
      if (itemIds.length > 80) return c.json(req, 400, { error: "limit", message: "item_ids is limited to 80." });
      const added = await addTripItems(c, trip.trip.id, itemIds);
      if (added.error) return c.json(req, added.error.code, added.error.body);
      return c.json(req, 200, { ok: true, added: added.count, by: token.label, items: await loadTripItems(c, trip.trip.id) });
    }
    if (name.value) {
      const qty = c.optionalText(body?.quantity ?? body?.qty, "quantity", c.limits.qty);
      if ("error" in qty) return c.json(req, 400, { error: "bad_quantity", message: qty.error });
      const existing = await loadTripItems(c, trip.trip.id);
      const { data, error } = await c.svc.rpc("lh_agent_add_trip_one_off", {
        p_group_id: token.group_id,
        p_trip_id: trip.trip.id,
        p_name: name.value,
        p_qty: qty.value,
        p_sort: existing.length,
      });
      if (error) return rpcFail(c, error);
      return c.json(req, 200, { ok: true, added: 1, one_off: true, by: token.label, item: data, items: await loadTripItems(c, trip.trip.id) });
    }
    return c.json(req, 400, { error: "bad_items", message: "item_ids or name is required." });
  }

  const tripAction = path.match(/^\/trips\/([0-9a-f-]{36})\/(complete|cancel)$/i);
  if (method === "POST" && tripAction) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const trip = await loadOwnedTrip(c, tripAction[1]);
    if (trip.code !== 200) return c.json(req, trip.code, trip.body);
    if (trip.trip.status !== "active") return c.json(req, 400, { error: "bad_status", message: "Trip is not active." });
    if (tripAction[2].toLowerCase() === "cancel") {
      const { data, error } = await c.hub.from("trips").update({ status: "cancelled" }).eq("id", trip.trip.id).select("id, status, store_name, created_by").maybeSingle();
      if (error) throw error;
      return c.json(req, 200, { ok: true, trip: data, by: token.label });
    }
    const items = await loadTripItems(c, trip.trip.id);
    const checked = items.filter((row: any) => row.checked && row.item_id);
    const now = new Date().toISOString();
    for (const row of checked) {
      const owned = await loadOwnedItem(c, row.item_id);
      if (owned.code !== 200) continue;
      await c.hub.from("items").update({ status: "bought", bought_at: now, updated_at: now, trip_id: trip.trip.id, agent_by_token_id: token.id }).eq("id", row.item_id);
      await stampPurchase(c, row.item_id);
    }
    const { data, error } = await c.hub
      .from("trips")
      .update({ status: "done", completed_at: now })
      .eq("id", trip.trip.id)
      .select("id, status, store_name, completed_at, created_by")
      .maybeSingle();
    if (error) throw error;
    if (trip.trip.store_id) {
      const learned = await c.svc.rpc("lh_agent_refresh_learned_aisles", { p_group_id: token.group_id, p_store_id: trip.trip.store_id });
      if (learned.error) console.error("lh-agent-api refresh aisles", learned.error.message || learned.error);
    }
    return c.json(req, 200, { ok: true, bought: checked.length, left_on_list: items.length - checked.length, by: token.label, trip: data });
  }

  const tripGet = path.match(/^\/trips\/([0-9a-f-]{36})$/i);
  if (method === "GET" && tripGet) {
    const trip = await loadOwnedTrip(c, tripGet[1]);
    if (trip.code !== 200) return c.json(req, trip.code, trip.body);
    let items = await loadTripItems(c, trip.trip.id);
    const ids = await tokenListItemIds(c);
    if (ids && trip.trip.created_by_token_id !== token.id) {
      items = items.filter((row: any) => (row.item_id && ids.includes(row.item_id)) || row.item_removed);
    }
    return c.json(req, 200, { trip: trip.trip, items });
  }
  if (method === "DELETE" && tripGet) {
    const blocked = needWrite(c) || needGroupWide(c, "delete trips");
    if (blocked) return blocked;
    const trip = await loadOwnedTrip(c, tripGet[1]);
    if (trip.code !== 200) return c.json(req, trip.code, trip.body);
    const { data, error } = await c.svc.rpc("lh_agent_delete_trip", { p_group_id: token.group_id, p_trip_id: trip.trip.id });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "GET" && path === "/recents") {
    const limit = Math.min(80, Math.max(1, Number(url.searchParams.get("limit") || 40) || 40));
    const { data, error } = await c.svc.rpc("lh_agent_recents", {
      p_group_id: token.group_id,
      p_list_id: token.list_id || null,
      p_limit: limit,
    });
    if (error) return rpcFail(c, error);
    let recents = Array.isArray(data) ? data : [];
    if (!token.list_id) {
      const lists = await c.loadGroupLists(token);
      const allow = new Set(lists.map((row: { id: string }) => row.id));
      recents = recents.filter((row: { list_id?: string | null }) => !row.list_id || allow.has(row.list_id));
    }
    return c.json(req, 200, { recents });
  }

  if (method === "GET" && path === "/history") {
    const limit = Math.min(HISTORY_MAX, Math.max(1, Number(url.searchParams.get("limit") || 50) || 50));
    const before = (url.searchParams.get("before") || "").trim();
    const ids = await tokenListItemIds(c);
    if (ids && !ids.length) return c.json(req, 200, { purchases: [], next_before: null });
    let q = c.hub
      .from("purchases")
      .select("id, item_id, name, qty, store_name, source, purchased_at, created_by, category, subsection, price, order_ref")
      .eq("group_id", token.group_id)
      .order("purchased_at", { ascending: false })
      .limit(limit);
    if (before) {
      const at = new Date(before);
      if (Number.isNaN(at.getTime())) return c.json(req, 400, { error: "bad_cursor", message: "before must be an ISO timestamp from next_before." });
      q = q.lt("purchased_at", at.toISOString());
    }
    if (ids) q = q.in("item_id", ids);
    const { data, error } = await q;
    const visibleItems = ids ? null : await groupVisibleItemIds(c);
    const keepPurchase = (row: { item_id?: string | null }) => !visibleItems || !row.item_id || visibleItems.has(row.item_id);
    if (error && /price|order_ref/i.test(error.message || "")) {
      let q2 = c.hub
        .from("purchases")
        .select("id, item_id, name, qty, store_name, source, purchased_at, created_by, category, subsection")
        .eq("group_id", token.group_id)
        .order("purchased_at", { ascending: false })
        .limit(limit);
      if (before) q2 = q2.lt("purchased_at", new Date(before).toISOString());
      if (ids) q2 = q2.in("item_id", ids);
      const retry = await q2;
      if (retry.error) throw retry.error;
      const rows = (retry.data || []).filter(keepPurchase);
      return c.json(req, 200, { purchases: rows, next_before: rows.length === limit ? rows[rows.length - 1].purchased_at : null });
    }
    if (error) throw error;
    const rows = (data || []).filter(keepPurchase);
    return c.json(req, 200, { purchases: rows, next_before: rows.length === limit ? rows[rows.length - 1].purchased_at : null });
  }

  if (method === "POST" && path === "/purchases/import") {
    const blocked = needWrite(c) || needGroupWide(c, "import purchase history");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const rows = Array.isArray(body?.rows) ? body.rows : Array.isArray(body) ? body : null;
    if (!rows || !rows.length) return c.json(req, 400, { error: "bad_rows", message: "Send { rows: [...] } with 1 to 200 purchase rows." });
    if (rows.length > IMPORT_MAX) return c.json(req, 400, { error: "limit", message: `import is limited to ${IMPORT_MAX} rows. Split a larger receipt into batches.` });
    const stores = await c.loadGroupStores(token.group_id);
    const names = stores.map((s: { name: string }) => s.name);
    const skipIn = (Array.isArray(body?.skip)
      ? body.skip.map((s: unknown) => String(s || "").trim()).filter(Boolean)
      : []).slice(0, IMPORT_SKIP_MAX);
    const dryRun = body?.dry_run === true || body?.dryRun === true;
    const cleaned: ImportCleanRow[] = [];
    const rejected: { index: number; error: string; message: string }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] && typeof rows[i] === "object" ? rows[i] : {};
      const item = c.optionalText(row.item !== undefined ? row.item : row.name, "item", c.limits.name);
      if ("error" in item || !item.value) {
        rejected.push({ index: i, error: "bad_name", message: `rows[${i}]: item is required.` });
        continue;
      }
      const storeIn = c.optionalText(row.store, "store", 80);
      if ("error" in storeIn || !storeIn.value) {
        rejected.push({ index: i, error: "bad_store", message: `rows[${i}]: store is required.` });
        continue;
      }
      const store = await c.resolveStore(token.group_id, storeIn.value);
      if (!store) {
        rejected.push({ index: i, error: "unknown_store", message: `rows[${i}]: No store named "${storeIn.value}". Known stores: ${names.join(", ") || "none"}.` });
        continue;
      }
      const at = parseImportDate(row.purchased_at);
      if ("error" in at) {
        rejected.push({ index: i, error: at.code, message: `rows[${i}]: ${at.error}` });
        continue;
      }
      const qtyRaw = row.qty !== undefined ? row.qty : row.quantity;
      const qty = c.optionalText(qtyRaw, "quantity", c.limits.qty);
      if ("error" in qty) {
        rejected.push({ index: i, error: "bad_quantity", message: `rows[${i}]: ${qty.error}` });
        continue;
      }
      const orderRef = c.optionalText(row.order_ref, "order_ref", 200);
      if ("error" in orderRef) {
        rejected.push({ index: i, error: "bad_order_ref", message: `rows[${i}]: ${orderRef.error}` });
        continue;
      }
      let price: number | null = null;
      if (row.price !== undefined && row.price !== null && row.price !== "") {
        const n = typeof row.price === "number" ? row.price : Number(row.price);
        if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
          rejected.push({ index: i, error: "bad_price", message: `rows[${i}]: price must be a number from 0 to 1000000 (0 is allowed).` });
          continue;
        }
        price = Math.round(n * 100) / 100;
      }
      let itemId: string | null = null;
      if (row.item_id) {
        const id = String(row.item_id).trim();
        if (!UUID_RE.test(id)) {
          rejected.push({ index: i, error: "bad_item_id", message: `rows[${i}]: item_id must be a uuid.` });
          continue;
        }
        itemId = id;
      }
      cleaned.push({
        item: item.value,
        store: store.id,
        purchased_at: at.value,
        qty: qty.value,
        price,
        order_ref: orderRef.value,
        item_id: itemId,
        index: i,
      });
    }
    const collapsed = collapseImportRows(cleaned);
    if (!collapsed.length) {
      return c.json(req, 200, {
        ok: true,
        dry_run: dryRun,
        imported: 0,
        skipped: 0,
        matched: [],
        unmatched: [],
        ambiguous: [],
        skipped_rows: [],
        rejected,
        purchases: [],
        by: token.label,
      });
    }
    const { data, error } = await c.svc.rpc("lh_agent_import_purchases", {
      p_group_id: token.group_id,
      p_rows: collapsed.map(({ index: _i, ...row }) => row),
      p_by: token.label,
      p_list_id: null,
      p_dry_run: dryRun,
      p_skip: skipIn,
    });
    if (error) return rpcFail(c, error);
    const payload = data && typeof data === "object" ? { ...data } : {};
    payload.rejected = [...rejected, ...(Array.isArray(payload.rejected) ? payload.rejected : [])];
    payload.by = token.label;
    return c.json(req, 200, payload);
  }

  if (method === "GET" && path === "/repurchase") {
    const { data, error } = await c.svc.rpc("lh_agent_repurchase", {
      p_group_id: token.group_id,
      p_list_id: token.list_id || null,
    });
    if (error) return rpcFail(c, error);
    const items = (data || []).map((row: any) => {
      const snoozed = !!(row.snooze_until && Date.parse(String(row.snooze_until)) > Date.now());
      const neverAsk = !!row.never_ask;
      const stale = !!row.stale;
      const aliases = Array.isArray(row.aliases) ? row.aliases.map(String) : [];
      const { possible_duplicates: _dups, ...rest } = row;
      return {
        ...rest,
        stale,
        aliases,
        nudge: !!(row.due && !row.on_list && !neverAsk && !snoozed && !stale),
        never_ask: neverAsk,
        snoozed,
      };
    });
    return c.json(req, 200, { items });
  }

  if (method === "GET" && path === "/possible-duplicates") {
    const name = String(c.url.searchParams.get("name") || "").trim();
    if (!name) {
      return c.json(req, 400, { error: "bad_name", message: "name is required." });
    }
    const { data, error } = await c.svc.rpc("lh_agent_possible_duplicates", {
      p_group_id: token.group_id,
      p_name: name,
      p_list_id: token.list_id || null,
    });
    if (error) return rpcFail(c, error);
    const names = Array.isArray(data?.names) ? data.names.map(String) : [];
    return c.json(req, 200, { name, names });
  }

  if (method === "GET" && path === "/aliases") {
    const { data, error } = await c.svc.rpc("lh_agent_item_aliases", { p_group_id: token.group_id });
    if (error) return rpcFail(c, error);
    let aliases = data || [];
    if (token.list_id) {
      const { data: items } = await c.hub.from("items").select("name").eq("list_id", token.list_id);
      const keys = new Set((items || []).map((row: { name: string }) => purchaseNameKey(row.name)).filter(Boolean));
      aliases = aliases.filter((a: { from?: string; from_key?: string; to?: string; to_key?: string }) =>
        keys.has(purchaseNameKey(a.from_key || a.from || "")) ||
        keys.has(purchaseNameKey(a.to_key || a.to || "")));
    }
    return c.json(req, 200, { aliases });
  }
  if (method === "POST" && path === "/aliases") {
    const blocked = needWrite(c) || needGroupWide(c, "manage item aliases");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const from = c.optionalText(body?.from, "from", c.limits.name);
    const to = c.optionalText(body?.to, "to", c.limits.name);
    if ("error" in from || !from.value) return c.json(req, 400, { error: "bad_name", message: ("error" in from ? from.error : "from is required.") });
    if ("error" in to || !to.value) return c.json(req, 400, { error: "bad_name", message: ("error" in to ? to.error : "to is required.") });
    const { data, error } = await c.svc.rpc("lh_agent_set_item_alias", {
      p_group_id: token.group_id,
      p_from: from.value,
      p_to: to.value,
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    if (data && data.ok === false) return c.json(req, 400, data);
    return c.json(req, 200, { ...data, by: token.label });
  }
  const aliasDel = path.match(/^\/aliases\/([^/]+)$/i);
  if (aliasDel && method === "DELETE") {
    const blocked = needWrite(c) || needGroupWide(c, "manage item aliases");
    if (blocked) return blocked;
    let fromName = "";
    try { fromName = decodeURIComponent(aliasDel[1] || "").trim(); } catch { fromName = (aliasDel[1] || "").trim(); }
    if (!fromName) return c.json(req, 400, { error: "bad_name", message: "from is required." });
    const { data, error } = await c.svc.rpc("lh_agent_delete_item_alias", {
      p_group_id: token.group_id,
      p_from: fromName,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { ...data, by: token.label });
  }

  const nudgeMatch = path.match(/^\/repurchase\/([^/]+)\/(snooze|never)$/i);
  if (nudgeMatch && (method === "POST" || method === "DELETE")) {
    // Group-wide write only, same as POST/DELETE /aliases. A one-list token
    // must not snooze or never-ask a name that lives on another list.
    const blocked = needWrite(c) || needGroupWide(c, "snooze or never-ask restock nudges");
    if (blocked) return blocked;
    let itemName = "";
    try { itemName = decodeURIComponent(nudgeMatch[1] || "").trim(); } catch { itemName = (nudgeMatch[1] || "").trim(); }
    if (!itemName) return c.json(req, 400, { error: "bad_name", message: "item is required." });
    const kind = nudgeMatch[2].toLowerCase();
    const action = method === "DELETE" ? (kind === "never" ? "resume" : "unsnooze") : kind;
    const { data, error } = await c.svc.rpc("lh_agent_repurchase_nudge", {
      p_group_id: token.group_id,
      p_name: itemName,
      p_action: action,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { ...data, by: token.label });
  }

  if (method === "POST" && path === "/repurchase/signal") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", c.limits.name);
    if ("error" in name || !name.value) return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
    const kind = typeof body?.kind === "string" ? body.kind.trim().slice(0, 32) : "add";
    const { data, error } = await c.svc.rpc("lh_agent_repurchase_signal", { p_group_id: token.group_id, p_name: name.value, p_kind: kind || "add" });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { ...data, by: token.label });
  }

  if (method === "GET" && path === "/prefs") {
    const keys = await tokenListNameKeys(c);
    const { data, error } = await c.hub.from("item_prefs").select("name_key, preferred_store_id, use_count, last_used_at").eq("group_id", token.group_id).order("last_used_at", { ascending: false }).limit(200);
    if (error) throw error;
    const stores = await c.loadGroupStores(token.group_id);
    const names = Object.fromEntries(stores.map((s: any) => [s.id, s.name]));
    const rows = (data || []).filter((p: any) => !keys || keys.has(p.name_key));
    return c.json(req, 200, { prefs: rows.map((p: any) => ({ ...p, preferred_store: p.preferred_store_id ? names[p.preferred_store_id] || null : null })) });
  }

  if (method === "PUT" && path === "/prefs") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", c.limits.name);
    if ("error" in name || !name.value) return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
    let storeId: string | null = null;
    if (body?.store) {
      const store = await c.resolveStore(token.group_id, String(body.store));
      if (!store) return c.json(req, 400, { error: "unknown_store", message: `No store named "${body.store}".` });
      storeId = store.id;
    }
    const { data, error } = await c.svc.rpc("lh_agent_upsert_pref", {
      p_group_id: token.group_id,
      p_name: name.value,
      p_store_id: storeId,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { ok: true, by: token.label, pref: data });
  }

  if (method === "GET" && path === "/lookup") {
    const code = url.searchParams.get("code") || "";
    const result = await lookupBarcode(code);
    return c.json(req, result.http, result.body);
  }

  if (method === "POST" && path === "/recipes/import") {
    const body = await req.json().catch(() => ({}));
    const text = typeof body?.text === "string" ? body.text : "";
    const titleIn = typeof body?.title === "string" ? body.title.trim().slice(0, 120) : "";
    if (text.trim()) {
      const parsed = parseRecipeText(text, titleIn);
      if (!parsed.ingredients.length) return c.json(req, 400, { error: "no_ingredients", message: "Could not find ingredient lines in that text." });
      return c.json(req, 200, { ok: true, source: "text", ...parsed });
    }
    const pageUrl = typeof body?.url === "string" ? body.url.trim() : "";
    if (!pageUrl || !/^https?:\/\/\S{3,500}$/i.test(pageUrl)) {
      return c.json(req, 400, { error: "bad_recipe", message: "Send text (ingredient lines) or a http(s) url." });
    }
    try {
      const r = await fetch(pageUrl, { headers: { Accept: "text/html,application/json", "User-Agent": "ListHubHomeBeta/1.0" } });
      const html = await r.text();
      const jsonLd = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => {
        try {
          return JSON.parse(m[1]);
        } catch {
          return null;
        }
      });
      const blobs = jsonLd.flatMap((j) => (Array.isArray(j) ? j : j && j["@graph"] ? j["@graph"] : [j])).filter(Boolean);
      const recipe = blobs.find((j: any) => /recipe/i.test(String(j?.["@type"] || "")));
      const ings: string[] = recipe && Array.isArray(recipe.recipeIngredient) ? recipe.recipeIngredient.map((x: unknown) => String(x)) : [];
      const parsed = parseRecipeText((ings.length ? ings.join("\n") : html.replace(/<[^>]+>/g, "\n")).slice(0, 20000), titleIn || String(recipe?.name || ""));
      if (!parsed.ingredients.length) return c.json(req, 400, { error: "no_ingredients", message: "Could not find ingredients at that url." });
      return c.json(req, 200, { ok: true, source: "url", url: pageUrl.slice(0, 500), ...parsed });
    } catch (err) {
      return c.json(req, 400, { error: "fetch_failed", message: "Could not fetch that url.", detail: String(err).slice(0, 120) });
    }
  }

  return null;
}

async function loadOwnedTrip(c: ParityCtx, tripId: string) {
  if (!UUID_RE.test(tripId)) return { code: 400 as const, body: { error: "bad_id", message: "id must be a uuid." } };
  const { data, error } = await c.hub
    .from("trips")
    .select("id, group_id, household_id, store_id, store_name, status, created_by, created_at, completed_at, notes, created_by_token_id")
    .eq("id", tripId)
    .maybeSingle();
  if (error) throw error;
  const gid = String((data && (data.group_id || data.household_id)) || "");
  if (!data || gid !== c.token.group_id) return { code: 404 as const, body: { error: "not_found", message: "No trip with that id." } };
  const visible = await tripIdsForTokenList(c);
  if (visible && !visible.includes(data.id)) {
    return { code: 404 as const, body: { error: "not_found", message: "No trip with that id on this list." } };
  }
  return { code: 200 as const, trip: data };
}

async function loadTripItems(c: ParityCtx, tripId: string) {
  let { data, error } = await c.hub
    .from("trip_items")
    .select("id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, item_removed")
    .eq("trip_id", tripId)
    .eq("group_id", c.token.group_id)
    .order("sort_order")
    .order("created_at");
  if (error && /item_removed/i.test(error.message || "")) {
    ({ data, error } = await c.hub
      .from("trip_items")
      .select("id, item_id, name, qty, category, subsection, checked, checked_at, sort_order")
      .eq("trip_id", tripId)
      .eq("group_id", c.token.group_id)
      .order("sort_order")
      .order("created_at"));
  }
  if (error) throw error;
  const rows = data || [];
  const itemIds = [...new Set(rows.map((row: any) => row.item_id).filter(Boolean))];
  const listByItem: Record<string, { list_id: string | null; list_name: string | null }> = {};
  if (itemIds.length) {
    const { data: items } = await c.hub.from("items").select("id, list_id").in("id", itemIds);
    const listIds = [...new Set((items || []).map((row: { list_id?: string }) => row.list_id).filter(Boolean))];
    let listNames: Record<string, string> = {};
    if (listIds.length) {
      const { data: lists } = await c.hub.from("lists").select("id, name").in("id", listIds);
      listNames = Object.fromEntries((lists || []).map((row: { id: string; name: string }) => [row.id, row.name]));
    }
    for (const it of items || []) {
      listByItem[it.id] = { list_id: it.list_id || null, list_name: it.list_id ? listNames[it.list_id] || null : null };
    }
  }
  return rows.map((row: any) => {
    const extra = row.item_id ? listByItem[row.item_id] : null;
    return {
      ...row,
      item_removed: !!row.item_removed,
      one_off: !row.item_id && !row.item_removed,
      list_id: extra ? extra.list_id : null,
      list_name: extra ? extra.list_name : null,
    };
  });
}

async function addTripItems(c: ParityCtx, tripId: string, itemIds: string[]) {
  const existing = await loadTripItems(c, tripId);
  const have = new Set(existing.map((row: any) => row.item_id).filter(Boolean));
  const rows = [];
  for (const id of itemIds) {
    if (have.has(id)) continue;
    const got = await loadOwnedItem(c, id);
    if (got.code !== 200) return { error: { code: got.code, body: got.body } };
    const { error } = await c.svc.rpc("lh_agent_add_trip_item", {
      p_group_id: c.token.group_id,
      p_trip_id: tripId,
      p_item_id: got.item.id,
      p_sort: existing.length + rows.length,
    });
    if (error) return { error: { code: 400, body: { error: "failed", message: error.message || "Could not add trip item." } } };
    rows.push({ item_id: got.item.id });
  }
  if (!rows.length) return { count: 0 };
  return { count: rows.length };
}

export function mergeOpenApiPaths(paths: Record<string, unknown>) {
  const ok = { "200": { description: "OK" } };
  const errs = {
    "400": { $ref: "#/components/responses/Error" },
    "401": { $ref: "#/components/responses/Error" },
    "403": { $ref: "#/components/responses/Error" },
    "404": { $ref: "#/components/responses/Error" },
    "429": { $ref: "#/components/responses/RateLimited" },
  };
  const jsonBody = (schema: string, extra: Record<string, unknown> = {}) => ({
    required: true,
    content: { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } },
    ...extra,
  });
  const idParam = { name: "id", in: "path", required: true, schema: { type: "string" }, description: "Store or row id. For stores, name or slug also work." };
  return {
    ...paths,
    "/": {
      ...(paths["/"] as object),
      get: {
        ...(paths["/"] as { get?: object }).get,
        responses: { "200": { description: "Discovery" }, "401": { $ref: "#/components/responses/Error" }, "429": { $ref: "#/components/responses/RateLimited" } },
      },
    },
    "/areas": {
      get: { tags: ["list"], summary: "List areas in this group", responses: { "200": { description: "Areas" }, "401": { $ref: "#/components/responses/Error" } } },
      post: { tags: ["list"], summary: "Create an area", description: "Write, group-wide tokens only. Name max 80. Limit 20 areas.", requestBody: jsonBody("NameBody"), responses: { ...ok, ...errs } },
    },
    "/areas/{id}": {
      patch: { tags: ["list"], summary: "Rename an area", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], requestBody: jsonBody("NameBody"), responses: { ...ok, ...errs } },
    },
    "/lists": {
      ...(paths["/lists"] as object),
      post: { tags: ["list"], summary: "Create a list", description: "Write, group-wide tokens only. kind is needs, wish, or other. Optional area_id. Limit 30 lists. Agent-created lists are visibility=group (everyone in the group). Private and specific-people lists are created in the app.", requestBody: jsonBody("NameBody"), responses: { ...ok, ...errs } },
    },
    "/lists/{id}": {
      patch: {
        tags: ["list"],
        summary: "Rename or update a list",
        description: "Write, group-wide tokens only. List-scoped and read-only tokens get 403. Cross-group ids are 404. Body { name?, status?, area_id? }. name max 80; slug is not changed (same as the app rename). status is open or archived (same as Menu archive/restore). The built-in List and Wishlist may be renamed or archived.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { name: { type: "string", maxLength: 80 }, status: { type: "string", enum: ["open", "archived"] }, area_id: { type: ["string", "null"], format: "uuid" } } } } } },
        responses: { ...ok, ...errs },
      },
      delete: {
        tags: ["list"],
        summary: "Delete a custom list",
        description: "Write, group-wide tokens only. List-scoped and read-only tokens get 403. Cross-group ids are 404. Without confirm=true (query) or {confirm:true} (body), returns 409 needs_confirm plus a preview of the list and its item count. After the user agrees, send ?confirm=true. Same as the app Delete list button: items on the list are hard-deleted (cascade), trip rows keep their name and are marked item_removed, and list-scoped tokens for that list are removed. The built-in List (slug list/needs) and Wishlist (slug wish) cannot be deleted (400 protected_list).",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "confirm", in: "query", required: false, schema: { type: "boolean" }, description: "Must be true to actually delete. Missing or false returns 409 with a preview." },
        ],
        requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { confirm: { type: "boolean" } } } } } },
        responses: {
          "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/ListDeleteResult" } } } },
          "409": { description: "Confirmation required", content: { "application/json": { schema: { $ref: "#/components/schemas/ListDeleteNeedsConfirm" } } } },
          ...errs,
        },
      },
    },
    "/items": {
      ...(paths["/items"] as object),
      get: {
        tags: ["items"],
        summary: "Items from every list this token can see",
        description: "Combined All view. Returns items across every list kind (needs, wish, other) this token can see. GET /list and GET /wishlist stay grocery-only and wish-only. Default status=open (needed). status=checked is checked or bought; status=all is every status. Optional list_id limits to one visible list. Optional kind filters by list kind (needs, wish, other; grocery is accepted as needs). Each JSON item includes list_id, list_name, and list_kind. A list-scoped token only returns items from that list. format is json, markdown, or csv.",
        parameters: [
          { name: "format", in: "query", schema: { type: "string", enum: ["json", "markdown", "csv"], default: "json" } },
          { name: "status", in: "query", schema: { type: "string", enum: ["open", "checked", "all"], default: "open" } },
          { name: "list_id", in: "query", schema: { type: "string", format: "uuid" }, description: "Optional. Limit to one list this token can see, any kind." },
          { name: "kind", in: "query", schema: { type: "string", enum: ["needs", "grocery", "wish", "watch", "other"] }, description: "Optional. Limit to lists of this kind. grocery is treated as needs." },
        ],
        responses: {
          "200": {
            description: "Items from every visible list",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ItemList" } },
              "text/markdown": { schema: { type: "string" } },
              "text/csv": { schema: { type: "string" } },
            },
          },
          ...errs,
        },
      },
    },
    "/stores": {
      ...(paths["/stores"] as object),
      post: {
        tags: ["stores"],
        summary: "Add a group store",
        description: "Write, group-wide tokens only. Name max 80. Limit 40 stores. A duplicate name (case-insensitive) is refused and returns 200 with the existing store and existing: true.",
        requestBody: jsonBody("NameBody"),
        responses: { "200": { description: "Created or existing store" }, ...errs },
      },
    },
    "/stores/{id}": {
      patch: {
        tags: ["stores"],
        summary: "Rename a store",
        description: "Write, group-wide tokens. List-scoped tokens get 403. {id} may be id, name, or slug. The slug is recomputed from the new name. If that slug is already taken in the group, the previous slug is kept. Denormalized store_name on trips, purchases, recents, and items is updated. 400 duplicate_store if another store already has that name.",
        parameters: [idParam],
        requestBody: jsonBody("NameBody"),
        responses: { "200": { description: "Renamed store", content: { "application/json": { schema: { $ref: "#/components/schemas/StoreRenameResult" } } } }, ...errs },
      },
      delete: {
        tags: ["stores"],
        summary: "Delete a store",
        description: "Write, group-wide tokens. List-scoped tokens get 403. Without confirm=true (query) or {confirm:true} (body), returns 409 needs_confirm plus a preview of items, prefs, purchases, trips, recents, and aisle order. Purchases are never deleted: store_id is nulled and store_name is kept. Trips, item preferred/checked store, and prefs are nulled. Aisle order for this store is removed.",
        parameters: [
          idParam,
          { name: "confirm", in: "query", required: false, schema: { type: "boolean" }, description: "Must be true to actually delete. Missing or false returns 409 with a preview." },
        ],
        requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { confirm: { type: "boolean" } } } } } },
        responses: {
          "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/StoreDeleteResult" } } } },
          "409": { description: "Confirmation required", content: { "application/json": { schema: { $ref: "#/components/schemas/StoreDeleteNeedsConfirm" } } } },
          ...errs,
        },
      },
    },
    "/stores/{id}/aisles": {
      get: {
        tags: ["stores"],
        summary: "Aisle order for a store",
        description: "aisles plus source (manual, learned, or default). {id} may be id, name, or slug.",
        parameters: [idParam],
        responses: { "200": { description: "Aisle order", content: { "application/json": { schema: { $ref: "#/components/schemas/AislesResult" } } } }, "401": { $ref: "#/components/responses/Error" }, "404": { $ref: "#/components/responses/Error" } },
      },
      put: {
        tags: ["stores"],
        summary: "Set aisle order for a store",
        description: "Write, group-wide tokens. Body { aisles: string[] } max 40 names. An empty list does not set a manual override. PUT and GET source agree.",
        parameters: [idParam],
        requestBody: jsonBody("AislesBody"),
        responses: { "200": { description: "Aisle order", content: { "application/json": { schema: { $ref: "#/components/schemas/AislesResult" } } } }, ...errs },
      },
      delete: {
        tags: ["stores"],
        summary: "Reset aisle order to learned or default",
        description: "Write, group-wide tokens. Clears the manual override.",
        parameters: [idParam],
        responses: { ...ok, ...errs },
      },
    },
    "/items/{id}": {
      get: { tags: ["items"], summary: "One item", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { ...ok, ...errs } },
      patch: {
        tags: ["items"],
        summary: "Edit an item",
        description: "Write tokens. Documented fields: name, quantity, note, store, list_id, discreet, section, subsection, barcode, target_price, preferred_source, product_links. Aliases: qty, notes, category. list_id moves the item to another list in this group (same write as the app Move to chips). Both the item and the target list must belong to this group. List-scoped tokens get 403 if list_id is another list. discreet is still accepted and stored (backward compatible); the app no longer shows a discreet toggle.",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/AddBody" } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/items/{id}/check": {
      post: { tags: ["items"], summary: "Toggle checked", description: "needed becomes checked (purchase recorded). checked/bought becomes needed. Does not clear agent_state.", responses: { ...ok, ...errs } },
    },
    "/items/batch": {
      post: {
        tags: ["items"],
        summary: "Add several items",
        description: "Write tokens. Body { items: [{ name, quantity, store, note, list_id, ... }], list_id? }. Max 40. Stops on the first error.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["items"], properties: { items: { type: "array", maxItems: 40, items: { $ref: "#/components/schemas/AddBody" } }, list_id: { type: "string", format: "uuid" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/items/clear-done": {
      post: {
        tags: ["items"],
        summary: "Mark checked items bought",
        description: "Same as the app Clear button on Recents. Bulk status update, not a delete. Optional list_id.",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { list_id: { type: "string", format: "uuid" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/members": {
      get: { tags: ["meta"], summary: "Group members", description: "display_name, role, created_at. Email is not returned. List-scoped tokens get 403.", responses: { "200": { description: "Members" }, "401": { $ref: "#/components/responses/Error" }, "403": { $ref: "#/components/responses/Error" } } },
    },
    "/invites": {
      get: { tags: ["meta"], summary: "Group invites", description: "Does not return invite tokens. Status is pending, used, cancelled, or expired. List-scoped tokens get 403.", responses: { "200": { description: "Invites" }, "401": { $ref: "#/components/responses/Error" }, "403": { $ref: "#/components/responses/Error" } } },
      post: {
        tags: ["meta"],
        summary: "Create an invite",
        description: "Write, group-wide tokens. Optional email and display_name. Returns the plaintext lhi_ token once.",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { email: { type: "string" }, display_name: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/invites/{id}/cancel": { post: { tags: ["meta"], summary: "Cancel an invite", responses: { ...ok, ...errs } } },
    "/invites/{id}/resend": { post: { tags: ["meta"], summary: "Resend an invite", description: "Issues a new plaintext token once.", responses: { ...ok, ...errs } } },
    "/trips": {
      get: {
        tags: ["stores"],
        summary: "Shopping trips",
        description: "Cancelled trips are hidden unless include=cancelled. List-scoped tokens see trips that include an item on that list, plus trips they created.",
        parameters: [{ name: "include", in: "query", schema: { type: "string", enum: ["cancelled"] } }],
        responses: { "200": { description: "Trips", content: { "application/json": { schema: { $ref: "#/components/schemas/TripsResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
      post: { tags: ["stores"], summary: "Start a trip", description: "Write tokens. Body { store, item_ids?, list_ids?, notes? }. item_ids may come from more than one list. Optional list_ids adds every needed item from those lists. Checking a trip item off updates it on its own list. created_by is the token label. List-scoped tokens can see trips they created even with no items. Existing single-list trips (item_ids from one list) keep working.", requestBody: jsonBody("TripBody"), responses: { ...ok, ...errs } },
    },
    "/trips/{id}": {
      get: { tags: ["stores"], summary: "One trip and its items", responses: { ...ok, ...errs } },
      delete: { tags: ["stores"], summary: "Delete a trip", description: "Write, group-wide tokens. List-scoped tokens get 403.", responses: { ...ok, ...errs } },
    },
    "/trips/{id}/items": {
      post: {
        tags: ["stores"],
        summary: "Add items to a trip",
        description: "Body { item_ids } for list items (any lists this token can see), or { name, quantity? } for a one-off snag item not on a list. Checking off a list item updates that item on its own list.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { item_ids: { type: "array", items: { type: "string", format: "uuid" } }, name: { type: "string" }, quantity: { type: "string" }, qty: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/trips/{id}/items/{tid}/check": { post: { tags: ["stores"], summary: "Toggle a trip item checked", description: "If the row has an item_id, the item is marked checked on its own list. Works when the trip mixed items from several lists.", responses: { ...ok, ...errs } } },
    "/trips/{id}/complete": { post: { tags: ["stores"], summary: "Finish a trip", description: "Checked trip items are marked bought. Credits the token label on purchases.", responses: { ...ok, ...errs } } },
    "/trips/{id}/cancel": { post: { tags: ["stores"], summary: "Cancel a trip", responses: { ...ok, ...errs } } },
    "/items/{id}/finds": {
      get: { tags: ["wishlist"], summary: "Logged finds for an item", responses: { ...ok, ...errs } },
      post: {
        tags: ["wishlist"],
        summary: "Log a find",
        description: "Write tokens. Body { title, price?, source?, url?, condition?, notes? }. found_by is the token label.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["title"], properties: { title: { type: "string" }, price: { type: "number" }, source: { type: "string" }, url: { type: "string" }, condition: { type: "string" }, notes: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/items/{id}/finds/{fid}/remove": { post: { tags: ["wishlist"], summary: "Remove a find", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request": {
      get: { tags: ["wishlist"], summary: "Find-request for an item", responses: { ...ok, ...errs } },
      post: {
        tags: ["wishlist"],
        summary: "Start a find-request",
        description: "frequency once, daily, or weekly. Optional max_price, condition, notes.",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { frequency: { type: "string" }, max_price: { type: "number" }, condition: { type: "string" }, notes: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/items/{id}/find-request/pause": { post: { tags: ["wishlist"], summary: "Pause a find-request", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request/resume": { post: { tags: ["wishlist"], summary: "Resume a find-request", description: "Sets status pending and next_run_at to now. If this token has a webhook, List Hub POSTs find_request.resumed without blocking.", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request/cancel": { post: { tags: ["wishlist"], summary: "Cancel a find-request", responses: { ...ok, ...errs } } },
    "/find-requests": {
      get: {
        tags: ["wishlist"],
        summary: "Open or due find-requests for this group",
        description: "Default due=1 returns pending jobs and active jobs whose next_run_at is due. status=open returns pending, active, and paused. Listing a due pending/active job stamps fetched_at via lh_claim_find_request (scoped to this token's group and list). Group-wide tokens only see jobs for lists this token can see (never private, selected, or another person's Personal lists). Then log finds with POST /items/{id}/finds and POST /find-requests/{id}/complete.",
        parameters: [
          { name: "due", in: "query", schema: { type: "string", enum: ["0", "1"] }, description: "Default 1." },
          { name: "status", in: "query", schema: { type: "string", enum: ["open", "pending", "active", "paused", "done", "cancelled"] } },
        ],
        responses: { ...ok, ...errs },
      },
    },
    "/find-requests/{id}/ack": {
      post: { tags: ["wishlist"], summary: "Mark a find-request picked up", description: "Write tokens. Sets fetched_at without finishing the run. Use complete after logging finds.", responses: { ...ok, ...errs } },
    },
    "/find-requests/{id}/complete": {
      post: {
        tags: ["wishlist"],
        summary: "Finish a find-request run",
        description: "Write tokens. Body { summary? }. once becomes done. daily/weekly stay active with next_run_at set.",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { summary: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/me/webhook": {
      put: {
        tags: ["meta"],
        summary: "Set this token's webhook URL",
        description: "Write tokens (list-locked tokens only receive jobs for that list). Body { url } must be https on port 443 and must not point at a private address. Returns the HMAC secret once. List Hub POSTs find_request.created and find_request.resumed, signed with HMAC-SHA256 (X-List-Hub-Signature, X-List-Hub-Timestamp). payload.id is the delivery id and is stable across retries. Agents that cannot receive webhooks should poll GET /find-requests instead.",
        requestBody: { content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
      delete: { tags: ["meta"], summary: "Clear this token's webhook", description: "Group-wide write tokens.", responses: { ...ok, ...errs } },
    },
    "/webhooks/deliver": {
      post: {
        tags: ["meta"],
        summary: "Process queued webhook deliveries",
        description: "Signed-in group member JWT, an lh_ token, or Authorization exactly equal to SUPABASE_SERVICE_ROLE_KEY. A member or agent kick claims every due queued/retryable job in that group (next_attempt_at <= now()), not only one find_request_id. Body { find_request_id?, group_id?, sweep? }. sweep:true with that service-role key, or X-List-Hub-Sweep matching LISTHUB_WEBHOOK_SWEEP_SECRET (constant-time), claims due jobs in every group. Forged JWTs that only claim role service_role are rejected. Does not block find-request writes; the app and API call this in the background after create/resume.",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { find_request_id: { type: "string" }, group_id: { type: "string" }, sweep: { type: "boolean" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
    "/history": {
      get: {
        tags: ["items"],
        summary: "Recent purchases",
        description: "List-scoped tokens only see purchases for items on that list. Group-wide tokens omit purchases tied to private or inaccessible lists (including another person's Personal lists). limit up to 200. Pass before=next_before for the next page.",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 200 } },
          { name: "before", in: "query", schema: { type: "string", format: "date-time" }, description: "Cursor: purchased_at of the last row from the previous page." },
        ],
        responses: { "200": { description: "Purchases", content: { "application/json": { schema: { $ref: "#/components/schemas/HistoryResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
    },
    "/recents": {
      get: {
        tags: ["items"],
        summary: "Recently checked items",
        description: "Check-off log with time, trip, and store. Includes list check-offs, not only trips. Survives Clear. List-scoped tokens are limited to that list. Group-wide tokens only return recents from lists this token can see (never private or Personal lists in another space).",
        parameters: [{ name: "limit", in: "query", schema: { type: "integer", default: 40, maximum: 80 } }],
        responses: { "200": { description: "Recents", content: { "application/json": { schema: { $ref: "#/components/schemas/RecentsResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
    },
    "/repurchase": {
      get: {
        tags: ["items"],
        summary: "Repurchase suggestions",
        description: "Includes due, on_list, nudge, never_ask, stale, and aliases. Does not include possible_duplicates. Nudge needs at least 3 purchases and is false when snoozed, never-ask, or stale (days since last buy > max(3x interval, 45)). For merge hints, GET /possible-duplicates?name=X (one name vs the group's names; pg_trgm similarity plus a generic-token stoplist); do not auto-merge. Ask the user, then POST /aliases. Last bought and usually-lasts use purchased_at. List-scoped tokens only see names on that list.",
        responses: { "200": { description: "Stats", content: { "application/json": { schema: { $ref: "#/components/schemas/RepurchaseResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
    },
    "/possible-duplicates": {
      get: {
        tags: ["items"],
        summary: "Possible duplicate names for one item",
        description: "On-demand lookup. Query name= is required. Compares that one name against the group's purchase and item names (pg_trgm similarity on precomputed normalized names plus a generic-token stoplist). Group-wide tokens never echo names from private or inaccessible lists. Informational only; never auto-merge. Ask the user, then POST /aliases. List-scoped tokens only see names on that list. There is no group-wide pair scan.",
        parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" }, description: "Item name to compare" }],
        responses: { "200": { description: "Suggested names", content: { "application/json": { schema: { $ref: "#/components/schemas/PossibleDuplicatesResult" } } } }, "400": { $ref: "#/components/responses/Error" }, "401": { $ref: "#/components/responses/Error" } },
      },
    },
    "/repurchase/signal": {
      post: {
        tags: ["items"],
        summary: "I still needed it",
        description: "Shortens the repurchase interval for that name.",
        requestBody: jsonBody("NameBody"),
        responses: { ...ok, ...errs },
      },
    },
    "/repurchase/{item}/snooze": {
      post: {
        tags: ["items"],
        summary: "Snooze a restock nudge",
        description: "Write, group-wide tokens only (list-scoped 403, same as aliases). Hides the nudge for one usual interval, minimum 7 days. A one-list token cannot snooze a name that may live on another list.",
        parameters: [{ name: "item", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Snoozed", content: { "application/json": { schema: { $ref: "#/components/schemas/NudgeResult" } } } }, ...errs },
      },
      delete: {
        tags: ["items"],
        summary: "Undo a snooze",
        description: "Write, group-wide tokens only (list-scoped 403).",
        parameters: [{ name: "item", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Unsnoozed", content: { "application/json": { schema: { $ref: "#/components/schemas/NudgeResult" } } } }, ...errs },
      },
    },
    "/repurchase/{item}/never": {
      post: {
        tags: ["items"],
        summary: "Never ask about this restock",
        description: "Write, group-wide tokens only (list-scoped 403, same as aliases). Stops nudging that name in this group until DELETE.",
        parameters: [{ name: "item", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Never-ask set", content: { "application/json": { schema: { $ref: "#/components/schemas/NudgeResult" } } } }, ...errs },
      },
      delete: {
        tags: ["items"],
        summary: "Undo never-ask",
        description: "Write, group-wide tokens only (list-scoped 403).",
        parameters: [{ name: "item", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Never-ask cleared", content: { "application/json": { schema: { $ref: "#/components/schemas/NudgeResult" } } } }, ...errs },
      },
    },
    "/aliases": {
      get: {
        tags: ["items"],
        summary: "Item name aliases for this group",
        description: "Maps one name to a canonical name. Repurchase stats, last-bought, recents, and import matching follow aliases. List-scoped tokens only see aliases whose from or to name is on that list. POST/DELETE are group-wide (list-scoped 403).",
        responses: { "200": { description: "Aliases", content: { "application/json": { schema: { $ref: "#/components/schemas/AliasesResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
      post: {
        tags: ["items"],
        summary: "Treat one item name as another",
        description: "Write, group-wide tokens only. Body { from, to }. Ask the user when unsure. List-scoped tokens get 403.",
        requestBody: jsonBody("AliasBody"),
        responses: { "200": { description: "Alias set", content: { "application/json": { schema: { $ref: "#/components/schemas/AliasResult" } } } }, ...errs },
      },
    },
    "/aliases/{from}": {
      delete: {
        tags: ["items"],
        summary: "Remove an item alias",
        description: "Write, group-wide tokens only. {from} is the alias name.",
        parameters: [{ name: "from", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Alias removed", content: { "application/json": { schema: { $ref: "#/components/schemas/AliasDeleteResult" } } } }, ...errs },
      },
    },
    "/prefs": {
      get: {
        tags: ["items"],
        summary: "Preferred stores by item name",
        responses: { "200": { description: "Prefs", content: { "application/json": { schema: { $ref: "#/components/schemas/PrefsResult" } } } }, "401": { $ref: "#/components/responses/Error" } },
      },
      put: { tags: ["items"], summary: "Set preferred store for a name", description: "Body { name, store }. Credits the token on the write.", requestBody: jsonBody("PrefsBody"), responses: { ...ok, ...errs } },
    },
    "/purchases/import": {
      post: {
        tags: ["items"],
        summary: "Import backdated purchase history",
        description: "Write, group-wide tokens only (list-scoped 403). Up to 200 rows of { item, store, purchased_at, qty?, price?, order_ref?, item_id? }. qty may be '1.90 lb' or '2 ct' (stored as qty_num + qty_unit). price may be 0. A bare date YYYY-MM-DD is noon in America/Chicago. Auto-match is exact normalized key or an alias only; otherwise pass item_id. When a row maps to an item, the purchase copies that item's category/subsection. Unmatched rows still write history and include suggestions (token overlap, same as main; never auto-match). TODO: better matching (head-noun, brand/synonym, IDF) in a later PR. Idempotent on (group, order_ref, receipt_key) only when order_ref is set, where receipt_key is the normalized receipt name (not item_id, not purchased_at). Re-sending that triple skips. Rows without order_ref are not idempotent; the response includes warnings. Duplicate lines of the same receipt name in one order are summed. Different receipt names that map to the same item_id in one order are stored as one purchase with summed qty/price only when qty units match; otherwise they stay separate rows. dry_run reports the same imported/merged/skipped counts without writing. Per-row errors go in rejected; valid rows still write unless dry_run. skip is capped at 50. Does not create item_prefs or set preferred_store_id.",
        requestBody: jsonBody("ImportBody"),
        responses: { "200": { description: "Import result", content: { "application/json": { schema: { $ref: "#/components/schemas/ImportResult" } } } }, ...errs },
      },
    },
    "/lookup": { get: { tags: ["items"], summary: "Barcode lookup", description: "Query code= digits 8 to 14. Uses UPCitemdb then Open Food Facts. Does not add the item.", parameters: [{ name: "code", in: "query", required: true, schema: { type: "string" } }], responses: { ...ok, ...errs } } },
    "/recipes/import": {
      post: {
        tags: ["items"],
        summary: "Parse a recipe",
        description: "Body { text } (ingredient lines) or { url }. Returns title and ingredients. Does not add them; use POST /items/batch.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" }, url: { type: "string" }, title: { type: "string" } } } } } },
        responses: { ...ok, ...errs },
      },
    },
  };
}
