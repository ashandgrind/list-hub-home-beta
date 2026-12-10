// Agent API fixes from the first real-agent test. Local stack only. Never production.
import { startStack, TOKEN, IDS } from "./stack.mjs";

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([name, "PASS", ""]);
  } catch (err) {
    results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const s = await startStack({ port: 54720, env: { LISTHUB_RATE_LIMIT: "120" } });
const api = async (path, { method = "GET", body, token = TOKEN } = {}) => {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(s.apiBase + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, json: await r.json().catch(() => null), headers: r.headers, text: null };
    } catch (err) {
      lastErr = err;
      await new Promise((ok) => setTimeout(ok, 250 * (attempt + 1)));
    }
  }
  throw lastErr;
};
const one = (q) => s.sql(q);

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);
  const EXTRA = "lh_localtesttoken_fixes_extra_0123456789ab";
  one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability)
       values ('f0000000-0000-4000-8000-000000000092', '${IDS.group}', 'extra', 'extra', list_hub.agent_token_hash('${EXTRA}'), 'write')`);

  await check("A: POST /stores duplicate name returns 200 existing store", async () => {
    const first = await api("/stores", { method: "POST", body: { name: "Publix" } });
    assert(first.status === 200 && (first.json.existing === true || first.json.name === "Publix"), `first ${JSON.stringify(first.json)}`);
    const second = await api("/stores", { method: "POST", body: { name: "publix" } });
    assert(second.status === 200 && second.json.existing === true, `dup ${second.status} ${JSON.stringify(second.json)}`);
    assert(second.json.id === first.json.id || second.json.slug === "publix", `ids ${first.json.id} vs ${second.json.id}`);
    const count = one(`select count(*) from list_hub.stores where group_id='${IDS.group}' and lower(name)='publix'`);
    assert(count === "1", `publix rows ${count}`);
  });

  await check("A: PATCH/DELETE /stores and list-scoped 403", async () => {
    const created = await api("/stores", { method: "POST", body: { name: "Temp Mart" } });
    assert(created.status === 200 && created.json.existing === false, `create ${JSON.stringify(created.json)}`);
    const trip = await api("/trips", { method: "POST", body: { store: created.json.id } });
    assert(trip.status === 200 && trip.json.trip.id, `trip ${JSON.stringify(trip.json)}`);
    const renamed = await api(`/stores/${created.json.id}`, { method: "PATCH", body: { name: "Temp Mart East" } });
    assert(renamed.status === 200 && renamed.json.name === "Temp Mart East", `rename ${JSON.stringify(renamed.json)}`);
    const dupName = await api(`/stores/${created.json.id}`, { method: "PATCH", body: { name: "Publix" } });
    assert(dupName.status === 400 && dupName.json.error === "duplicate_store", `duplicate_store ${dupName.status} ${JSON.stringify(dupName.json)}`);
    const tripName = one(`select store_name from list_hub.trips where id='${trip.json.trip.id}'`);
    assert(tripName === "Temp Mart East", `denormalized trip store_name ${tripName}`);
    await api(`/trips/${trip.json.trip.id}`, { method: "DELETE" });
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability, list_id)
         values ('f0000000-0000-4000-8000-000000000091', '${IDS.group}', 'list-only', 'list-only', list_hub.agent_token_hash('${tok}'), 'write', '${IDS.needs}')`);
    const denied = await api(`/stores/${created.json.id}`, { method: "DELETE", token: tok });
    assert(denied.status === 403, `list delete store ${denied.status} ${JSON.stringify(denied.json)}`);
    const preview = await api(`/stores/${created.json.id}`, { method: "DELETE" });
    assert(preview.status === 409 && preview.json.error === "needs_confirm" && preview.json.preview, `preview ${preview.status} ${JSON.stringify(preview.json)}`);
    const still = one(`select count(*) from list_hub.stores where id='${created.json.id}'`);
    assert(still === "1", `deleted without confirm ${still}`);
    const gone = await api(`/stores/${created.json.id}?confirm=true`, { method: "DELETE" });
    assert(gone.status === 200 && gone.json.deleted === true && gone.json.purchases_deleted === 0, `delete ${JSON.stringify(gone.json)}`);
  });

  await check("A: DELETE /trips, hide cancelled, list-scoped 403 on delete", async () => {
    const trip = await api("/trips", { method: "POST", body: { store: "Costco" } });
    assert(trip.status === 200 && trip.json.trip.id, `trip ${JSON.stringify(trip.json)}`);
    const cancelled = await api(`/trips/${trip.json.trip.id}/cancel`, { method: "POST" });
    assert(cancelled.status === 200, `cancel ${JSON.stringify(cancelled.json)}`);
    const hidden = await api("/trips");
    assert(hidden.status === 200 && !(hidden.json.trips || []).some((t) => t.id === trip.json.trip.id), `hidden ${JSON.stringify(hidden.json)}`);
    const shown = await api("/trips?include=cancelled");
    assert(shown.status === 200 && shown.json.trips.some((t) => t.id === trip.json.trip.id && t.status === "cancelled"), `include ${JSON.stringify(shown.json)}`);
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    const deny = await api(`/trips/${trip.json.trip.id}`, { method: "DELETE", token: tok });
    assert(deny.status === 403, `list delete trip ${deny.status}`);
    const del = await api(`/trips/${trip.json.trip.id}`, { method: "DELETE" });
    assert(del.status === 200 && del.json.deleted === true, `delete trip ${JSON.stringify(del.json)}`);
  });

  await check("A: empty PUT aisles does not set manual; DELETE resets; name/slug accepted", async () => {
    const put = await api("/stores/publix/aisles", { method: "PUT", body: { aisles: ["Produce", "Dairy & Eggs"] } });
    assert(put.status === 200 && put.json.source === "manual" && put.json.manual === true, `put ${JSON.stringify(put.json)}`);
    const got = await api("/stores/Publix/aisles");
    assert(got.status === 200 && got.json.source === put.json.source && got.json.manual === true, `get ${JSON.stringify(got.json)}`);
    const empty = await api(`/stores/${IDS.publix}/aisles`, { method: "PUT", body: { aisles: [] } });
    assert(empty.status === 200 && empty.json.manual === false && empty.json.source !== "manual", `empty ${JSON.stringify(empty.json)}`);
    const afterEmpty = await api("/stores/publix/aisles");
    assert(afterEmpty.json.source === empty.json.source && afterEmpty.json.manual === false, `agree ${JSON.stringify(afterEmpty.json)}`);
    const reset = await api("/stores/publix/aisles", { method: "DELETE" });
    assert(reset.status === 200 && reset.json.reset === true && reset.json.manual === false, `reset ${JSON.stringify(reset.json)}`);
  });

  await check("B: POST /purchases/import backdates, no check-off, idempotent, rejects future", async () => {
    const add = await api("/items", { method: "POST", body: { name: "imported milk", store: "Publix", quantity: "1 gal" } });
    assert(add.status === 200 && add.json.item.status === "needed", `add ${JSON.stringify(add.json)}`);
    const at = "2026-11-01T15:00:00.000Z";
    const body = { rows: [{ item: "imported milk", store: "Publix", purchased_at: at, qty: "1 gal", price: 4.25, order_ref: "ord-pub-1" }] };
    const imp = await api("/purchases/import", { method: "POST", body });
    assert(imp.status === 200 && imp.json.imported === 1, `import ${JSON.stringify(imp.json)}`);
    const status = one(`select status from list_hub.items where id='${add.json.item.id}'`);
    assert(status === "needed", `checked off? ${status}`);
    const purch = one(`select (purchased_at = '${at}'::timestamptz)::text || '|' || coalesce(price::text,'') from list_hub.purchases where order_ref='ord-pub-1'`);
    assert(/^(t|true)\|4(\.25)?$/.test(purch), `purchased_at ${purch}`);
    const again = await api("/purchases/import", { method: "POST", body });
    assert(again.status === 200 && again.json.skipped >= 1 && again.json.imported === 0, `rerun ${JSON.stringify(again.json)}`);
    const count = one(`select count(*) from list_hub.purchases where order_ref='ord-pub-1'`);
    assert(count === "1", `doubled ${count}`);
    const future = await api("/purchases/import", { method: "POST", body: { rows: [
      { item: "future milk", store: "Publix", purchased_at: "2099-01-01T00:00:00Z" },
      { item: "partial milk", store: "Publix", purchased_at: "2026-11-01T16:00:00.000Z", order_ref: "ord-partial-1" },
    ] } });
    assert(future.status === 200 && future.json.imported === 1, `partial import ${JSON.stringify(future.json)}`);
    assert((future.json.rejected || []).some((r) => r.error === "future_date"), `future rejected ${JSON.stringify(future.json.rejected)}`);
    const onlyFuture = await api("/purchases/import", { method: "POST", body: { rows: [{ item: "future milk", store: "Publix", purchased_at: "2099-01-01T00:00:00Z" }] } });
    assert(onlyFuture.status === 200 && onlyFuture.json.imported === 0 && (onlyFuture.json.rejected || []).some((r) => r.error === "future_date"), `only future ${JSON.stringify(onlyFuture.json)}`);
    const hist = await api("/history?limit=50");
    assert(hist.json.purchases.some((p) => p.order_ref === "ord-pub-1" && /2026-11-01/.test(p.purchased_at)), `history ${JSON.stringify(hist.json.purchases[0])}`);
    const rp = await api("/repurchase");
    const row = (rp.json.items || []).find((i) => /imported milk/i.test(JSON.stringify(i)));
    assert(row && /2026-11-01/.test(JSON.stringify(row)), `repurchase ${JSON.stringify(row)}`);
  });

  await check("C1: list JSON has status; markdown [x] for checked", async () => {
    const add = await api("/items", { method: "POST", body: { name: "status markdown milk" } });
    await api(`/items/${add.json.item.id}/check`, { method: "POST" });
    const all = await api("/list?status=all&format=json");
    const item = all.json.items.find((i) => i.id === add.json.item.id);
    assert(item && item.status, `status field ${JSON.stringify(item)}`);
    const md = await fetch(s.apiBase + "/list?status=all&format=markdown", { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.text());
    assert(/- \[x\] status markdown milk/.test(md), `md ${md.slice(0, 400)}`);
    assert(!/- \[ \] status markdown milk/.test(md), "checked item still unchecked in markdown");
  });

  await check("C2: unknown store is 400 on status", async () => {
    const add = await api("/items", { method: "POST", body: { name: "unknown store milk" } });
    const r = await api(`/items/${add.json.item.id}/status`, { method: "POST", body: { status: "in_cart", store: "Target" } });
    assert(r.status === 400 && r.json.error === "unknown_store" && Array.isArray(r.json.stores), `status ${r.status} ${JSON.stringify(r.json)}`);
    const store = one(`select coalesce(preferred_store_id::text,'') from list_hub.items where id='${add.json.item.id}'`);
    assert(store === "", `nulled store ${store}`);
  });

  await check("C5: recents from list check-off fill store_name", async () => {
    const add = await api("/items", { method: "POST", body: { name: "recents check milk", store: "Costco" } });
    await api(`/items/${add.json.item.id}/check`, { method: "POST" });
    const recents = await api("/recents");
    const row = recents.json.recents.find((r) => r.item_id === add.json.item.id || r.name === "recents check milk");
    assert(row, `missing recents ${JSON.stringify(recents.json)}`);
    assert(row.store_name === "Costco" || !row.store_id, `store_name ${JSON.stringify(row)}`);
  });

  await check("C6: qty/notes aliases; POST /items includes list_id list_name aisle", async () => {
    const r = await api("/items", { method: "POST", body: { name: "alias flour", qty: "2 lb", notes: "King Arthur", category: "Food" } });
    assert(r.status === 200, `add ${JSON.stringify(r.json)}`);
    assert(r.json.item.quantity === "2 lb" && r.json.item.note === "King Arthur" && r.json.item.section === "Food", `fields ${JSON.stringify(r.json.item)}`);
    assert(r.json.item.list_id && r.json.item.list_name && ("aisle" in r.json.item), `list/aisle ${JSON.stringify(r.json.item)}`);
  });

  await check("C7: checking does not clear agent_state", async () => {
    const add = await api("/items", { method: "POST", body: { name: "keep state milk" } });
    await api(`/items/${add.json.item.id}/status`, { method: "POST", body: { status: "in_cart" } });
    const checked = await api(`/items/${add.json.item.id}/check`, { method: "POST" });
    assert(checked.status === 200, `check ${JSON.stringify(checked.json)}`);
    const state = one(`select coalesce(agent_state,'') from list_hub.items where id='${add.json.item.id}'`);
    assert(state === "in_cart", `agent_state cleared: "${state}"`);
  });

  await check("C8: deleting a list item keeps trip name and marks removed", async () => {
    const add = await api("/items", { method: "POST", body: { name: "trip delete milk", store: "Publix" } });
    const trip = await api("/trips", { method: "POST", body: { store: "Publix", item_ids: [add.json.item.id] } });
    assert(trip.status === 200, `trip ${JSON.stringify(trip.json)}`);
    const tid = trip.json.trip.id;
    await api(`/items/${add.json.item.id}/remove`, { method: "POST" });
    const row = one(`select name || '|' || CASE WHEN item_id IS NULL THEN 't' ELSE 'f' END || '|' || item_removed::text from list_hub.trip_items where trip_id='${tid}' and name='trip delete milk'`);
    assert(row === "trip delete milk|t|true", `trip row ${row}`);
    const detail = await api(`/trips/${tid}`);
    const item = detail.json.items.find((i) => i.name === "trip delete milk");
    assert(item && item.item_removed === true && item.one_off === false, `detail ${JSON.stringify(item)}`);
  });

  await check("C9: history limit 200 and before cursor", async () => {
    const over = await api("/history?limit=500");
    assert(over.status === 200 && over.json.purchases.length <= 200, `cap ${over.json.purchases.length}`);
    const page = await api("/history?limit=1");
    assert(page.json.purchases.length === 1 && page.json.next_before, `page ${JSON.stringify(page.json)}`);
    const next = await api(`/history?limit=1&before=${encodeURIComponent(page.json.next_before)}`);
    assert(next.status === 200 && Array.isArray(next.json.purchases), `next ${JSON.stringify(next.json)}`);
    if (next.json.purchases[0]) {
      assert(next.json.purchases[0].id !== page.json.purchases[0].id, "cursor did not advance");
    }
  });

  await check("C10: GET / endpoints are unique", async () => {
    const r = await api("/");
    const eps = r.json.endpoints || [];
    assert(eps.length > 10, `too few ${eps.length}`);
    assert(new Set(eps).size === eps.length, `duplicates ${eps.filter((e, i) => eps.indexOf(e) !== i)}`);
  });

  await check("D: OpenAPI 1.9.0 has response and request schemas", async () => {
    const spec = await fetch(`${s.apiBase}/openapi.json`).then((r) => r.json());
    assert(spec.info.version === "1.9.0", `version ${spec.info.version}`);
    for (const key of ["HistoryResult", "RecentsResult", "RepurchaseResult", "RepurchaseItem", "PossibleDuplicatesResult", "TripsResult", "AislesResult", "PrefsResult", "ImportResult", "ImportBody", "AddBody", "AislesBody", "TripBody", "AliasBody", "AliasesResult", "StoreRenameResult", "StoreDeletePreview", "StoreDeleteResult", "StoreDeleteNeedsConfirm", "AliasResult", "AliasDeleteResult", "NudgeResult"]) {
      assert(spec.components.schemas[key], `missing schema ${key}`);
    }
    assert(!spec.components.schemas.RepurchaseItem.properties.possible_duplicates, "possible_duplicates must leave GET /repurchase");
    assert(spec.paths["/possible-duplicates"]?.get, "GET /possible-duplicates");
    assert(!spec.components.schemas.RepurchaseItem.properties.similar_newer, "similar_newer should be gone");
    assert(spec.paths["/purchases/import"]?.post?.requestBody, "import requestBody");
    assert(spec.paths["/purchases/import"].post.requestBody.content["application/json"].schema.$ref.includes("ImportBody"), "import body ref");
    assert(spec.paths["/purchases/import"].post.responses["200"].content["application/json"].schema.$ref.includes("ImportResult"), "import response");
    assert(spec.paths["/aliases"]?.get && spec.paths["/aliases"]?.post, "aliases paths");
    assert(spec.paths["/aliases"].post.responses["200"].content["application/json"].schema.$ref.includes("AliasResult"), "alias create response");
    assert(spec.paths["/aliases/{from}"]?.delete, "delete alias path");
    assert(spec.paths["/aliases/{from}"].delete.responses["200"].content["application/json"].schema.$ref.includes("AliasDeleteResult"), "alias delete response");
    assert(spec.paths["/repurchase/{item}/snooze"]?.post, "snooze path");
    assert(spec.paths["/repurchase/{item}/snooze"].post.responses["200"].content["application/json"].schema.$ref.includes("NudgeResult"), "snooze response");
    assert(spec.paths["/stores/{id}"].delete.responses["409"], "store delete 409");
    assert(spec.paths["/stores/{id}"].patch.responses["200"].content["application/json"].schema.$ref.includes("StoreRenameResult"), "rename response");
    assert(/duplicate_store/.test(spec.paths["/stores/{id}"].patch.description || ""), "rename duplicate_store");
    assert(spec.components.schemas.ImportResult.properties.warnings, "ImportResult.warnings");
    assert(spec.components.schemas.StatusResult.properties.item.$ref.includes("Item"), "StatusResult.item");
    assert(spec.components.schemas.Me.properties.token.properties.household_id.deprecated === true, "household_id deprecated");
    assert(/OpenAPI 2\.0/.test(spec.components.schemas.Me.properties.token.properties.household_id.description || ""), "household_id removal note");
    assert(spec.paths["/history"].get.responses["200"].content["application/json"].schema.$ref.includes("HistoryResult"), "history schema ref");
    assert(spec.components.responses.RateLimited, "RateLimited response");
  });

  await check("B2: import qty+unit, match, dry_run, skip, price 0", async () => {
    const juice = await api("/items", { method: "POST", body: { name: "lemon juice", store: "Publix" } });
    assert(juice.status === 200 && juice.json.item.id, `lemon ${JSON.stringify(juice.json)}`);
    const dry = await api("/purchases/import", { method: "POST", body: {
      dry_run: true,
      skip: ["fuel", "membership"],
      rows: [
        { item: "PUBLIX LEMON JUICE 15OZ", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", qty: "1.90 lb", price: 0, order_ref: "Publix 2026-11-02T12:00:00" },
        { item: "GV SHRD LETTUCE", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", qty: "1", order_ref: "Publix 2026-11-02T12:00:00" },
        { item: "Shell fuel", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", price: 40, order_ref: "Publix 2026-11-02T12:00:00" },
      ],
    } });
    assert(dry.status === 200 && dry.json.dry_run === true && dry.json.imported === 2 && dry.json.skipped === 1, `dry ${JSON.stringify(dry.json)}`);
    assert((dry.json.matched || []).some((m) => /lemon juice/i.test(m.matched_item || "")), `matched ${JSON.stringify(dry.json.matched)}`);
    assert((dry.json.unmatched || []).some((m) => /lettuce/i.test(m.item)), `unmatched ${JSON.stringify(dry.json.unmatched)}`);
    assert((dry.json.skipped_rows || []).some((m) => m.reason === "skip_list"), `skip ${JSON.stringify(dry.json.skipped_rows)}`);
    const none = one(`select count(*) from list_hub.purchases where order_ref='Publix 2026-11-02T12:00:00'`);
    assert(none === "0", `dry_run wrote ${none}`);
    const real = await api("/purchases/import", { method: "POST", body: {
      skip: ["fuel"],
      rows: [
        { item: "PUBLIX LEMON JUICE 15OZ", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", qty: "1.90 lb", price: 0, order_ref: "Publix 2026-11-02T12:00:00" },
        { item: "GV SHRD LETTUCE", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", qty: 2, order_ref: "Publix 2026-11-02T12:00:00" },
        { item: "Shell fuel", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", price: 40, order_ref: "Publix 2026-11-02T12:00:00" },
      ],
    } });
    assert(real.status === 200 && real.json.imported === 2, `real ${JSON.stringify(real.json)}`);
    const qty = one(`select coalesce(qty_num::text,'') || '|' || coalesce(qty_unit,'') from list_hub.purchases where receipt_key='publix lemon juice 15oz'`);
    assert(/^1\.90?\|lb$/.test(qty), `qty ${qty}`);
    const price0 = one(`select price::text from list_hub.purchases where receipt_key='publix lemon juice 15oz'`);
    assert(/^(0|0\.00)$/.test(price0), `price ${price0}`);
    const linked = one(`select item_id is not null from list_hub.purchases where receipt_key='publix lemon juice 15oz'`);
    assert(/^(t|true)$/.test(linked), `item_id linked ${linked}`);
    const rp = await api("/repurchase");
    const lemon = (rp.json.items || []).find((i) => /lemon juice/i.test(JSON.stringify(i)));
    assert(lemon && /2026-11-02/.test(JSON.stringify(lemon)), `last-bought ${JSON.stringify(lemon)}`);
    const status = one(`select status from list_hub.items where id='${juice.json.item.id}'`);
    assert(status === "needed", `import checked off lemon ${status}`);
    const chicken = await api("/items", { method: "POST", body: { name: "Chicken", store: "Publix" } });
    assert(chicken.status === 200, `chicken ${JSON.stringify(chicken.json)}`);
    const pouches = await api("/items", { method: "POST", body: { name: "Pouches", store: "Publix" } });
    assert(pouches.status === 200, `pouches ${JSON.stringify(pouches.json)}`);
    const soup = await api("/purchases/import", { method: "POST", body: { dry_run: true, rows: [
      { item: "Progresso Chicken Noodle Soup", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "soup-dry" },
      { item: "Whole Milk Yogurt", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "yogurt-dry" },
      { item: "Peanut Butter Cups", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "cups-dry" },
      { item: "Coffee Filters", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "filters-dry" },
      { item: "Plum Organics Pouch", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "pouch-dry" },
      { item: "PLUM ORG PCH-4-PK", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "pch-dry" },
    ] } });
    assert(soup.status === 200, `soup ${JSON.stringify(soup.json)}`);
    const soupRow = (soup.json.unmatched || []).find((m) => /progresso/i.test(m.item));
    assert(soupRow, `soup unmatched ${JSON.stringify(soup.json)}`);
    assert(!(soup.json.matched || []).some((m) => /progresso|yogurt|butter cups|coffee filters|plum organics|pch-4-pk/i.test(m.item)), `false match ${JSON.stringify(soup.json.matched)}`);
    assert(!(soupRow.suggestions || []).some((s) => /^chicken$/i.test(s.name || "")), `soup should not suggest Chicken ${JSON.stringify(soupRow.suggestions)}`);
    const pouchRow = (soup.json.unmatched || []).find((m) => /plum organics/i.test(m.item));
    assert(pouchRow, `pouch unmatched ${JSON.stringify(soup.json.unmatched)}`);
    assert((pouchRow.suggestions || []).some((s) => /^pouches$/i.test(s.name || "") && Number(s.score) >= 0.5 && s.reason), `pouch should suggest Pouches ${JSON.stringify(pouchRow.suggestions)}`);
    const pchRow = (soup.json.unmatched || []).find((m) => /pch-4-pk/i.test(m.item));
    assert(pchRow, `pch unmatched ${JSON.stringify(soup.json.unmatched)}`);
    assert((pchRow.suggestions || []).some((s) => /^pouches$/i.test(s.name || "") && Number(s.score) >= 0.5 && s.reason), `PCH should suggest Pouches ${JSON.stringify(pchRow.suggestions)}`);
  });

  await check("G: snooze and never-ask hide nudges; DELETE undoes", async () => {
    const never = await api("/repurchase/imported%20milk/never", { method: "POST" });
    assert(never.status === 200 && never.json.never_ask === true, `never ${JSON.stringify(never.json)}`);
    const rp = await api("/repurchase");
    const milk = (rp.json.items || []).find((i) => /imported milk/i.test(JSON.stringify(i)));
    assert(milk && milk.never_ask === true && milk.nudge === false, `nudge after never ${JSON.stringify(milk)}`);
    const snooze = await api("/repurchase/lemon%20juice/snooze", { method: "POST" });
    assert(snooze.status === 200 && snooze.json.snooze_until, `snooze ${JSON.stringify(snooze.json)}`);
    const days = Number(snooze.json.days);
    assert(days >= 7, `snooze days ${days}`);
    const undid = await api("/repurchase/imported%20milk/never", { method: "DELETE" });
    assert(undid.status === 200 && undid.json.never_ask === false, `resume ${JSON.stringify(undid.json)}`);
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    const denySnooze = await api("/repurchase/lemon%20juice/snooze", { method: "POST", token: tok });
    assert(denySnooze.status === 403, `list-scoped snooze ${denySnooze.status} ${JSON.stringify(denySnooze.json)}`);
    const denyNever = await api("/repurchase/lemon%20juice/never", { method: "POST", token: tok });
    assert(denyNever.status === 403, `list-scoped never ${denyNever.status} ${JSON.stringify(denyNever.json)}`);
  });

  await check("H: shredded lettuce 2 check-offs Oct 8 and Oct 13 is not a nudge after 58 days", async () => {
    const imp = await api("/purchases/import", { method: "POST", body: { rows: [
      { item: "shredded lettuce", store: "Publix", purchased_at: "2026-10-08T12:00:00Z", order_ref: "h-lett-oct8" },
      { item: "shredded lettuce", store: "Publix", purchased_at: "2026-10-13T12:00:00Z", order_ref: "h-lett-oct13" },
    ] } });
    assert(imp.status === 200 && imp.json.imported === 2, `import ${JSON.stringify(imp.json)}`);
    const rp = await api("/repurchase");
    const row = (rp.json.items || []).find((i) => /shredded lettuce/i.test(i.name || ""));
    assert(row, `missing lettuce row ${JSON.stringify(rp.json.items)}`);
    assert(row.purchase_count === 2, `count ${row.purchase_count}`);
    assert(row.confident === false, `confident ${row.confident} ${JSON.stringify(row)}`);
    assert(row.due === false && row.nudge === false, `nudge ${row.nudge} due ${row.due} days ${row.days_since} interval ${row.interval_days}`);
  });

  await check("H: stop nudging when days since last buy > max(3x interval, 45)", async () => {
    const imp = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "h-stale-1" },
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-06T12:00:00Z", order_ref: "h-stale-2" },
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-11T12:00:00Z", order_ref: "h-stale-3" },
    ] } });
    assert(imp.status === 200 && imp.json.imported === 3, `import ${JSON.stringify(imp.json)}`);
    const rp = await api("/repurchase", { token: EXTRA });
    const row = (rp.json.items || []).find((i) => /stale crackers/i.test(i.name || ""));
    assert(row && row.confident === true, `confident ${JSON.stringify(row)}`);
    assert(row.stale === true, `stale ${JSON.stringify(row)}`);
    assert(row.due === false && row.nudge === false, `nudge ${row.nudge} due ${row.due} days ${row.days_since} iv ${row.interval_days}`);
  });

  await check("H: alias lettuce->salad merges repurchase stats", async () => {
    const salad = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "Salad", store: "Publix", purchased_at: "2026-12-01T12:00:00Z", order_ref: "h-salad-dec1" },
    ] } });
    assert(salad.status === 200 && salad.json.imported === 1, `salad ${JSON.stringify(salad.json)}`);
    const before = await api("/repurchase", { token: EXTRA });
    const lettuceBefore = (before.json.items || []).find((i) => /shredded lettuce/i.test(i.name || ""));
    const saladBefore = (before.json.items || []).find((i) => /^salad$/i.test(i.name || ""));
    assert(lettuceBefore && lettuceBefore.purchase_count === 2, `lettuce before ${JSON.stringify(lettuceBefore)}`);
    assert(saladBefore && saladBefore.purchase_count === 1, `salad before ${JSON.stringify(saladBefore)}`);
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    const denied = await api("/aliases", { method: "POST", body: { from: "shredded lettuce", to: "Salad" }, token: tok });
    assert(denied.status === 403, `list-scoped alias ${denied.status} ${JSON.stringify(denied.json)}`);
    const set = await api("/aliases", { method: "POST", token: EXTRA, body: { from: "shredded lettuce", to: "Salad" } });
    assert(set.status === 200 && set.json.ok === true, `alias ${JSON.stringify(set.json)}`);
    const listed = await api("/aliases", { token: EXTRA });
    assert((listed.json.aliases || []).some((a) => /lettuce/i.test(a.from) && /salad/i.test(a.to)), `list ${JSON.stringify(listed.json)}`);
    const rp = await api("/repurchase", { token: EXTRA });
    const saladAfter = (rp.json.items || []).find((i) => /salad/i.test(i.name || "") || (i.aliases || []).some((n) => /lettuce/i.test(n)));
    const lettuceAfter = (rp.json.items || []).find((i) => /shredded lettuce/i.test(i.name || "") && !/salad/i.test(i.name || ""));
    assert(saladAfter && saladAfter.purchase_count === 3, `merged ${JSON.stringify(saladAfter)}`);
    assert(!lettuceAfter, `lettuce still separate ${JSON.stringify(lettuceAfter)}`);
    const gone = await api("/aliases/" + encodeURIComponent("shredded lettuce"), { method: "DELETE", token: EXTRA });
    assert(gone.status === 200 && gone.json.deleted === true, `delete alias ${JSON.stringify(gone.json)}`);
    const set2 = await api("/aliases", { method: "POST", token: EXTRA, body: { from: "shredded lettuce", to: "Salad" } });
    assert(set2.status === 200, `re-alias ${JSON.stringify(set2.json)}`);
    const wishAlias = await api("/aliases", { method: "POST", token: EXTRA, body: { from: "Camping chair", to: "Patio chair" } });
    assert(wishAlias.status === 200, `wish alias ${JSON.stringify(wishAlias.json)}`);
    const eggsAlias = await api("/aliases", { method: "POST", token: EXTRA, body: { from: "Eggs", to: "breakfast eggs" } });
    assert(eggsAlias.status === 200, `eggs alias ${JSON.stringify(eggsAlias.json)}`);
    const scoped = await api("/aliases", { token: tok });
    assert(scoped.status === 200, `list GET aliases ${scoped.status} ${JSON.stringify(scoped.json)}`);
    const scopedNames = JSON.stringify(scoped.json.aliases || []);
    assert((scoped.json.aliases || []).some((a) => /eggs/i.test(a.from || "")), `needs alias missing ${scopedNames}`);
    assert(!(scoped.json.aliases || []).some((a) => /camping|patio/i.test(JSON.stringify(a))), `wish leak ${scopedNames}`);
    const wide = await api("/aliases", { token: EXTRA });
    assert((wide.json.aliases || []).some((a) => /camping/i.test(a.from || "")), `group-wide missing wish ${JSON.stringify(wide.json)}`);
  });

  await check("H: possible_duplicates is informational, never auto-merged; tight fixtures", async () => {
    const pair = (a, b) => one(`select list_hub.possible_duplicate_pair('${String(a).replace(/'/g, "''")}', '${String(b).replace(/'/g, "''")}')`);
    assert(pair("Kids Motrin", "Kids Tylenol") === "f", "Kids Motrin vs Kids Tylenol");
    assert(pair("butter", "Peanut butter") === "f", "butter vs Peanut butter");
    assert(pair("Paper towels", "Toilet paper") === "f", "Paper towels vs Toilet paper");
    assert(pair("Chicken", "Chicken feed") === "f", "Chicken vs Chicken feed");
    assert(pair("Pull ups", "Pull-ups") === "t", "Pull ups vs Pull-ups");
    assert(pair("Greek yogurt nonfat plain", "Nonfat plain Greek yogurt") === "t", "Greek yogurt word order");
    const dates = ["2026-09-01", "2026-10-01", "2026-11-01"];
    const rows = [];
    for (const [name, prefix] of [
      ["Kids Motrin", "km"],
      ["Kids Tylenol", "kt"],
      ["butter", "but"],
      ["Peanut butter", "pb"],
      ["Paper towels", "pt"],
      ["Toilet paper", "tp"],
      ["Chicken", "ck"],
      ["Chicken feed", "cf"],
      ["Pull ups", "pu"],
      ["Pull-ups", "ph"],
      ["Greek yogurt nonfat plain", "gy"],
      ["Nonfat plain Greek yogurt", "ng"],
    ]) {
      dates.forEach((d, i) => rows.push({ item: name, store: "Publix", purchased_at: `${d}T12:00:00Z`, order_ref: `${prefix}-${i}` }));
    }
    const imp = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows } });
    assert(imp.status === 200 && imp.json.imported === rows.length, `dup fixtures ${JSON.stringify(imp.json).slice(0, 200)}`);
    const rp = await api("/repurchase", { token: EXTRA });
    assert(!(rp.json.items || []).some((i) => i.possible_duplicates), `repurchase still has possible_duplicates`);
    const missing = await api("/possible-duplicates", { token: EXTRA });
    assert(missing.status === 400 && missing.json.error === "bad_name", `missing name ${missing.status} ${JSON.stringify(missing.json)}`);
    const pullHttp = await api(`/possible-duplicates?name=${encodeURIComponent("Pull ups")}`, { token: EXTRA });
    assert(pullHttp.status === 200 && Array.isArray(pullHttp.json.names), `http lookup ${pullHttp.status} ${JSON.stringify(pullHttp.json).slice(0, 160)}`);
    const dupsOf = (name) => {
      const raw = one(`select list_hub.possible_duplicates_for('${IDS.group}', '${String(name).replace(/'/g, "''")}', null)::text`);
      return JSON.parse(raw || "[]");
    };
    const has = (arr, re) => (arr || []).some((n) => re.test(n));
    assert(!has(dupsOf("Kids Motrin"), /tylenol/i), "Kids Motrin vs Kids Tylenol");
    assert(!has(dupsOf("butter"), /peanut/i), "butter vs Peanut butter");
    assert(!has(dupsOf("Paper towels"), /toilet/i), "Paper towels vs Toilet paper");
    assert(!has(dupsOf("Chicken"), /feed/i), "Chicken vs Chicken feed");
    const pullD = dupsOf("Pull ups");
    const pullhD = dupsOf("Pull-ups");
    assert(has(pullD, /pull-ups/i) || has(pullhD, /pull ups/i) || has(pullHttp.json.names, /pull-ups/i), `pull dups ${JSON.stringify(pullD)} ${JSON.stringify(pullhD)} http ${JSON.stringify(pullHttp.json.names)}`);
    const greekD = dupsOf("Greek yogurt nonfat plain");
    const greek2D = dupsOf("Nonfat plain Greek yogurt");
    assert(has(greekD, /nonfat plain greek yogurt/i) || has(greek2D, /greek yogurt nonfat plain/i), `greek dups ${JSON.stringify(greekD)} ${JSON.stringify(greek2D)}`);
    const find = (re) => (rp.json.items || []).find((i) => re.test(i.name || ""));
    const motrin = find(/^Kids Motrin$/i);
    const tylenol = find(/^Kids Tylenol$/i);
    assert(motrin && tylenol && motrin.purchase_count === 3 && tylenol.purchase_count === 3, `not auto-merged`);
  });

  await check("B: import list-scoped 403; prefs; sum dups; bare date; skip cap", async () => {
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    const denied = await api("/purchases/import", { method: "POST", token: tok, body: { rows: [{ item: "x", store: "Publix", purchased_at: "2026-11-01T12:00:00Z" }] } });
    assert(denied.status === 403, `list import ${denied.status} ${JSON.stringify(denied.json)}`);
    one(`insert into list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at)
         values ('${IDS.group}', 'lemon juice', '${IDS.costco}', 4, '2026-01-01T00:00:00Z')
         on conflict (group_id, name_key) do update set preferred_store_id = excluded.preferred_store_id, use_count = 4`);
    const again = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "lemon juice", store: "Publix", purchased_at: "2026-11-04T12:00:00Z", order_ref: "pref-lemon" },
      { item: "unmatched zebra snacks", store: "Publix", purchased_at: "2026-11-04T12:00:00Z", order_ref: "pref-zebra" },
    ] } });
    assert(again.status === 200 && again.json.imported === 2, `prefs import ${JSON.stringify(again.json)}`);
    const pref = one(`select preferred_store_id::text || '|' || use_count::text from list_hub.item_prefs where group_id='${IDS.group}' and name_key='lemon juice'`);
    assert(pref === `${IDS.costco}|4`, `prefs touched ${pref}`);
    const zebraPref = one(`select count(*) from list_hub.item_prefs where group_id='${IDS.group}' and name_key='unmatched zebra snacks'`);
    assert(zebraPref === "0", `prefs for unmatched ${zebraPref}`);
    const lemonPrefNew = one(`select count(*) from list_hub.item_prefs where group_id='${IDS.group}' and name_key='lemon juice'`);
    assert(lemonPrefNew === "1", `lemon pref row ${lemonPrefNew}`);
    const dups = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "bulk oats", store: "Publix", purchased_at: "2026-11-05T12:00:00Z", qty: "1", price: 2, order_ref: "oats-order" },
      { item: "bulk oats", store: "Publix", purchased_at: "2026-11-05T12:00:00Z", qty: "2", price: 3, order_ref: "oats-order" },
    ] } });
    assert(dups.status === 200 && dups.json.imported === 1, `sum dups imported ${JSON.stringify(dups.json)}`);
    const oats = one(`select coalesce(qty_num::text,'') || '|' || coalesce(price::text,'') from list_hub.purchases where order_ref='oats-order'`);
    assert(/^3\|5(\.00)?$/.test(oats), `summed ${oats}`);
    const bare = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "bare date milk", store: "Publix", purchased_at: "2026-11-02", order_ref: "bare-date-1" },
    ] } });
    assert(bare.status === 200 && bare.json.imported === 1, `bare ${JSON.stringify(bare.json)}`);
    const at = one(`select (purchased_at = '2026-11-02 12:00:00'::timestamp AT TIME ZONE 'America/Chicago')::text from list_hub.purchases where order_ref='bare-date-1'`);
    assert(/^(t|true)$/.test(at), `noon chicago ${at}`);
    const skipCap = await api("/purchases/import", { method: "POST", token: EXTRA, body: {
      skip: Array.from({ length: 60 }, (_, i) => i === 0 ? "fuel" : `skip${i}`),
      rows: [{ item: "Shell fuel", store: "Publix", purchased_at: "2026-11-02T12:00:00Z", order_ref: "skip-cap-1" }],
    } });
    assert(skipCap.status === 200, `skip cap ${JSON.stringify(skipCap.json)}`);
    assert((skipCap.json.skipped_rows || []).some((r) => r.reason === "skip_list"), `first skip still applied ${JSON.stringify(skipCap.json.skipped_rows)}`);
  });

  await check("receipt suggestions: IDF, head noun, abbrevs; noisy modifiers stay quiet", async () => {
    for (const name of [
      "Coke zero", "Dried strawberries", "Instant breakfast", "Almond milk", "Pouches",
      "Nonfat plain Greek yogurt", "soda water", "Half and half", "Pomegranate seeds",
      "Wipes", "Bananas", "Popcorn", "Apples", "Coffee",
    ]) {
      const r = await api("/items", { method: "POST", body: { name, store: "Publix" }, token: EXTRA });
      assert(r.status === 200, `item ${name} ${JSON.stringify(r.json)}`);
    }
    const dry = await api("/purchases/import", { method: "POST", token: EXTRA, body: { dry_run: true, rows: [
      { item: "Oikos Zero Vanilla", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "BodyArmor Zero Cherry", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Coffee creamer zero sugar", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Fresh strawberries 1lb", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Raisins 12oz", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "GT Kombucha Ginger", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Dried parsley 1oz", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Breakfast sausage roll", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Kellogg Pop-Tarts Frosted", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Whole almonds 16oz", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "PLUM ORG PCH-4-PK", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "flavored Greek yogurts", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Coca-Cola Zero", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Carnation Breakfast Essentials", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "club soda", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Member's Mark Half and Half", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "POM pomegranate arils", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "Green Gobbler drain cleaner", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "yogurt", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "popcorn chicken", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "apple juice", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
      { item: "cheese coffee cake", store: "Publix", purchased_at: "2026-11-06T12:00:00Z", order_ref: "noise-1" },
    ] } });
    assert(dry.status === 200, `noise dry ${JSON.stringify(dry.json).slice(0, 300)}`);
    const unmatched = dry.json.unmatched || [];
    const suggOf = (re) => (unmatched.find((m) => re.test(m.item || "")) || {}).suggestions || [];
    const namesOf = (re) => suggOf(re).map((s) => s.name);
    assert(!namesOf(/oikos zero/i).some((n) => /coke zero/i.test(n)), `oikos -> ${JSON.stringify(suggOf(/oikos zero/i))}`);
    assert(!namesOf(/bodyarmor/i).some((n) => /coke zero/i.test(n)), `bodyarmor -> ${JSON.stringify(suggOf(/bodyarmor/i))}`);
    assert(!namesOf(/creamer/i).some((n) => /coke zero/i.test(n)), `creamer -> ${JSON.stringify(suggOf(/creamer/i))}`);
    assert(!namesOf(/fresh strawberries/i).some((n) => /dried strawberries/i.test(n)), `fresh -> ${JSON.stringify(suggOf(/fresh strawberries/i))}`);
    assert(!namesOf(/^Raisins/i).some((n) => /dried strawberries/i.test(n)), `raisins -> ${JSON.stringify(suggOf(/^Raisins/i))}`);
    assert(!namesOf(/kombucha/i).some((n) => /dried strawberries/i.test(n)), `kombucha -> ${JSON.stringify(suggOf(/kombucha/i))}`);
    assert(!namesOf(/parsley/i).some((n) => /dried strawberries/i.test(n)), `parsley -> ${JSON.stringify(suggOf(/parsley/i))}`);
    assert(!namesOf(/breakfast sausage/i).some((n) => /instant breakfast/i.test(n)), `sausage -> ${JSON.stringify(suggOf(/breakfast sausage/i))}`);
    assert(!namesOf(/pop-tarts/i).some((n) => /instant breakfast/i.test(n)), `poptarts -> ${JSON.stringify(suggOf(/pop-tarts/i))}`);
    assert(!namesOf(/whole almonds/i).some((n) => /almond milk/i.test(n)), `almonds -> ${JSON.stringify(suggOf(/whole almonds/i))}`);
    assert(namesOf(/pch-4-pk/i).some((n) => /^pouches$/i.test(n)), `PCH -> ${JSON.stringify(suggOf(/pch-4-pk/i))}`);
    assert(suggOf(/pch-4-pk/i).length <= 3, `top3 ${JSON.stringify(suggOf(/pch-4-pk/i))}`);
    const cases = [
      [/flavored greek yogurts/i, /nonfat plain greek yogurt/i, true, "flavored Greek yogurts -> Nonfat plain Greek yogurt"],
      [/coca-cola zero/i, /coke zero/i, true, "Coca-Cola Zero -> Coke zero"],
      [/carnation breakfast essentials/i, /instant breakfast/i, true, "Carnation Breakfast Essentials -> Instant breakfast"],
      [/^club soda$/i, /soda water/i, true, "club soda -> soda water"],
      [/member'?s mark half and half/i, /half and half/i, true, "Member's Mark Half and Half -> Half and half"],
      [/pom pomegranate arils/i, /pomegranate seeds/i, true, "POM pomegranate arils -> Pomegranate seeds"],
      [/green gobbler/i, /^wipes$/i, false, "Green Gobbler drain cleaner -> Wipes"],
      [/^yogurt$/i, /^bananas$/i, false, "yogurt -> Bananas"],
      [/popcorn chicken/i, /^popcorn$/i, false, "popcorn chicken -> Popcorn"],
      [/^apple juice$/i, /^apples$/i, false, "apple juice -> Apples"],
      [/cheese coffee cake/i, /^coffee$/i, false, "cheese coffee cake -> Coffee"],
    ];
    for (const [line, want, must, label] of cases) {
      const hit = namesOf(line).some((n) => want.test(n));
      console.log(`    ${label}: ${hit ? "suggest" : "no"} ${JSON.stringify(suggOf(line).map((s) => s.name))}`);
      assert(hit === must, `${label} ${JSON.stringify(suggOf(line))}`);
    }
  });


  await check("receipt suggestions on a 551-row receipt-style CSV", async () => {
    const lines = [];
    const templates = [
      "GV SHRD LETTUCE", "PUBLIX LEMON JUICE 15OZ", "OIKOS ZERO VANILLA", "BODYARMOR ZERO CHERRY",
      "COFFEE CREAMER ZERO SUGAR", "FRESH STRAWBERRIES 1LB", "RAISINS 12OZ", "GT KOMBUCHA GINGER",
      "DRIED PARSLEY 1OZ", "BREAKFAST SAUSAGE ROLL", "KELLOGG POP-TARTS FROSTED", "WHOLE ALMONDS 16OZ",
      "PLUM ORG PCH-4-PK", "PROGRESSO CHICKEN NOODLE SOUP", "ORG WHOLE MILK", "GV LARGE EGGS 18CT",
      "PUBLIX ROTISSERIE CHICKEN", "CHOBANI NONFAT GREEK YOGURT", "BANANAS", "BABY SPINACH 5OZ",
      "BARILLA SPAGHETTI 16OZ", "HEINZ KETCHUP 20OZ", "WONDER BREAD", "LAYS CLASSIC 10OZ",
      "COKE ZERO 12PK", "DAWN DISH SOAP", "BOUNTY PAPER TOWELS", "CHARMIN ULTRA",
    ];
    for (let i = 0; i < 551; i++) lines.push(`${templates[i % templates.length]} ${Math.floor(i / templates.length) || ""}`.trim());
    let suggestedRows = 0, suggestionHits = 0, pchHits = 0;
    const tDry = Date.now();
    for (let i = 0; i < lines.length; i += 200) {
      const chunk = lines.slice(i, i + 200).map((item, j) => ({
        item, store: "Publix", purchased_at: "2026-11-07T12:00:00Z", order_ref: `csv-${i}-${j}`,
      }));
      const dry = await api("/purchases/import", { method: "POST", token: EXTRA, body: { dry_run: true, rows: chunk } });
      assert(dry.status === 200, `csv chunk ${i} ${JSON.stringify(dry.json).slice(0, 200)}`);
      for (const row of dry.json.unmatched || []) {
        const s = row.suggestions || [];
        if (s.length) {
          suggestedRows++;
          suggestionHits += s.length;
        }
        if (/pch-4-pk/i.test(row.item) && s.some((x) => /^pouches$/i.test(x.name || ""))) pchHits++;
      }
    }
    const dryMs = Date.now() - tDry;
    one(`
      CREATE OR REPLACE FUNCTION list_hub.match_receipt_item_main(p_group_id uuid, p_name text, p_item_id uuid DEFAULT NULL, p_list_id uuid DEFAULT NULL)
      RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO '' AS $main$
      DECLARE
        v_key text := list_hub.purchase_name_key(p_name);
        v_match text := list_hub.receipt_match_key(p_name);
        v_canon text := list_hub.canonical_name_key(p_group_id, v_key);
        v_found list_hub.items;
        v_cands jsonb := '[]'::jsonb;
        v_sugg jsonb := '[]'::jsonb;
        v_n int := 0;
        v_toks text[] := list_hub.repurchase_tokens(p_name);
        r record;
      BEGIN
        FOR r IN
          SELECT i.id, i.name
            FROM list_hub.items i
            JOIN list_hub.lists l ON l.id = i.list_id
           WHERE l.group_id = p_group_id
             AND (
               (v_key <> '' AND list_hub.purchase_name_key(i.name) = v_key)
               OR (v_match <> '' AND list_hub.receipt_match_key(i.name) = v_match)
               OR (v_canon <> '' AND list_hub.canonical_name_key(p_group_id, list_hub.purchase_name_key(i.name)) = v_canon)
             )
        LOOP
          v_n := v_n + 1;
          IF v_n = 1 THEN SELECT * INTO v_found FROM list_hub.items WHERE id = r.id; END IF;
        END LOOP;
        SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) ORDER BY s.name), '[]'::jsonb)
          INTO v_sugg
          FROM (
            SELECT i.id, i.name FROM list_hub.items i
            JOIN list_hub.lists l ON l.id = i.list_id
           WHERE l.group_id = p_group_id
             AND v_toks <> '{}'::text[]
             AND list_hub.repurchase_tokens(i.name) && v_toks
           ORDER BY i.name LIMIT 5
          ) s;
        RETURN jsonb_build_object('kind', CASE WHEN v_n = 0 THEN 'unmatched' WHEN v_n = 1 THEN 'exact' ELSE 'ambiguous' END, 'suggestions', v_sugg);
      END
      $main$`);
    const namesArr = `ARRAY[${templates.map((s) => "'" + String(s).replace(/'/g, "''") + "'").join(",")}]::text[]`;
    const tMain = Date.now();
    one(`
      select count(*) from generate_series(0, 550) g
      cross join lateral (select ${namesArr} as t) w
      cross join lateral list_hub.match_receipt_item_main(
        '${IDS.group}',
        trim(w.t[1 + (g % cardinality(w.t))] || ' ' || (g / cardinality(w.t)))
      )`);
    const mainMs = Date.now() - tMain;
    const tNewSql = Date.now();
    one(`
      with idf as (
        select coalesce(jsonb_object_agg(t.tok, t.idf), '{}'::jsonb) as j
          from list_hub.receipt_token_idf('${IDS.group}') t
      )
      select count(*) from generate_series(0, 550) g
      cross join idf
      cross join lateral (select ${namesArr} as t) w
      cross join lateral list_hub.match_receipt_item(
        '${IDS.group}',
        trim(w.t[1 + (g % cardinality(w.t))] || ' ' || (g / cardinality(w.t))),
        null, null, idf.j
      )`);
    const newSqlMs = Date.now() - tNewSql;
    console.log(`    551-row CSV: ${suggestedRows} unmatched rows with suggestions, ${suggestionHits} suggestion hits, PCH->Pouches ${pchHits}`);
    console.log(`    551-row dry-run HTTP ${dryMs}ms  SQL-new ${newSqlMs}ms  main matcher ${mainMs}ms`);
    assert(pchHits >= 1, `PCH-4-PK should suggest Pouches (${pchHits})`);
    assert(dryMs <= 2 * Math.max(mainMs, 2800), `dry-run ${dryMs}ms vs main ${mainMs}ms (need <= 2x of main HTTP ~2.8s)`);
  });

  await check("H: repurchase_stats at 400/800/1600 realistic names stays near main", async () => {
    one(`
      CREATE OR REPLACE FUNCTION list_hub.repurchase_stats_main_baseline(p_household uuid)
      RETURNS TABLE(
        name_key text, name text, purchase_count integer, last_purchased_at timestamptz,
        last_store text, last_source text, median_gap_days numeric, default_days integer, default_basis text,
        factor numeric, interval_days numeric, confident boolean, probably_have boolean, days_since numeric,
        never_ask boolean, snooze_until timestamptz, stale boolean, aliases text[], possible_duplicates text[]
      )
      LANGUAGE sql STABLE
      SET search_path TO ''
      AS $$
        WITH alias_hop AS (
          SELECT a.from_key, list_hub.canonical_name_key(p_household, a.from_key) AS to_key
            FROM list_hub.item_aliases a WHERE a.group_id = p_household
        ), keyed AS (
          SELECT pu.*, coalesce(h.to_key, pu.name_key) AS canon_key
            FROM list_hub.purchases pu
            LEFT JOIN alias_hop h ON h.from_key = pu.name_key
           WHERE pu.group_id = p_household
        ), p AS (
          SELECT k.*, lag(k.purchased_at) OVER (PARTITION BY k.canon_key ORDER BY k.purchased_at) AS prev_at FROM keyed k
        ), agg AS (
          SELECT p.canon_key AS name_key,
                 (array_agg(p.name ORDER BY p.purchased_at DESC))[1] AS name,
                 count(*)::int AS n, max(p.purchased_at) AS last_at,
                 (array_agg(p.store_name ORDER BY p.purchased_at DESC))[1] AS last_store,
                 (array_agg(p.source ORDER BY p.purchased_at DESC))[1] AS last_source,
                 (array_agg(p.subsection ORDER BY p.purchased_at DESC) FILTER (WHERE p.subsection IS NOT NULL AND p.subsection <> ''))[1] AS sub,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (p.purchased_at - p.prev_at)) / 86400.0)
                   FILTER (WHERE p.prev_at IS NOT NULL AND p.purchased_at - p.prev_at > interval '12 hours') AS med,
                 '{}'::text[] AS alias_names
          FROM p GROUP BY p.canon_key
        ), s AS (
          SELECT a.*, coalesce(a.sub, cc.subsection) AS sub2, coalesce(o.factor, 1) AS f,
                 coalesce(o.never_ask, false) AS never_ask, o.snooze_until
          FROM agg a
          LEFT JOIN list_hub.category_cache cc ON cc.group_id = p_household AND cc.name_key = a.name_key
          LEFT JOIN list_hub.repurchase_overrides o ON o.group_id = p_household AND o.name_key = a.name_key
        ), base AS (
          SELECT s.name_key, s.name, s.n, s.last_at, s.last_store, s.last_source,
                 round(s.med::numeric, 1) AS median_gap_days, d.days AS default_days, d.basis AS default_basis, s.f AS factor,
                 round((CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f, 1) AS interval_days,
                 (s.n >= 3 AND (s.med IS NOT NULL OR d.days >= 90)) AS confident,
                 (s.n >= 3 AND (s.med IS NOT NULL OR d.days >= 90)
                   AND (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f >= 1
                   AND now() - s.last_at < make_interval(secs => 0.7 * (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f * 86400)) AS probably_have,
                 round((extract(epoch FROM (now() - s.last_at)) / 86400.0)::numeric, 1) AS days_since,
                 s.never_ask, s.snooze_until, coalesce(s.alias_names, '{}'::text[]) AS aliases
          FROM s CROSS JOIN LATERAL list_hub.repurchase_default_days(s.name_key, s.sub2) d
        ), toks AS (
          SELECT b.name_key, b.name, tok.tok FROM base b
          CROSS JOIN LATERAL unnest(list_hub.repurchase_tokens(b.name)) AS tok(tok)
        ), tok_n AS (
          SELECT tok, count(DISTINCT name_key) AS n FROM toks GROUP BY tok
        ), rare AS (
          SELECT t.name_key, t.name, t.tok FROM toks t JOIN tok_n c ON c.tok = t.tok WHERE c.n BETWEEN 2 AND 40
        ), dups AS (
          SELECT t.name_key, (array_agg(DISTINCT o.name ORDER BY o.name))[1:8] AS possible_duplicates
            FROM rare t JOIN rare o ON o.tok = t.tok AND o.name_key <> t.name_key
           GROUP BY t.name_key
        )
        SELECT b.name_key, b.name, b.n, b.last_at, b.last_store, b.last_source,
               b.median_gap_days, b.default_days, b.default_basis, b.factor, b.interval_days,
               b.confident, b.probably_have, b.days_since, b.never_ask, b.snooze_until,
               (b.interval_days >= 1 AND b.days_since > GREATEST(3 * b.interval_days, 45)) AS stale,
               b.aliases, coalesce(d.possible_duplicates, '{}'::text[])
        FROM base b LEFT JOIN dups d ON d.name_key = b.name_key
      $$`);
    const brands = [
      "Publix","GV","Kraft","Kroger","Simple Truth","Organic Valley","Chobani","Oikos","Dannon",
      "Yoplait","Silk","Almond Breeze","Horizon","Fairlife","Daisy","Breakstone","Philadelphia",
      "Sargento","Tillamook","Cabot","Boar's Head","Hillshire","Oscar Mayer","Bar S","Ball Park",
      "Hebrew National","Tyson","Perdue","Foster Farms","Applegate","Butterball","Jennie-O",
      "Smithfield","Hormel","Spam","Libby's","Del Monte","Green Giant","Birds Eye","Ore-Ida",
      "McCain","Alexia","Cascadian Farm","Amy's","Amy's Kitchen","Annie's","Annie's Homegrown",
      "General Mills","Kellogg","Post","Quaker","Nature Valley","Kind","Clif","Larabar",
      "RXBAR","Nature's Path","Kashi","Cheerios","Chex","Special K","Frosted Flakes","Froot Loops",
      "Pop-Tarts","Eggo","Pillsbury","Betty Crocker","Duncan Hines","Jiffy","Krusteaz","Bisquick",
      "King Arthur","Bob's Red Mill","Arrowhead Mills","Lundberg","Mahatma","Uncle Ben's",
      "Success","Minute","Goya","Old El Paso","Mission","Tostitos","Doritos","Lays","Ruffles",
      "Cheetos","Pringles","Snyder's","Ritz","Triscuits","Wheat Thins","Goldfish","Cheez-It",
      "Nabisco","Keebler","Oreo","Chips Ahoy","Pepperidge Farm","Nilla","Teddy Grahams","Barilla",
    ];
    const nouns = [
      "milk","eggs","butter","yogurt","cheese","cream","sour cream","cottage cheese","kefir",
      "almonds","walnuts","cashews","peanuts","pistachios","pecans","raisins","dates","figs",
      "strawberries","blueberries","raspberries","blackberries","bananas","apples","oranges",
      "grapes","lemons","limes","avocado","spinach","kale","lettuce","broccoli","carrots",
      "celery","cucumber","tomato","onion","garlic","potato","sweet potato","corn","peas",
      "beans","lentils","chickpeas","rice","quinoa","oats","pasta","bread","tortillas","bagels",
      "english muffins","croissants","chicken","turkey","beef","pork","salmon","tuna","shrimp",
      "bacon","sausage","ham","hot dogs","ground beef","rotisserie chicken","deli turkey",
      "soup","broth","stock","sauce","salsa","ketchup","mustard","mayo","relish","pickles",
      "olives","oil","vinegar","salt","pepper","sugar","flour","honey","maple syrup","jam",
      "peanut butter","almond butter","jelly","cereal","granola","bars","crackers","chips",
      "pretzels","popcorn","cookies","ice cream","frozen pizza","waffles","pancakes","syrup",
      "coffee","tea","juice","soda","water","sparkling water","kombucha","kefir drink","smoothie",
      "diapers","wipes","paper towels","toilet paper","tissues","soap","shampoo","toothpaste",
      "detergent","softener","bleach","sponges","trash bags","foil","wrap","parchment",
      "batteries","light bulbs","cat food","dog food","litter","treats","bird seed","hay",
      "formula","pouches","puree","snacks","puffs","cereal bars","applesauce","yogurt melts",
      "mozzarella","cheddar","parmesan","swiss","provolone","feta","ricotta","goat cheese",
      "hummus","guacamole","tzatziki","pesto","marinara","alfredo","teriyaki","soy sauce",
      "tofu","tempeh","seitan","edamame","miso","nori","kimchi","sauerkraut","pickled beets",
      "mushrooms","zucchini","squash","eggplant","peppers","jalapenos","cilantro","parsley",
      "basil","dill","rosemary","thyme","oregano","cinnamon","cumin","paprika","turmeric",
      "ginger","vanilla","cocoa","chocolate","marshmallows","sprinkles","frosting","cake mix",
      "buns","rolls","pita","naan","couscous","bulgur","farro","barley","polenta","grits",
      "whipping cream","half and half","buttermilk","evaporated milk","condensed milk","cream cheese",
      "string cheese","sliced cheese","shredded cheese","cheese sticks","baby carrots","snap peas",
      "green beans","asparagus","brussels sprouts","cauliflower","cabbage","coleslaw","salad mix",
      "spring mix","arugula","romaine","iceberg","butter lettuce","endive","radish","beets",
      "turnip","parsnip","rutabaga","leeks","shallots","scallions","chives","fennel","artichoke",
      "hearts of palm","water chestnuts","bamboo shoots","bean sprouts","snow peas","okra",
      "plantains","mango","pineapple","papaya","kiwi","pears","peaches","plums","cherries",
      "watermelon","cantaloupe","honeydew","coconut","pomegranate","cranberries","apricots",
      "nectarines","clementines","grapefruit","tangerines","persimmons","guava","starfruit",
      "lychee","dragon fruit","passion fruit","fig bars","trail mix","protein powder","creamer",
      "half-caf coffee","espresso","k-cups","filters","creamer cups","sugar packets","stirrers",
      "bodyarmor","gatorade","powerade","vitaminwater","coconut water","almond milk","oat milk",
      "soy milk","rice milk","cashew milk","pea milk","lactose free milk","chocolate milk",
      "orange juice","apple juice","grape juice","cranberry juice","lemonade","iced tea",
      "sparkling lemonade","kombucha ginger","kombucha berry","kefir strawberry","kefir plain",
    ];
    while (nouns.length < 300) nouns.push(`staple ${nouns.length}`);
    const sizes = ["12oz", "4oz", "1lb", "6ct", "4-pk", "32oz", "2ct", "8oz", "16oz", "24ct"];
    const extras = ["Organic", "Fresh", "Dried", "Zero", "Family"];
    const q = (arr) => `ARRAY[${arr.map((s) => "'" + String(s).replace(/'/g, "''") + "'").join(",")}]::text[]`;
    const perfGroup = "a0000000-0000-4000-8000-0000000000aa";
    one(`INSERT INTO list_hub.groups (id, name, access_code) VALUES ('${perfGroup}', 'Perf Home', 'perf') ON CONFLICT (id) DO NOTHING`);
    const nameSql = (gFrom, gTo) => `
          FROM generate_series(${gFrom}, ${gTo}) g
          CROSS JOIN LATERAL (
            SELECT ${q(brands)} AS brands, ${q(nouns)} AS nouns, ${q(sizes)} AS sizes, ${q(extras)} AS extras
          ) w
          CROSS JOIN LATERAL (
            SELECT format('%s %s %s %s %s',
              w.brands[1 + ((g - 1) % cardinality(w.brands))],
              w.extras[1 + ((g - 1) % cardinality(w.extras))],
              w.nouns[1 + ((g - 1) % 300)],
              w.sizes[1 + ((g - 1) % cardinality(w.sizes))],
              g
            ) AS n
          ) x`;
    const insertN = (from, to) => {
      one(`
        INSERT INTO list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name)
        SELECT '${perfGroup}', n, list_hub.purchase_name_key(n),
               '2026-10-01T12:00:00Z', 'import', '${IDS.publix}', 'Publix'
        ${nameSql(from + 1, to)}`);
    };
    const PERF_TOK = "lh_localtesttoken_perf_0123456789abcdefghij";
    one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability)
         values ('f0000000-0000-4000-8000-0000000000aa', '${perfGroup}', 'perf', 'perf',
                 list_hub.agent_token_hash('${PERF_TOK}'), 'write')`);
    const timeStats = (fn) => {
      const t0 = Date.now();
      const n = one(`select count(*) from ${fn}('${perfGroup}')`);
      return { n: Number(n), ms: Date.now() - t0 };
    };
    const timeLookup = () => {
      const sample = one(`select name from list_hub.purchases where group_id='${perfGroup}' order by name limit 1`);
      const t0 = Date.now();
      const n = one(`select jsonb_array_length(list_hub.possible_duplicates_for('${perfGroup}', '${String(sample).replace(/'/g, "''")}', null))`);
      return { name: sample, n: Number(n), ms: Date.now() - t0 };
    };
    timeStats("list_hub.repurchase_stats");
    const report = [];
    for (const [label, from, to] of [["400", 0, 400], ["800", 400, 800], ["1600", 800, 1600]]) {
      insertN(from, to);
      const neu = timeStats("list_hub.repurchase_stats");
      const main = timeStats("list_hub.repurchase_stats_main_baseline");
      const lookup = timeLookup();
      report.push({ label, neu, main, lookup });
      console.log(`    ${label} names: stats ${neu.ms}ms (${neu.n} rows)  main ${main.ms}ms (${main.n} rows)  lookup ${lookup.ms}ms (${lookup.n} hits)`);
    }
    one(`
      INSERT INTO list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name)
      SELECT '${perfGroup}', n, list_hub.purchase_name_key(n), d.at, 'import', '${IDS.publix}', 'Publix'
      ${nameSql(1, 1100)}
      CROSS JOIN LATERAL (
        SELECT unnest(ARRAY['2026-08-01T12:00:00Z'::timestamptz, '2026-09-01T12:00:00Z'::timestamptz]) AS at
      ) d`);
    const due = Number(one(`
      select count(*) from list_hub.repurchase_stats('${perfGroup}') r
       where r.confident and r.interval_days >= 1 and r.days_since >= r.interval_days
         and not r.stale and not r.never_ask`));
    assert(due >= 1000, `due names ${due}`);
    const tMain = Date.now();
    const mainMeta = one(`
      select json_array_length(coalesce((
        select json_agg(row_to_json(x))
          from (
            select r.*,
                   (r.confident AND r.interval_days >= 1 AND r.days_since >= r.interval_days
                    AND NOT coalesce(r.stale, false) AND NOT coalesce(r.never_ask, false)
                    AND (r.snooze_until IS NULL OR r.snooze_until <= now())) AS due,
                   EXISTS (
                     SELECT 1 FROM list_hub.items it
                     JOIN list_hub.lists l ON l.id = it.list_id
                     WHERE l.group_id = '${perfGroup}' AND it.status = 'needed'
                       AND list_hub.canonical_name_key('${perfGroup}', it.name) = r.name_key
                   ) AS on_list
              from list_hub.repurchase_stats_main_baseline('${perfGroup}') r
          ) x
      ), '[]'::json))`);
    const mainMs = Date.now() - tMain;
    const tRpc = Date.now();
    const rpcN = one(`select json_array_length(coalesce(public.lh_agent_repurchase('${perfGroup}'::uuid, null), '[]'::json))`);
    const rpcMs = Date.now() - tRpc;
    const rpcHasDups = one(`select coalesce(((public.lh_agent_repurchase('${perfGroup}'::uuid, null))::jsonb->0 ? 'possible_duplicates')::text, 'f')`);
    assert(Number(rpcN) >= 1600, `rpc rows ${rpcN}`);
    assert(rpcHasDups !== "t", `lh_agent_repurchase must omit possible_duplicates (${rpcHasDups})`);
    console.log(`    GET /repurchase 1600 names ${due} due: rpc ${rpcMs}ms (${rpcN} rows)  main ${mainMs}ms (${mainMeta} rows)`);
    assert(rpcMs <= 1.2 * Math.max(mainMs, 1), `GET /repurchase rpc ${rpcMs}ms vs main ${mainMs}ms (need <= 1.2x)`);
    const at1600 = report[2];
    assert(at1600.neu.n >= 1600, `count ${at1600.neu.n}`);
  });
  await check("store delete keeps purchases and needs confirm", async () => {
    one(`update list_hub.trips set status='cancelled' where group_id='${IDS.group}' and status='active'`);
    const st = await api("/stores", { method: "POST", body: { name: "Confirm Mart" }, token: EXTRA });
    assert(st.status === 200 && st.json.id, `store ${JSON.stringify(st.json)}`);
    const add = await api("/items", { method: "POST", body: { name: "confirm mart milk", store: "Confirm Mart" }, token: EXTRA });
    assert(add.status === 200 && add.json.item.id, `item ${JSON.stringify(add.json)}`);
    const bought = await api(`/items/${add.json.item.id}/status`, { method: "POST", body: { status: "bought" }, token: EXTRA });
    assert(bought.status === 200, `bought ${JSON.stringify(bought.json)}`);
    const before = one(`select count(*)::text || '|' || coalesce(max(store_id::text),'') from list_hub.purchases where item_id='${add.json.item.id}'`);
    assert(before.startsWith("1|"), `purchase ${before}`);
    const preview = await api(`/stores/${st.json.id}`, { method: "DELETE", body: { confirm: false }, token: EXTRA });
    assert(preview.status === 409 && preview.json.error === "needs_confirm" && preview.json.preview, `preview ${preview.status} ${JSON.stringify(preview.json)}`);
    const pv = preview.json.preview;
    assert(typeof pv.purchases === "number" && typeof pv.items === "number" && typeof pv.prefs === "number" && typeof pv.trips === "number" && pv.aisle_order, `preview fields ${JSON.stringify(pv)}`);
    assert(pv.purchases_kept === true, `purchases_kept ${pv.purchases_kept}`);
    const gone = await api(`/stores/${st.json.id}`, { method: "DELETE", body: { confirm: true }, token: EXTRA });
    assert(gone.status === 200 && gone.json.deleted === true && gone.json.purchases_deleted === 0, `delete ${JSON.stringify(gone.json)}`);
    const after = one(`select count(*)::text || '|' || coalesce(max(store_id::text),'null') || '|' || coalesce(max(store_name),'') from list_hub.purchases where item_id='${add.json.item.id}'`);
    assert(/^1\|null\|Confirm Mart$/.test(after), `purchase after delete ${after}`);
  });

  await check("check-off records trip store else preferred store", async () => {
    one(`update list_hub.trips set status='cancelled' where group_id='${IDS.group}' and status='active'`);
    const add = await api("/items", { method: "POST", body: { name: "preferred store bread", store: "Costco" }, token: EXTRA });
    assert(add.status === 200, `add ${JSON.stringify(add.json)}`);
    const bought = await api(`/items/${add.json.item.id}/check`, { method: "POST", token: EXTRA });
    assert(bought.status === 200, `check ${JSON.stringify(bought.json)}`);
    const store = one(`select coalesce(store_name,'')||'|'||coalesce(store_id::text,'') from list_hub.purchases where item_id='${add.json.item.id}' and source='checkoff' order by purchased_at desc limit 1`);
    assert(store.startsWith("Costco|"), `preferred store on purchase ${store}`);
    const tripItem = await api("/items", { method: "POST", body: { name: "trip store apples", store: "Costco" }, token: EXTRA });
    one(`update list_hub.trips set status='cancelled' where group_id='${IDS.group}' and status='active'`);
    const trip = await api("/trips", { method: "POST", body: { store: "Publix", item_ids: [tripItem.json.item.id] }, token: EXTRA });
    assert(trip.status === 200 && trip.json.trip.id && (trip.json.items || []).length >= 1, `trip ${JSON.stringify(trip.json)}`);
    const tid = trip.json.items[0].id;
    const checked = await api(`/trips/${trip.json.trip.id}/items/${tid}/check`, { method: "POST", token: EXTRA });
    assert(checked.status === 200, `trip check ${JSON.stringify(checked.json)}`);
    const done = await api(`/trips/${trip.json.trip.id}/complete`, { method: "POST", token: EXTRA });
    assert(done.status === 200, `complete ${JSON.stringify(done.json)}`);
    const tripStore = one(`select coalesce(store_name,'') from list_hub.purchases where item_id='${tripItem.json.item.id}' and source='checkoff' order by purchased_at desc limit 1`);
    assert(tripStore === "Publix", `trip store on purchase ${tripStore}`);
  });

  await check("check-off does not attach a same-name orphan", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Rotisserie chicken" }, token: EXTRA });
    const id1 = add.json.item.id;
    const bought = await api(`/items/${id1}/status`, { method: "POST", body: { status: "bought" }, token: EXTRA });
    assert(bought.status === 200, `bought ${JSON.stringify(bought.json)}`);
    one(`delete from list_hub.items where id='${id1}'`);
    const orphan = one(`select item_id is null from list_hub.purchases where name_key='rotisserie chicken' and source='checkoff' order by purchased_at desc limit 1`);
    assert(/^(t|true)$/.test(orphan), `orphan ${orphan}`);
    const add2 = await api("/items", { method: "POST", body: { name: "Rotisserie chicken" }, token: EXTRA });
    const id2 = add2.json.item.id;
    const bought2 = await api(`/items/${id2}/status`, { method: "POST", body: { status: "bought" }, token: EXTRA });
    assert(bought2.status === 200, `recheck ${JSON.stringify(bought2.json)}`);
    const twins = one(`select count(*)||'|'||count(*) filter (where item_id is null)||'|'||count(*) filter (where item_id='${id2}') from list_hub.purchases where source='checkoff' and name_key='rotisserie chicken' and purchased_at > now() - interval '10 minutes'`);
    assert(twins === "1|1|0", `skip 5s twin, do not attach ${twins}`);
  });

  await check("check-off skips a 1s same-user twin and still records minutes later", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Twin soda", store: "Publix" }, token: EXTRA });
    const id = add.json.item.id;
    const orphan = one(`insert into list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name, created_by)
         values ('${IDS.group}', 'Twin soda', 'twin soda', now() - interval '1 second', 'checkoff', '${IDS.publix}', 'Publix', 'system')
         returning id`);
    const bought = await api(`/items/${id}/status`, { method: "POST", body: { status: "bought" }, token: EXTRA });
    assert(bought.status === 200, `check ${JSON.stringify(bought.json)}`);
    const after = one(`select count(*)::text || '|' || count(*) filter (where id='${orphan}')::text || '|' || count(*) filter (where item_id='${id}')::text
         from list_hub.purchases where name_key='twin soda' and source='checkoff'`);
    assert(after === "1|1|0", `1s twin must not add a row ${after}`);
    one(`update list_hub.purchases set purchased_at = now() - interval '10 minutes' where id='${orphan}'`);
    const unchecked = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(unchecked.status === 200, `uncheck ${JSON.stringify(unchecked.json)}`);
    const bought2 = await api(`/items/${id}/status`, { method: "POST", body: { status: "bought" }, token: EXTRA });
    assert(bought2.status === 200, `recheck ${JSON.stringify(bought2.json)}`);
    const later = one(`select count(*)::text || '|' || count(*) filter (where id='${orphan}')::text || '|' || count(*) filter (where item_id='${id}')::text
         from list_hub.purchases where name_key='twin soda' and source='checkoff'`);
    assert(later === "2|1|1", `minutes later still records ${later}`);
  });

  await check("uncheck with null last_checkoff_purchase_id falls back to main 24h delete", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Legacy uncheck milk", store: "Publix" }, token: EXTRA });
    const id = add.json.item.id;
    const bought = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(bought.status === 200, `check ${JSON.stringify(bought.json)}`);
    const pid = one(`select id from list_hub.purchases where item_id='${id}' and source='checkoff' order by purchased_at desc limit 1`);
    assert(pid, `purchase ${pid}`);
    one(`update list_hub.items set last_checkoff_purchase_id = null where id='${id}'`);
    const unchecked = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(unchecked.status === 200, `uncheck ${JSON.stringify(unchecked.json)}`);
    const left = one(`select count(*) from list_hub.purchases where id='${pid}'`);
    assert(left === "0", `main fallback should delete the 24h checkoff ${left}`);
  });

  await check("uncheck does not delete a 30s orphan after a new check-off", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Orphan oats", store: "Publix" }, token: EXTRA });
    const id = add.json.item.id;
    const orphan = one(`insert into list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name)
         values ('${IDS.group}', 'Orphan oats', 'orphan oats', now() - interval '30 seconds', 'checkoff', '${IDS.publix}', 'Publix')
         returning id`);
    assert(orphan, `orphan id ${orphan}`);
    const bought = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(bought.status === 200, `check ${JSON.stringify(bought.json)}`);
    const linked = one(`select id from list_hub.purchases where item_id='${id}' and source='checkoff' order by purchased_at desc limit 1`);
    assert(linked && linked !== orphan, `linked ${linked} orphan ${orphan}`);
    const stillOrphan = one(`select item_id is null from list_hub.purchases where id='${orphan}'`);
    assert(/^(t|true)$/.test(stillOrphan), `attached orphan ${stillOrphan}`);
    const unchecked = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(unchecked.status === 200, `uncheck ${JSON.stringify(unchecked.json)}`);
    const left = one(`select count(*)::text || '|' || count(*) filter (where id='${orphan}')::text || '|' || count(*) filter (where id='${linked}')::text
         from list_hub.purchases where name_key='orphan oats' and source='checkoff'`);
    assert(left === "1|1|0", `orphan must survive uncheck ${left}`);
  });

  await check("uncheck deletes only this item's checkoff, not a same-name orphan", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Ghost milk", store: "Publix" }, token: EXTRA });
    const id = add.json.item.id;
    const bought = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(bought.status === 200, `check ${JSON.stringify(bought.json)}`);
    const mine = one(`select id from list_hub.purchases where item_id='${id}' and source='checkoff' order by purchased_at desc limit 1`);
    assert(mine, `own purchase ${mine}`);
    const orphan = one(`insert into list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name)
         values ('${IDS.group}', 'Ghost milk', 'ghost milk', now(), 'checkoff', '${IDS.publix}', 'Publix')
         returning id`);
    const unchecked = await api(`/items/${id}/check`, { method: "POST", token: EXTRA });
    assert(unchecked.status === 200, `uncheck ${JSON.stringify(unchecked.json)}`);
    const left = one(`select count(*)::text || '|' || count(*) filter (where id='${orphan}')::text from list_hub.purchases where name_key='ghost milk' and source='checkoff'`);
    assert(left === "1|1", `orphan kept ${left} own=${mine} orphan=${orphan}`);
  });

  await check("import copies category, parses 2 ct, folds same item_id, stays idempotent", async () => {
    const item = await api("/items", { method: "POST", body: { name: "fold milk", quantity: "1", store: "Publix" }, token: EXTRA });
    assert(item.status === 200 && item.json.item.id, `item ${JSON.stringify(item.json)}`);
    const patched = await api(`/items/${item.json.item.id}`, { method: "PATCH", body: { section: "Food", subsection: "Dairy & Eggs" }, token: EXTRA });
    assert(patched.status === 200, `patch ${JSON.stringify(patched.json)}`);
    const mixedUnits = { rows: [
      { item: "GV FOLD MILK", store: "Publix", purchased_at: "2026-11-18T12:00:00Z", qty: "1.90 lb", price: 2, order_ref: "fold-order", item_id: item.json.item.id },
      { item: "PUBLIX FOLD MILK", store: "Publix", purchased_at: "2026-11-18T12:00:01Z", qty: "2 ct", price: 3, order_ref: "fold-order", item_id: item.json.item.id },
    ] };
    const first = await api("/purchases/import", { method: "POST", body: mixedUnits, token: EXTRA });
    assert(first.status === 200, `first ${JSON.stringify(first.json)}`);
    assert(first.json.imported === 2 && first.json.merged === 0, `mixed units stay separate ${JSON.stringify(first.json)}`);
    const row = one(`select count(*)::text || '|' || coalesce(max(category),'') || '|' || coalesce(max(subsection),'') from list_hub.purchases where order_ref='fold-order'`);
    assert(/^2\|Food\|Dairy & Eggs$/.test(row), `row ${row}`);
    const prefFold = one(`select count(*) from list_hub.item_prefs where group_id='${IDS.group}' and name_key='fold milk'`);
    assert(prefFold === "0", `import created prefs ${prefFold}`);
    const again = await api("/purchases/import", { method: "POST", body: mixedUnits, token: EXTRA });
    assert(again.status === 200 && again.json.imported === 0 && again.json.skipped >= 2, `rerun ${JSON.stringify(again.json)}`);
    const count = one(`select count(*) from list_hub.purchases where order_ref='fold-order'`);
    assert(count === "2", `dup rows ${count}`);
    const ct = await api("/purchases/import", { method: "POST", body: { rows: [{ item: "ct only", store: "Publix", purchased_at: "2026-11-18T13:00:00Z", qty: "2 ct", order_ref: "ct-order" }] }, token: EXTRA });
    assert(ct.status === 200 && ct.json.imported === 1, `ct ${JSON.stringify(ct.json)}`);
    const parsed = one(`select coalesce(qty_num::text,'')||'|'||coalesce(qty_unit,'') from list_hub.purchases where order_ref='ct-order'`);
    assert(/^2\|ct$/.test(parsed), `2 ct ${parsed}`);
  });

  await check("import dry-run fold matches real when units match; warns without order_ref", async () => {
    const item = await api("/items", { method: "POST", body: { name: "fold oats", store: "Publix" }, token: EXTRA });
    assert(item.status === 200 && item.json.item.id, `item ${JSON.stringify(item.json)}`);
    const body = { rows: [
      { item: "GV FOLD OATS", store: "Publix", purchased_at: "2026-11-18T14:00:00Z", qty: "1 lb", price: 2, order_ref: "fold-oats", item_id: item.json.item.id },
      { item: "PUBLIX FOLD OATS", store: "Publix", purchased_at: "2026-11-18T14:00:01Z", qty: "2 lb", price: 3, order_ref: "fold-oats", item_id: item.json.item.id },
    ] };
    const dry = await api("/purchases/import", { method: "POST", body: { ...body, dry_run: true }, token: EXTRA });
    assert(dry.status === 200 && dry.json.dry_run === true, `dry ${JSON.stringify(dry.json)}`);
    const real = await api("/purchases/import", { method: "POST", body, token: EXTRA });
    assert(real.status === 200 && real.json.dry_run === false, `real ${JSON.stringify(real.json)}`);
    assert(dry.json.imported === real.json.imported && dry.json.merged === real.json.merged && dry.json.skipped === real.json.skipped,
      `dry vs real imported=${dry.json.imported}/${real.json.imported} merged=${dry.json.merged}/${real.json.merged} skipped=${dry.json.skipped}/${real.json.skipped}`);
    assert(dry.json.imported === 1 && dry.json.merged === 1, `same-unit fold ${JSON.stringify(dry.json)}`);
    const would = (dry.json.purchases || []).map((p) => `${p.would_import}:${p.would_merge}`).join(",");
    assert(would === "true:false,false:true", `would flags ${would}`);
    const oats = one(`select count(*)::text || '|' || coalesce(max(qty_num::text),'') || '|' || coalesce(max(price::text),'') from list_hub.purchases where order_ref='fold-oats'`);
    assert(/^1\|3\|5(\.00)?$/.test(oats), `summed same unit ${oats}`);
    const noref = await api("/purchases/import", { method: "POST", body: { rows: [
      { item: "no ref chips", store: "Publix", purchased_at: "2026-11-18T15:00:00Z" },
    ] }, token: EXTRA });
    assert(noref.status === 200 && (noref.json.warnings || []).some((w) => /order_ref/i.test(w)), `warnings ${JSON.stringify(noref.json.warnings)}`);
    const again = await api("/purchases/import", { method: "POST", body: { rows: [
      { item: "no ref chips", store: "Publix", purchased_at: "2026-11-18T15:00:00Z" },
    ] }, token: EXTRA });
    assert(again.status === 200 && again.json.imported === 1, `no-ref reimport ${JSON.stringify(again.json)}`);
    const chips = one(`select count(*) from list_hub.purchases where name_key='no ref chips'`);
    assert(Number(chips) >= 2, `no-ref duplicated ${chips}`);
  });

  await check("multi-group member wrappers use current_member_row", async () => {
    one(`insert into list_hub.members (group_id, email, display_name, role, user_id)
         values ('${IDS.otherGroup}', 'chris@example.test', 'Chris', 'member', '${IDS.chris}')
         on conflict do nothing`);
    one(`insert into list_hub.user_state (user_id, active_group_id) values ('${IDS.chris}', '${IDS.otherGroup}')
         on conflict (user_id) do update set active_group_id = excluded.active_group_id`);
    const out = one(`
      begin;
      select set_config('request.jwt.claims', '{"role":"authenticated","sub":"${IDS.chris}","email":"chris@example.test"}', true);
      set local role authenticated;
      select public.lh_repurchase_nudge('multi group milk', 'never');
      commit;
    `);
    assert(/never_ask|ok/i.test(out), `nudge ${out}`);
    const gid = one(`select group_id from list_hub.repurchase_overrides where name_key='multi group milk'`);
    assert(gid === IDS.otherGroup, `override group ${gid}`);
    const home = one(`select count(*) from list_hub.repurchase_overrides where group_id='${IDS.group}' and name_key='multi group milk'`);
    assert(home === "0", `leaked to home ${home}`);
    const sig = one(`
      begin;
      select set_config('request.jwt.claims', '{"role":"authenticated","sub":"${IDS.chris}","email":"chris@example.test"}', true);
      set local role authenticated;
      select public.lh_repurchase_signal('signal milk', 'add');
      commit;
    `);
    assert(/ok/i.test(sig), `signal ${sig}`);
    const sigGid = one(`select group_id from list_hub.repurchase_overrides where name_key='signal milk'`);
    assert(sigGid === IDS.otherGroup, `signal group ${sigGid}`);
  });

  await check("p20-1: list-scoped token can GET a trip it created with no items", async () => {
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    const trip = await api("/trips", { method: "POST", body: { store: "Costco" }, token: tok });
    assert(trip.status === 200 && trip.json.trip.id, `create ${JSON.stringify(trip.json)}`);
    const got = await api(`/trips/${trip.json.trip.id}`, { token: tok });
    assert(got.status === 200 && got.json.trip.id === trip.json.trip.id, `get ${got.status} ${JSON.stringify(got.json)}`);
  });

  await check("lockdown: new lh_agent_* are service_role only", async () => {
    const rows = one(`select p.proname
         || '|' || CASE WHEN has_function_privilege('anon', p.oid, 'execute') THEN 't' ELSE 'f' END
         || '|' || CASE WHEN has_function_privilege('authenticated', p.oid, 'execute') THEN 't' ELSE 'f' END
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('lh_agent_import_purchases','lh_agent_delete_store','lh_agent_delete_trip','lh_agent_reset_aisle_order','lh_agent_rename_store','lh_agent_repurchase_nudge','lh_agent_set_item_alias','lh_agent_delete_item_alias','lh_agent_item_aliases','lh_agent_possible_duplicates')
        order by p.proname`).split("\n").filter(Boolean);
    assert(rows.length >= 8, `fns ${rows.join(";")}`);
    for (const row of rows) {
      const [name, anonOk, authOk] = row.split("|");
      assert(anonOk === "f" && authOk === "f", `${name} ${anonOk}/${authOk}`);
    }
    const apply = one(`select CASE WHEN has_function_privilege('anon', p.oid, 'execute') THEN 't' ELSE 'f' END
         || '|' || CASE WHEN has_function_privilege('authenticated', p.oid, 'execute') THEN 't' ELSE 'f' END
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'list_hub' and p.proname = 'repurchase_nudge_apply'`);
    assert(apply === "f|f", `nudge_apply grants ${apply}`);
    const aliasSet = one(`select CASE WHEN has_function_privilege('anon', p.oid, 'execute') THEN 't' ELSE 'f' END
         || '|' || CASE WHEN has_function_privilege('authenticated', p.oid, 'execute') THEN 't' ELSE 'f' END
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'list_hub' and p.proname = 'item_alias_set'`);
    assert(aliasSet === "f|f", `item_alias_set grants ${aliasSet}`);
    const memberDups = one(`select CASE WHEN has_function_privilege('anon', p.oid, 'execute') THEN 't' ELSE 'f' END
         || '|' || CASE WHEN has_function_privilege('authenticated', p.oid, 'execute') THEN 't' ELSE 'f' END
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'lh_possible_duplicates'`);
    assert(memberDups === "f|t", `lh_possible_duplicates grants ${memberDups}`);
    const otherN = one(`
      do $body$
      begin
        set local role authenticated;
        perform list_hub.item_alias_set('${IDS.otherGroup}', 'from name', 'to name', 'x');
        raise exception 'item_alias_set_should_deny';
      exception
        when insufficient_privilege then null;
      end
      $body$;
      select count(*) from list_hub.item_aliases where group_id='${IDS.otherGroup}'`);
    assert(otherN === "0", `other group aliases ${otherN}`);
  });


  await check("C11: 429 includes Retry-After", async () => {
    let limited = null;
    for (let i = 0; i < 150; i++) {
      const r = await api("/me");
      if (r.status === 429) {
        limited = r;
        break;
      }
    }
    assert(limited && limited.status === 429, "never 429");
    const header = limited.headers.get("retry-after");
    assert(header && Number(header) >= 1, `Retry-After ${header}`);
    assert(limited.json.error === "rate_limited" && limited.json.limit === 120, `body ${JSON.stringify(limited.json)}`);
  });
} finally {
  await s.stop();
}

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
