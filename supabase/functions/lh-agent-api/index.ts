// lh-agent-api: household list/wishlist for AI agents (Grok, ChatGPT, Claude, …).
// Auth: Authorization: Bearer lh_...  (verify_jwt MUST be OFF)
// Deploy: supabase functions deploy lh-agent-api --project-ref dphkvcdohqsvefbdhsfx --no-verify-jwt
// Secrets: none extra. Uses auto-injected SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const PROJECT_REF = "dphkvcdohqsvefbdhsfx";
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
// PostgREST exposes `public` only on this project, so read list_hub tables through
// the public lh_* views (lh_items, lh_lists, lh_stores, lh_agent_tokens).
const hub = { from: (table: string) => admin.from(`lh_${table}`) };

function corsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin === "null" ? "*" : origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
}

function rateLimited(key: string) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 2000) {
    for (const [k, arr] of hits) {
      if (!arr.length || now - arr[arr.length - 1] > RATE_WINDOW_MS) hits.delete(k);
    }
  }
  return recent.length > RATE_LIMIT;
}

async function sha256Hex(value: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bearerToken(req: Request) {
  const raw = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  return raw.replace(/^Bearer\s+/i, "").trim();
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
  // Inside the edge runtime req.url is http://<ref>.supabase.co/lh-agent-api/… (no /functions/v1),
  // so publish the public URL agents must call.
  return `https://${PROJECT_REF}.supabase.co/functions/v1/lh-agent-api`;
}

type AgentToken = {
  id: string;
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
    .select("id, household_id, name, label, revoked_at, capability, list_id")
    .eq("token_hash", hash)
    .maybeSingle();
  if (error && /capability|list_id/i.test(error.message || "")) {
    // Scope migration not applied yet: household-wide write, like existing tokens.
    ({ data, error } = await hub
      .from("agent_tokens")
      .select("id, household_id, name, label, revoked_at")
      .eq("token_hash", hash)
      .maybeSingle());
  }
  if (error && /label/i.test(error.message || "")) {
    // Token-label migration not applied yet: fall back to the token name.
    ({ data, error } = await hub
      .from("agent_tokens")
      .select("id, household_id, name, revoked_at")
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
  return {
    token: {
      id: data.id,
      household_id: data.household_id,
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

function toMarkdown(kindLabel: string, rows: ReturnType<typeof exportItem>[]) {
  const items = sortExportItems(rows);
  const lines = [`# List Hub — ${kindLabel}`, ""];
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
    lines.push(`- [ ] ${item.name}${qtyNote ? ` — ${qtyNote}` : ""}${state}  \`${item.id}\``);
  }
  lines.push("");
  return lines.join("\n");
}

function csvCell(value: unknown) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(rows: ReturnType<typeof exportItem>[]) {
  const items = sortExportItems(rows);
  const header = ["id", "name", "quantity", "note", "section", "subsection", "preferred_store", "agent_state"];
  const lines = [header.join(",")];
  for (const item of items) {
    lines.push(
      [
        item.id,
        item.name,
        item.quantity,
        item.note,
        item.section,
        item.subsection,
        item.preferred_store,
        item.agent_state,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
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

async function loadHouseholdLists(token: AgentToken) {
  const { data: lists, error } = await hub
    .from("lists")
    .select("id, household_id, slug, name, kind, status, area_id")
    .eq("household_id", token.household_id)
    .neq("status", "archived");
  if (error) throw error;
  let rows = lists || [];
  if (token.list_id) rows = rows.filter((row: { id: string }) => row.id === token.list_id);
  return rows as { id: string; household_id: string; slug: string; name: string; kind: string; status: string; area_id: string | null }[];
}

async function loadOpenItems(token: AgentToken, wish: boolean) {
  const lists = await loadHouseholdLists(token);
  const listIds = lists
    .filter((row) => (wish ? row.kind === "wish" : row.kind !== "wish"))
    .map((row) => row.id);
  if (!listIds.length) return [];
  const { data: items, error: ie } = await hub
    .from("items")
    .select("id, name, qty, notes, category, subsection, preferred_store_id, status, agent_state, agent_note, list_id")
    .in("list_id", listIds)
    .eq("status", "needed")
    .order("created_at", { ascending: true });
  if (ie) throw ie;
  const storeIds = [...new Set((items || []).map((row: { preferred_store_id: string | null }) => row.preferred_store_id).filter(Boolean))];
  let storeNames: Record<string, string> = {};
  if (storeIds.length) {
    const { data: stores } = await hub.from("stores").select("id, name").in("id", storeIds);
    storeNames = Object.fromEntries((stores || []).map((s: { id: string; name: string }) => [s.id, s.name]));
  }
  const listNames = Object.fromEntries(lists.map((l) => [l.id, l.name]));
  return (items || []).map((row: ItemRow & { list_id?: string }) => ({
    ...exportItem({
      ...row,
      store_name: row.preferred_store_id ? storeNames[row.preferred_store_id] || null : null,
    }),
    list_id: row.list_id || null,
    list_name: row.list_id ? listNames[row.list_id] || null : null,
  }));
}

function formatPayload(kind: "list" | "wishlist", format: string, rows: ReturnType<typeof exportItem>[]) {
  const label = kind === "wishlist" ? "Wishlist" : "List";
  if (format === "markdown" || format === "md") return { kind: "text", body: toMarkdown(label, rows), type: "text/markdown; charset=utf-8" };
  if (format === "csv") return { kind: "text", body: toCsv(rows), type: "text/csv; charset=utf-8" };
  return {
    kind: "json",
    body: {
      kind,
      status: "open",
      generated_at: new Date().toISOString(),
      count: rows.length,
      items: sortExportItems(rows),
    },
  };
}

async function resolveStore(householdId: string, store: string | null) {
  const q = String(store || "").trim();
  if (!q) return null;
  const { data: stores } = await hub.from("stores").select("id, name, slug").eq("household_id", householdId);
  const lower = q.toLowerCase();
  const hit = (stores || []).find(
    (s: { id: string; name: string; slug: string }) => s.id === q || s.name.toLowerCase() === lower || s.slug === lower,
  );
  return hit || null;
}

async function updateItemStatus(token: AgentToken, itemId: string, body: { status?: string; store?: string; note?: string }) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  const householdId = token.household_id;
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
  const { data: list } = await hub.from("lists").select("id, household_id").eq("id", item.list_id).maybeSingle();
  if (!list || list.household_id !== householdId) {
    return { code: 404, body: { error: "not_found", message: "No item with that id on this household." } };
  }
  if (token.list_id && item.list_id !== token.list_id) {
    return { code: 404, body: { error: "not_found", message: "No item with that id on this list." } };
  }
  const store = await resolveStore(householdId, body.store || null);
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
    patch.status = "checked";
    patch.bought_at = now;
    patch.agent_state = null;
  } else {
    patch.agent_state = status;
  }
  const { data: updated, error: ue } = await hub.from("items").update(patch).eq("id", itemId).select("id, name, status, preferred_store_id, agent_state, agent_note, qty, notes, category, subsection").maybeSingle();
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
  return {
    code: 200,
    body: {
      ok: true,
      id: itemId,
      status,
      mapped_status: status === "bought" ? "checked" : item.status,
      agent_state: status === "bought" ? null : status,
      store: store ? store.name : null,
      by: token.label,
      item: updated,
    },
  };
}

function openApiSpec(req: Request) {
  const base = apiBase(req);
  return {
    openapi: "3.1.0",
    info: {
      title: "List Hub Agent API",
      version: "1.2.0",
      description:
        "Read a household's grocery List and Wishlist, build a store walk list, add grocery items (name, quantity, store, note, optional list_id), remove items (logged), and mark items in_cart, bought, or unavailable. Authenticate with an lh_ agent token. Tokens may be read or write, and may cover a whole household or one list. Existing household write tokens (including the house portal token) keep working. Items an agent adds show the token's label in the app. Later MCP/OAuth can mint the same token shape.",
    },
    servers: [{ url: base, description: "List Hub agent API" }],
    security: [{ AgentToken: [] }],
    tags: [{ name: "list" }, { name: "wishlist" }, { name: "items" }, { name: "stores" }, { name: "meta" }],
    paths: {
      "/list": {
        get: {
          tags: ["list"],
          summary: "Open grocery list",
          description: "Open List items (status=needed). Markdown is grouped by preferred store, then section, then subsection.",
          parameters: [
            {
              name: "format",
              in: "query",
              schema: { type: "string", enum: ["json", "markdown", "csv"], default: "json" },
            },
            {
              name: "status",
              in: "query",
              schema: { type: "string", enum: ["open"], default: "open" },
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
            "401": { $ref: "#/components/responses/Error" },
            "429": { $ref: "#/components/responses/Error" },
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
              schema: { type: "string", enum: ["open"], default: "open" },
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
            "Inserts one needed row on the household grocery list (not the wishlist). quantity, store (name, slug, or id of a household store), and note are optional. The item shows the token's label as who added it.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AddBody" } } },
          },
          responses: {
            "200": { description: "Inserted", content: { "application/json": { schema: { $ref: "#/components/schemas/AddResult" } } } },
            "400": { $ref: "#/components/responses/Error" },
            "401": { $ref: "#/components/responses/Error" },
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
            "404": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/me": {
        get: {
          tags: ["meta"],
          summary: "What this token can do",
          description: "Household, lists, stores, capability (read or write), and scope (household or one list).",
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
          responses: {
            "200": { description: "Lists", content: { "application/json": { schema: { $ref: "#/components/schemas/ListsResult" } } } },
            "401": { $ref: "#/components/responses/Error" },
          },
        },
      },
      "/stores": {
        get: {
          tags: ["stores"],
          summary: "Household stores",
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
            "Returns open grocery items whose preferred store is this store, plus items with no preferred store. Grouped and ordered by the household's aisle order for that store when one is saved; otherwise the default section/subsection walk order already used in the app. Does not scrape or log into any store site. store may be a name, slug, or id (Walmart, Publix, Kroger, ...).",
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
            "Agent token from List Hub, Menu, AI agents. Prefix lh_. May be read or write, and may cover the whole household or one list. Existing household write tokens keep working.",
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
            list_id: { type: ["string", "null"], format: "uuid" },
            list_name: { type: ["string", "null"] },
          },
        },
        ItemList: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["list", "wishlist"] },
            status: { type: "string", enum: ["open"] },
            generated_at: { type: "string", format: "date-time" },
            count: { type: "integer" },
            items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
          },
        },
        AddBody: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: MAX_NAME },
            quantity: { type: "string", maxLength: MAX_QTY, description: "Free text, e.g. 2 or 2 dozen" },
            store: { type: "string", maxLength: 80, description: "Preferred store: name, slug, or id of a household store" },
            note: { type: "string", maxLength: MAX_NOTE },
            list_id: { type: "string", format: "uuid", description: "List to add to. Defaults to the grocery List, or this token's list when the token is list-scoped." },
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
                scope: { type: "string", enum: ["household", "list"] },
                list_id: { type: ["string", "null"], format: "uuid" },
                household_id: { type: "string", format: "uuid" },
              },
            },
            household: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] } } },
            lists: { type: "array", items: { type: "object" } },
            stores: { type: "array", items: { type: "object" } },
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
            order: { type: "string", enum: ["household", "default"], description: "household = saved aisle order for this store; default = app section/subsection order" },
            count: { type: "integer" },
            groups: { type: "array", items: { type: "object" } },
            items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
          },
        },
      },
      responses: {
        Error: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    },
  };
}

async function groceryListId(token: AgentToken, requestedListId: string | null) {
  const lists = await loadHouseholdLists(token);
  if (requestedListId) {
    const hit = lists.find((row) => row.id === requestedListId);
    return hit ? hit.id : "missing";
  }
  if (token.list_id) {
    const scoped = lists.find((row) => row.id === token.list_id);
    return scoped ? scoped.id : null;
  }
  const rows = lists.filter((row) => row.kind !== "wish");
  const needs = rows.find((row) => row.kind === "needs") || rows[0];
  return needs ? needs.id : null;
}

function optionalText(value: unknown, field: string, max: number): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string" && typeof value !== "number") return { error: `${field} must be a string.` };
  const v = String(value).replace(/\s+/g, " ").trim();
  if (!v) return { value: null };
  if (v.length > max) return { error: `${field} must be ${max} characters or fewer.` };
  return { value: v };
}

async function addItem(token: AgentToken, body: { name?: unknown; quantity?: unknown; store?: unknown; note?: unknown; list_id?: unknown }) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  const householdId = token.household_id;
  const name = typeof body?.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (!name) return { code: 400, body: { error: "bad_name", message: "name is required." } };
  if (name.length > MAX_NAME) return { code: 400, body: { error: "bad_name", message: `name must be ${MAX_NAME} characters or fewer.` } };
  const qty = optionalText(body?.quantity, "quantity", MAX_QTY);
  if ("error" in qty) return { code: 400, body: { error: "bad_quantity", message: qty.error } };
  const note = optionalText(body?.note, "note", MAX_NOTE);
  if ("error" in note) return { code: 400, body: { error: "bad_note", message: note.error } };
  const storeIn = optionalText(body?.store, "store", 80);
  if ("error" in storeIn) return { code: 400, body: { error: "bad_store", message: storeIn.error } };
  const listIn = typeof body?.list_id === "string" ? body.list_id.trim() : "";
  if (token.list_id && listIn && listIn !== token.list_id) {
    return { code: 403, body: { error: "forbidden", message: "This token can only add items to its own list." } };
  }
  let store: { id: string; name: string } | null = null;
  if (storeIn.value) {
    store = await resolveStore(householdId, storeIn.value);
    if (!store) {
      const { data: stores } = await hub.from("stores").select("name").eq("household_id", householdId);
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
    })
    .select("id, name, qty, notes, category, subsection, preferred_store_id, status, agent_state, agent_note, created_by")
    .single();
  if (error) throw error;
  return {
    code: 200,
    body: {
      ok: true,
      added_by: data.created_by || token.label,
      item: exportItem({ ...data, store_name: store ? store.name : null }),
    },
  };
}

async function removeItem(token: AgentToken, itemId: string) {
  if (!tokenCanWrite(token)) return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
  // Same hard delete as the app remove button, done in lh_agent_remove_item so the
  // items_log_removal trigger records this token in list_hub.item_removals.
  // Wishlist items can be removed too. No purchase is recorded.
  const { data, error } = await admin.rpc("lh_agent_remove_item", { p_item_id: itemId, p_token_id: token.id });
  if (error) throw error;
  if (!data || !data.ok) {
    if (data && data.error === "forbidden") {
      return { code: 403, body: { error: "forbidden", message: "This token is read-only." } };
    }
    return { code: 404, body: { error: "not_found", message: "No item with that id on this household." } };
  }
  return { code: 200, body: { ok: true, id: data.id, name: data.name, removed: "deleted", removed_by: data.removed_by } };
}

async function loadHouseholdStores(householdId: string) {
  const { data, error } = await hub
    .from("stores")
    .select("id, slug, name, kind, sort_order")
    .eq("household_id", householdId)
    .eq("active", true)
    .order("sort_order", { ascending: true });
  if (error) throw error;
  return data || [];
}

async function loadAisleOrder(householdId: string, storeId: string): Promise<string[] | null> {
  const { data, error } = await hub
    .from("store_aisle_orders")
    .select("aisles")
    .eq("household_id", householdId)
    .eq("store_id", storeId)
    .maybeSingle();
  if (error && /store_aisle_orders/i.test(error.message || "")) return null;
  if (error) throw error;
  const aisles = data && Array.isArray(data.aisles) ? data.aisles.map((a: unknown) => String(a).trim()).filter(Boolean) : [];
  return aisles.length ? aisles : null;
}

async function buildStoreList(token: AgentToken, storeQ: string) {
  const store = await resolveStore(token.household_id, storeQ);
  if (!store) {
    const stores = await loadHouseholdStores(token.household_id);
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
  const custom = await loadAisleOrder(token.household_id, store.id);
  const ordered = orderForStore(forStore, custom);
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
      order: custom && custom.length ? "household" : "default",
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
  const { data: hh } = await hub.from("households").select("id, name").eq("id", token.household_id).maybeSingle();
  const lists = await loadHouseholdLists(token);
  const stores = await loadHouseholdStores(token.household_id);
  return {
    token: {
      id: token.id,
      label: token.label,
      capability: token.capability,
      scope: token.list_id ? "list" : "household",
      list_id: token.list_id,
      household_id: token.household_id,
    },
    household: hh ? { id: hh.id, name: hh.name } : { id: token.household_id, name: null },
    lists: lists.map((l) => ({ id: l.id, name: l.name, slug: l.slug, kind: l.kind, area_id: l.area_id })),
    stores: stores.map((s: { id: string; name: string; slug: string; kind: string }) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      kind: s.kind,
    })),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  const { url, path } = routePath(req);
  if (rateLimited("ip:" + clientIp(req))) {
    return json(req, 429, { error: "rate_limited", message: "Too many requests. Try again in a minute." }, { "Retry-After": "60" });
  }
  try {
    if (req.method === "GET" && (path === "/openapi.json" || path === "/openapi")) {
      return json(req, 200, openApiSpec(req));
    }

    const authed = await authAgent(req);
    if ("error" in authed) return authed.error;
    if (rateLimited("tok:" + authed.token.id)) {
      return json(req, 429, { error: "rate_limited", message: "Too many requests for this token. Try again in a minute." }, { "Retry-After": "60" });
    }

    if (req.method === "GET" && path === "/me") {
      return json(req, 200, await tokenMe(authed.token));
    }

    if (req.method === "GET" && path === "/lists") {
      const lists = await loadHouseholdLists(authed.token);
      return json(req, 200, { lists });
    }

    if (req.method === "GET" && path === "/stores") {
      const stores = await loadHouseholdStores(authed.token.household_id);
      return json(req, 200, { stores });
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
      if (status !== "open") {
        return json(req, 400, { error: "bad_status", message: "Only status=open is supported." });
      }
      if (!["json", "markdown", "md", "csv"].includes(format)) {
        return json(req, 400, { error: "bad_format", message: "format must be json, markdown, or csv." });
      }
      const kind = path === "/wishlist" ? "wishlist" : "list";
      const rows = await loadOpenItems(authed.token, kind === "wishlist");
      const payload = formatPayload(kind, format, rows);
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

    if (path === "/" || path === "") {
      return json(req, 200, {
        name: "List Hub Agent API",
        docs: apiBase(req) + "/openapi.json",
        endpoints: [
          "GET /me",
          "GET /list",
          "GET /wishlist",
          "GET /lists",
          "GET /stores",
          "GET /store-list?store=",
          "POST /items",
          "POST /items/{id}/remove",
          "POST /items/{id}/status",
          "GET /openapi.json",
        ],
      });
    }

    return json(req, 404, { error: "not_found", message: `No endpoint ${req.method} ${path}. See GET /openapi.json.` });
  } catch (err) {
    console.error("lh-agent-api", String(err));
    return json(req, 500, { error: "failed", message: "Something went wrong.", detail: String(err).slice(0, 200) });
  }
});
