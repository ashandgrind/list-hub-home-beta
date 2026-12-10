// Extra household actions for lh-agent-api. Does not mint tokens or change passwords.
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
  admin: { rpc: (name: string, args?: Record<string, unknown>) => Promise<{ data: any; error: any }> };
  tokenCanWrite: (token: AgentToken) => boolean;
  loadGroupLists: (token: AgentToken) => Promise<any[]>;
  groceryListId: (token: AgentToken, requested: string | null) => Promise<string | null | "missing">;
  resolveStore: (groupId: string, store: string | null) => Promise<{ id: string; name: string; slug?: string } | null>;
  optionalText: (value: unknown, field: string, max: number) => { value: string | null } | { error: string };
  exportItem: (row: any) => any;
  loadOpenItems: (token: AgentToken, wish: boolean, opts?: { listId?: string | null; status?: string }) => Promise<any[]>;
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
const HISTORY_MAX = 50;

export function extraDiscoveryEndpoints() {
  return [
    "GET /areas",
    "POST /areas",
    "PATCH /areas/{id}",
    "POST /lists",
    "POST /stores",
    "GET /stores/{id}/aisles",
    "PUT /stores/{id}/aisles",
    "GET /items/{id}",
    "PATCH /items/{id}",
    "POST /items/{id}/check",
    "POST /items/batch",
    "POST /items/clear-done",
    "GET /members",
    "GET /invites",
    "POST /invites",
    "POST /invites/{id}/cancel",
    "POST /invites/{id}/resend",
    "GET /trips",
    "POST /trips",
    "GET /trips/{id}",
    "POST /trips/{id}/items",
    "POST /trips/{id}/items/{tid}/check",
    "POST /trips/{id}/complete",
    "POST /trips/{id}/cancel",
    "GET /items/{id}/finds",
    "POST /items/{id}/finds",
    "POST /items/{id}/finds/{fid}/remove",
    "GET /items/{id}/find-request",
    "POST /items/{id}/find-request",
    "POST /items/{id}/find-request/pause",
    "POST /items/{id}/find-request/resume",
    "POST /items/{id}/find-request/cancel",
    "GET /history",
    "GET /recents",
    "GET /repurchase",
    "POST /repurchase/signal",
    "GET /prefs",
    "PUT /prefs",
    "GET /lookup",
    "POST /recipes/import",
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

async function tokenListNameKeys(c: ParityCtx): Promise<Set<string> | null> {
  const rows = await tokenListItems(c);
  return rows ? new Set(rows.map((r) => nameKey(r.name))) : null;
}

async function tripIdsForTokenList(c: ParityCtx): Promise<string[] | null> {
  const ids = await tokenListItemIds(c);
  if (ids === null) return null;
  if (!ids.length) return [];
  const { data, error } = await c.hub
    .from("trip_items")
    .select("trip_id")
    .eq("group_id", c.token.group_id)
    .in("item_id", ids);
  if (error) throw error;
  return [...new Set((data || []).map((r: { trip_id: string }) => r.trip_id))];
}

function rpcFail(c: ParityCtx, error: { message?: string; code?: string } | null, fallback = "Something went wrong.") {
  const msg = String(error?.message || fallback);
  const low = msg.toLowerCase();
  if (/not_found|p0002/i.test(msg)) return c.json(c.req, 404, { error: "not_found", message: "Not found." });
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
  let { data: list } = await c.hub.from("lists").select("id, group_id, household_id, kind, name").eq("id", item.list_id).maybeSingle();
  if (!list) ({ data: list } = await c.hub.from("lists").select("id, household_id, kind, name").eq("id", item.list_id).maybeSingle());
  const gid = String((list && (list.group_id || list.household_id)) || "");
  if (!list || gid !== c.token.group_id) {
    return { code: 404 as const, body: { error: "not_found", message: "No item with that id on this group." } };
  }
  if (c.token.list_id && item.list_id !== c.token.list_id) {
    return { code: 404 as const, body: { error: "not_found", message: "No item with that id on this list." } };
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
    const { data, error } = await c.admin.rpc("lh_agent_create_area", { p_group_id: token.group_id, p_name: name.value, p_by: token.label });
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
    const { data, error } = await c.admin.rpc("lh_agent_rename_area", { p_group_id: token.group_id, p_id: areaPatch[1], p_name: name.value });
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
    const { data, error } = await c.admin.rpc("lh_agent_create_list", {
      p_group_id: token.group_id,
      p_name: name.value,
      p_kind: kind,
      p_area_id: areaId,
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "POST" && path === "/stores") {
    const blocked = needWrite(c) || needGroupWide(c, "add stores");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", 80);
    if ("error" in name) return c.json(req, 400, { error: "bad_name", message: name.error });
    if (!name.value) return c.json(req, 400, { error: "bad_name", message: "name is required." });
    const kind = typeof body?.kind === "string" ? body.kind.trim().slice(0, 32) : "other";
    const { data, error } = await c.admin.rpc("lh_agent_create_store", {
      p_group_id: token.group_id,
      p_name: name.value,
      p_kind: kind || "other",
      p_by: token.label,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  const aisleMatch = path.match(/^\/stores\/([0-9a-f-]{36})\/aisles$/i);
  if (aisleMatch && (method === "GET" || method === "PUT")) {
    const store = await c.resolveStore(token.group_id, aisleMatch[1]);
    if (!store) return c.json(req, 404, { error: "not_found", message: "No store with that id." });
    if (method === "GET") {
      const { data, error } = await c.admin.rpc("lh_agent_aisle_order", { p_group_id: token.group_id, p_store_id: store.id });
      if (!error && data) return c.json(req, 200, data);
      const aisles = await c.loadAisleOrder(token.group_id, store.id);
      return c.json(req, 200, {
        store_id: store.id,
        store: store.name,
        aisles: aisles || [],
        source: aisles && aisles.length ? "group" : "default",
      });
    }
    const blocked = needWrite(c) || needGroupWide(c, "set aisle order");
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const aisles = Array.isArray(body?.aisles) ? body.aisles : null;
    if (!aisles) return c.json(req, 400, { error: "bad_aisles", message: "aisles must be an array of names." });
    if (aisles.length > 40) return c.json(req, 400, { error: "limit", message: "aisles is limited to 40 names." });
    const { data, error } = await c.admin.rpc("lh_agent_set_aisle_order", {
      p_group_id: token.group_id,
      p_store_id: store.id,
      p_aisles: aisles.map((a: unknown) => String(a)),
      p_by: token.label,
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
    return c.json(req, 200, { item: exportFull(c, got.item, store) });
  }

  if (method === "PATCH" && itemGet) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, itemGet[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const body = await req.json().catch(() => ({}));
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString(), agent_by_token_id: token.id };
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
        if (storeIn.value && !store) return c.json(req, 400, { error: "unknown_store", message: `No store named "${storeIn.value}".` });
        patch.preferred_store_id = store ? store.id : null;
      }
    }
    const extra = parseItemExtras(body, c.optionalText);
    if ("error" in extra) return c.json(req, 400, extra.error);
    Object.assign(patch, extra.patch);
    const { data, error } = await c.hub.from("items").update(patch).eq("id", got.item.id).select(ITEM_SELECT).maybeSingle();
    if (error) throw error;
    const storeName = await storeNameOf(c, data.preferred_store_id);
    return c.json(req, 200, { ok: true, by: token.label, item: exportFull(c, data, storeName) });
  }

  const checkMatch = path.match(/^\/items\/([0-9a-f-]{36})\/check$/i);
  if (method === "POST" && checkMatch) {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const got = await loadOwnedItem(c, checkMatch[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    const next = got.item.status === "needed" ? "checked" : "needed";
    const now = new Date().toISOString();
    const patch: Record<string, unknown> = { status: next, updated_at: now, agent_by_token_id: token.id, agent_state: null };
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
    const next = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
    const { data: existing } = await c.hub.from("find_requests").select("id, status").eq("item_id", got.item.id).eq("group_id", token.group_id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!existing) return c.json(req, 404, { error: "not_found", message: "No find request for that item." });
    if (action === "resume" && !["paused", "pending"].includes(existing.status)) {
      return c.json(req, 400, { error: "bad_status", message: "Only paused or pending requests can be resumed." });
    }
    const { data, error } = await c.hub.from("find_requests").update({ status: next, updated_at: new Date().toISOString() }).eq("id", existing.id).select("id, status, frequency, max_price, condition_pref, notes").maybeSingle();
    if (error) throw error;
    return c.json(req, 200, { ok: true, by: token.label, find_request: data });
  }

  const findReqMatch = path.match(/^\/items\/([0-9a-f-]{36})\/find-request$/i);
  if (findReqMatch && (method === "GET" || method === "POST")) {
    const got = await loadOwnedItem(c, findReqMatch[1]);
    if (got.code !== 200) return c.json(req, got.code, got.body);
    if (method === "GET") {
      const { data, error } = await c.hub
        .from("find_requests")
        .select("id, frequency, max_price, condition_pref, notes, status, last_run_at, next_run_at, last_summary, requested_by, created_at")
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
      })
      .select("id, frequency, max_price, condition_pref, notes, status, requested_by, created_at")
      .single();
    if (error) throw error;
    return c.json(req, 200, { ok: true, requested_by: token.label, find_request: data });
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
    const { data, error } = await c.admin.rpc("lh_agent_create_invite", {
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
    const { data, error } = await c.admin.rpc(fn, args);
    if (error) return rpcFail(c, error);
    return c.json(req, 200, data);
  }

  if (method === "GET" && path === "/trips") {
    const scopedIds = await tripIdsForTokenList(c);
    if (scopedIds && !scopedIds.length) return c.json(req, 200, { trips: [] });
    let q = c.hub
      .from("trips")
      .select("id, store_id, store_name, status, created_by, created_at, completed_at, notes")
      .eq("group_id", token.group_id)
      .order("created_at", { ascending: false })
      .limit(30);
    if (scopedIds) q = q.in("id", scopedIds);
    const { data, error } = await q;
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
    const created = await c.admin.rpc("lh_agent_create_trip", {
      p_group_id: token.group_id,
      p_store_id: store.id,
      p_store_name: store.name,
      p_by: token.label,
      p_notes: notes.value,
    });
    if (created.error) return rpcFail(c, created.error);
    const trip = created.data;
    const itemIds = Array.isArray(body?.item_ids) ? body.item_ids.map((id: unknown) => String(id)).filter((id: string) => UUID_RE.test(id)) : [];
    if (itemIds.length > 80) return c.json(req, 400, { error: "limit", message: "item_ids is limited to 80." });
    if (itemIds.length) {
      const added = await addTripItems(c, trip.id, itemIds);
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
      const { data, error } = await c.admin.rpc("lh_agent_add_trip_one_off", {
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
      const learned = await c.admin.rpc("lh_agent_refresh_learned_aisles", { p_group_id: token.group_id, p_store_id: trip.trip.store_id });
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
    if (ids) items = items.filter((row: any) => row.item_id && ids.includes(row.item_id));
    return c.json(req, 200, { trip: trip.trip, items });
  }

  if (method === "GET" && path === "/recents") {
    const limit = Math.min(80, Math.max(1, Number(url.searchParams.get("limit") || 40) || 40));
    const { data, error } = await c.admin.rpc("lh_agent_recents", {
      p_group_id: token.group_id,
      p_list_id: token.list_id || null,
      p_limit: limit,
    });
    if (error) return rpcFail(c, error);
    return c.json(req, 200, { recents: data || [] });
  }

  if (method === "GET" && path === "/history") {
    const limit = Math.min(HISTORY_MAX, Math.max(1, Number(url.searchParams.get("limit") || HISTORY_MAX) || HISTORY_MAX));
    const ids = await tokenListItemIds(c);
    if (ids && !ids.length) return c.json(req, 200, { purchases: [] });
    let q = c.hub
      .from("purchases")
      .select("id, item_id, name, qty, store_name, source, purchased_at, created_by, category, subsection")
      .eq("group_id", token.group_id)
      .order("purchased_at", { ascending: false })
      .limit(limit);
    if (ids) q = q.in("item_id", ids);
    const { data, error } = await q;
    if (error) throw error;
    return c.json(req, 200, { purchases: data || [] });
  }

  if (method === "GET" && path === "/repurchase") {
    const { data, error } = await c.admin.rpc("lh_agent_repurchase", {
      p_group_id: token.group_id,
      p_list_id: token.list_id || null,
    });
    if (error) return rpcFail(c, error);
    const items = (data || []).map((row: any) => ({
      ...row,
      nudge: !!(row.due && !row.on_list),
    }));
    return c.json(req, 200, { items });
  }

  if (method === "POST" && path === "/repurchase/signal") {
    const blocked = needWrite(c);
    if (blocked) return blocked;
    const body = await req.json().catch(() => ({}));
    const name = c.optionalText(body?.name, "name", c.limits.name);
    if ("error" in name || !name.value) return c.json(req, 400, { error: "bad_name", message: ("error" in name ? name.error : "name is required.") });
    const kind = typeof body?.kind === "string" ? body.kind.trim().slice(0, 32) : "add";
    const { data, error } = await c.admin.rpc("lh_agent_repurchase_signal", { p_group_id: token.group_id, p_name: name.value, p_kind: kind || "add" });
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
    const { data, error } = await c.admin.rpc("lh_agent_upsert_pref", {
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
    .select("id, group_id, household_id, store_id, store_name, status, created_by, created_at, completed_at, notes")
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
  const { data, error } = await c.hub
    .from("trip_items")
    .select("id, item_id, name, qty, category, subsection, checked, checked_at, sort_order")
    .eq("trip_id", tripId)
    .eq("group_id", c.token.group_id)
    .order("sort_order")
    .order("created_at");
  if (error) throw error;
  return data || [];
}

async function addTripItems(c: ParityCtx, tripId: string, itemIds: string[]) {
  const existing = await loadTripItems(c, tripId);
  const have = new Set(existing.map((row: any) => row.item_id).filter(Boolean));
  const rows = [];
  for (const id of itemIds) {
    if (have.has(id)) continue;
    const got = await loadOwnedItem(c, id);
    if (got.code !== 200) return { error: { code: got.code, body: got.body } };
    const { error } = await c.admin.rpc("lh_agent_add_trip_item", {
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
  };
  return {
    ...paths,
    "/areas": {
      get: { tags: ["list"], summary: "List areas in this group", responses: { "200": { description: "Areas" }, "401": { $ref: "#/components/responses/Error" } } },
      post: { tags: ["list"], summary: "Create an area", description: "Write, group-wide tokens only. Name max 80. Limit 20 areas.", responses: { ...ok, ...errs } },
    },
    "/areas/{id}": {
      patch: { tags: ["list"], summary: "Rename an area", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { ...ok, ...errs } },
    },
    "/lists": {
      ...(paths["/lists"] as object),
      post: { tags: ["list"], summary: "Create a list", description: "Write, group-wide tokens only. kind is needs, wish, or other. Optional area_id. Limit 30 lists.", responses: { ...ok, ...errs } },
    },
    "/stores": {
      ...(paths["/stores"] as object),
      post: { tags: ["stores"], summary: "Add a group store", description: "Write, group-wide tokens only. Name max 80. Limit 40 stores.", responses: { ...ok, ...errs } },
    },
    "/stores/{id}/aisles": {
      get: { tags: ["stores"], summary: "Aisle order for a store", description: "aisles plus source (manual, learned, or default). Manual overrides win.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { ...ok, "401": { $ref: "#/components/responses/Error" }, "404": { $ref: "#/components/responses/Error" } } },
      put: { tags: ["stores"], summary: "Set aisle order for a store", description: "Write, group-wide tokens. Body { aisles: string[] } max 40 names. Sets a manual override.", responses: { ...ok, ...errs } },
    },
    "/items/{id}": {
      get: { tags: ["items"], summary: "One item", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses: { ...ok, ...errs } },
      patch: {
        tags: ["items"],
        summary: "Edit an item",
        description: "Write tokens. Fields: name, quantity, note, store, discreet, section, subsection, barcode, target_price, preferred_source, product_links. Credits the token label.",
        responses: { ...ok, ...errs },
      },
    },
    "/items/{id}/check": {
      post: { tags: ["items"], summary: "Toggle checked", description: "needed becomes checked (purchase recorded). checked/bought becomes needed. Same as the app check button.", responses: { ...ok, ...errs } },
    },
    "/items/batch": {
      post: { tags: ["items"], summary: "Add several items", description: "Write tokens. Body { items: [{ name, quantity, store, note, list_id, ... }], list_id? }. Max 40. Stops on the first error.", responses: { ...ok, ...errs } },
    },
    "/items/clear-done": {
      post: { tags: ["items"], summary: "Mark checked items bought", description: "Same as the app Clear button on Recents. Bulk status update, not a delete. Optional list_id.", responses: { ...ok, ...errs } },
    },
    "/members": {
      get: { tags: ["meta"], summary: "Group members", description: "display_name, role, created_at. Email is not returned. List-scoped tokens get 403.", responses: { "200": { description: "Members" }, "401": { $ref: "#/components/responses/Error" }, "403": { $ref: "#/components/responses/Error" } } },
    },
    "/invites": {
      get: { tags: ["meta"], summary: "Group invites", description: "Does not return invite tokens. Status is pending, used, cancelled, or expired. List-scoped tokens get 403.", responses: { "200": { description: "Invites" }, "401": { $ref: "#/components/responses/Error" }, "403": { $ref: "#/components/responses/Error" } } },
      post: { tags: ["meta"], summary: "Create an invite", description: "Write, group-wide tokens. Optional email and display_name. Returns the plaintext lhi_ token once.", responses: { ...ok, ...errs } },
    },
    "/invites/{id}/cancel": { post: { tags: ["meta"], summary: "Cancel an invite", responses: { ...ok, ...errs } } },
    "/invites/{id}/resend": { post: { tags: ["meta"], summary: "Resend an invite", description: "Issues a new plaintext token once.", responses: { ...ok, ...errs } } },
    "/trips": {
      get: { tags: ["stores"], summary: "Shopping trips", description: "List-scoped tokens only see trips that include an item on that list.", responses: { "200": { description: "Trips" }, "401": { $ref: "#/components/responses/Error" } } },
      post: { tags: ["stores"], summary: "Start a trip", description: "Write tokens. Body { store, item_ids?, notes? }. created_by is the token label.", responses: { ...ok, ...errs } },
    },
    "/trips/{id}": { get: { tags: ["stores"], summary: "One trip and its items", responses: { ...ok, ...errs } } },
    "/trips/{id}/items": { post: { tags: ["stores"], summary: "Add items to a trip", description: "Body { item_ids } for list items, or { name, quantity? } for a one-off snag item not on the main list.", responses: { ...ok, ...errs } } },
    "/trips/{id}/items/{tid}/check": { post: { tags: ["stores"], summary: "Toggle a trip item checked", responses: { ...ok, ...errs } } },
    "/trips/{id}/complete": { post: { tags: ["stores"], summary: "Finish a trip", description: "Checked trip items are marked bought. Credits the token label on purchases.", responses: { ...ok, ...errs } } },
    "/trips/{id}/cancel": { post: { tags: ["stores"], summary: "Cancel a trip", responses: { ...ok, ...errs } } },
    "/items/{id}/finds": {
      get: { tags: ["wishlist"], summary: "Logged finds for an item", responses: { ...ok, ...errs } },
      post: { tags: ["wishlist"], summary: "Log a find", description: "Write tokens. Body { title, price?, source?, url?, condition?, notes? }. found_by is the token label.", responses: { ...ok, ...errs } },
    },
    "/items/{id}/finds/{fid}/remove": { post: { tags: ["wishlist"], summary: "Remove a find", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request": {
      get: { tags: ["wishlist"], summary: "Find-request for an item", responses: { ...ok, ...errs } },
      post: { tags: ["wishlist"], summary: "Start a find-request", description: "frequency once, daily, or weekly. Optional max_price, condition, notes.", responses: { ...ok, ...errs } },
    },
    "/items/{id}/find-request/pause": { post: { tags: ["wishlist"], summary: "Pause a find-request", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request/resume": { post: { tags: ["wishlist"], summary: "Resume a find-request", responses: { ...ok, ...errs } } },
    "/items/{id}/find-request/cancel": { post: { tags: ["wishlist"], summary: "Cancel a find-request", responses: { ...ok, ...errs } } },
    "/history": { get: { tags: ["items"], summary: "Recent purchases", description: "List-scoped tokens only see purchases for items on that list.", parameters: [{ name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 50 } }], responses: { "200": { description: "Purchases" }, "401": { $ref: "#/components/responses/Error" } } } },
    "/recents": { get: { tags: ["items"], summary: "Recently checked items", description: "Check-off log with time, trip, and store. Survives Clear. List-scoped tokens are limited to that list.", parameters: [{ name: "limit", in: "query", schema: { type: "integer", default: 40, maximum: 80 } }], responses: { "200": { description: "Recents" }, "401": { $ref: "#/components/responses/Error" } } } },
    "/repurchase": { get: { tags: ["items"], summary: "Repurchase suggestions", description: "Includes due, on_list, and nudge. List-scoped tokens only see names on that list.", responses: { "200": { description: "Stats" }, "401": { $ref: "#/components/responses/Error" } } } },
    "/repurchase/signal": { post: { tags: ["items"], summary: "I still needed it", description: "Shortens the repurchase interval for that name.", responses: { ...ok, ...errs } } },
    "/prefs": {
      get: { tags: ["items"], summary: "Preferred stores by item name", responses: { "200": { description: "Prefs" }, "401": { $ref: "#/components/responses/Error" } } },
      put: { tags: ["items"], summary: "Set preferred store for a name", description: "Body { name, store }. Credits the token on the write.", responses: { ...ok, ...errs } },
    },
    "/lookup": { get: { tags: ["items"], summary: "Barcode lookup", description: "Query code= digits 8 to 14. Uses UPCitemdb then Open Food Facts. Does not add the item.", parameters: [{ name: "code", in: "query", required: true, schema: { type: "string" } }], responses: { ...ok, ...errs } } },
    "/recipes/import": { post: { tags: ["items"], summary: "Parse a recipe", description: "Body { text } (ingredient lines) or { url }. Returns title and ingredients. Does not add them; use POST /items/batch.", responses: { ...ok, ...errs } } },
  };
}
