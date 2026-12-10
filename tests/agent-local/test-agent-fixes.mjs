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

const s = await startStack({ port: 54720 });
const api = async (path, { method = "GET", body, token = TOKEN } = {}) => {
  const r = await fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null), headers: r.headers, text: null };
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
    const tripName = one(`select store_name from list_hub.trips where id='${trip.json.trip.id}'`);
    assert(tripName === "Temp Mart East", `denormalized trip store_name ${tripName}`);
    await api(`/trips/${trip.json.trip.id}`, { method: "DELETE" });
    const tok = "lh_listscopedtoken_fixes_0123456789abcd";
    one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability, list_id)
         values ('f0000000-0000-4000-8000-000000000091', '${IDS.group}', 'list-only', 'list-only', list_hub.agent_token_hash('${tok}'), 'write', '${IDS.needs}')`);
    const denied = await api(`/stores/${created.json.id}`, { method: "DELETE", token: tok });
    assert(denied.status === 403, `list delete store ${denied.status} ${JSON.stringify(denied.json)}`);
    const gone = await api(`/stores/${created.json.id}`, { method: "DELETE" });
    assert(gone.status === 200 && gone.json.deleted === true, `delete ${JSON.stringify(gone.json)}`);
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

  await check("D: OpenAPI 1.8.0 has response and request schemas", async () => {
    const spec = await fetch(`${s.apiBase}/openapi.json`).then((r) => r.json());
    assert(spec.info.version === "1.8.0", `version ${spec.info.version}`);
    for (const key of ["HistoryResult", "RecentsResult", "RepurchaseResult", "RepurchaseItem", "TripsResult", "AislesResult", "PrefsResult", "ImportResult", "ImportBody", "AddBody", "AislesBody", "TripBody", "AliasBody", "AliasesResult"]) {
      assert(spec.components.schemas[key], `missing schema ${key}`);
    }
    assert(spec.components.schemas.RepurchaseItem.properties.possible_duplicates, "possible_duplicates");
    assert(!spec.components.schemas.RepurchaseItem.properties.similar_newer, "similar_newer should be gone");
    assert(spec.paths["/purchases/import"]?.post?.requestBody, "import requestBody");
    assert(spec.paths["/purchases/import"].post.requestBody.content["application/json"].schema.$ref.includes("ImportBody"), "import body ref");
    assert(spec.paths["/aliases"]?.get && spec.paths["/aliases"]?.post, "aliases paths");
    assert(spec.paths["/aliases/{from}"]?.delete, "delete alias path");
    assert(spec.paths["/repurchase/{item}/snooze"]?.post, "snooze path");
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
    assert(dry.status === 200 && dry.json.dry_run === true && dry.json.imported === 0, `dry ${JSON.stringify(dry.json)}`);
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
    const soup = await api("/purchases/import", { method: "POST", body: { dry_run: true, rows: [
      { item: "Progresso Chicken Noodle Soup", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "soup-dry" },
      { item: "Whole Milk Yogurt", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "yogurt-dry" },
      { item: "Peanut Butter Cups", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "cups-dry" },
      { item: "Coffee Filters", store: "Publix", purchased_at: "2026-11-03T12:00:00Z", order_ref: "filters-dry" },
    ] } });
    assert(soup.status === 200, `soup ${JSON.stringify(soup.json)}`);
    const soupRow = (soup.json.unmatched || []).find((m) => /progresso/i.test(m.item));
    assert(soupRow, `soup unmatched ${JSON.stringify(soup.json)}`);
    assert(!(soup.json.matched || []).some((m) => /progresso|yogurt|butter cups|coffee filters/i.test(m.item)), `false match ${JSON.stringify(soup.json.matched)}`);
    assert((soupRow.suggestions || []).some((s) => /chicken/i.test(s.name || "")), `soup suggestions ${JSON.stringify(soupRow.suggestions)}`);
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
    const imp = await api("/purchases/import", { method: "POST", body: { rows: [
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "h-stale-1" },
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-06T12:00:00Z", order_ref: "h-stale-2" },
      { item: "H stale crackers", store: "Publix", purchased_at: "2026-10-11T12:00:00Z", order_ref: "h-stale-3" },
    ] } });
    assert(imp.status === 200 && imp.json.imported === 3, `import ${JSON.stringify(imp.json)}`);
    const rp = await api("/repurchase");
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

  await check("H: possible_duplicates is informational shared-word, not auto-suppressed", async () => {
    const imp = await api("/purchases/import", { method: "POST", token: EXTRA, body: { rows: [
      { item: "greek yogurt", store: "Publix", purchased_at: "2026-09-01T12:00:00Z", order_ref: "yog-1" },
      { item: "greek yogurt", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "yog-2" },
      { item: "greek yogurt", store: "Publix", purchased_at: "2026-11-01T12:00:00Z", order_ref: "yog-3" },
      { item: "vanilla yogurt", store: "Publix", purchased_at: "2026-09-08T12:00:00Z", order_ref: "vyog-1" },
      { item: "vanilla yogurt", store: "Publix", purchased_at: "2026-10-08T12:00:00Z", order_ref: "vyog-2" },
      { item: "vanilla yogurt", store: "Publix", purchased_at: "2026-11-08T12:00:00Z", order_ref: "vyog-3" },
    ] } });
    assert(imp.status === 200 && imp.json.imported === 6, `yogurt ${JSON.stringify(imp.json)}`);
    const rp = await api("/repurchase", { token: EXTRA });
    const greek = (rp.json.items || []).find((i) => /greek yogurt/i.test(i.name || ""));
    const vanilla = (rp.json.items || []).find((i) => /vanilla yogurt/i.test(i.name || ""));
    assert(greek && vanilla, `rows ${JSON.stringify((rp.json.items || []).map((i) => i.name))}`);
    assert((greek.possible_duplicates || []).some((n) => /vanilla yogurt/i.test(n)), `dups ${JSON.stringify(greek.possible_duplicates)}`);
    assert(greek.purchase_count === 3 && vanilla.purchase_count === 3, `not merged ${greek.purchase_count} ${vanilla.purchase_count}`);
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
    const pref = one(`select preferred_store_id from list_hub.item_prefs where group_id='${IDS.group}' and name_key='lemon juice'`);
    assert(pref === IDS.costco, `preferred overwritten ${pref}`);
    const zebraPref = one(`select count(*) from list_hub.item_prefs where group_id='${IDS.group}' and name_key='unmatched zebra snacks'`);
    assert(zebraPref === "0", `prefs for unmatched ${zebraPref}`);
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

  await check("H: repurchase_stats stays under 300ms for 800 names", async () => {
    one(`insert into list_hub.purchases (group_id, name, name_key, purchased_at, source, store_id, store_name)
         select '${IDS.group}', 'perf item ' || g, 'perf item ' || g, '2026-10-01T12:00:00Z', 'import', '${IDS.publix}', 'Publix'
           from generate_series(1, 800) g`);
    const t0 = Date.now();
    const n = one(`select count(*) from list_hub.repurchase_stats('${IDS.group}')`);
    const ms = Date.now() - t0;
    assert(Number(n) >= 800, `count ${n}`);
    assert(ms < 300, `repurchase_stats ${ms}ms for ${n} names`);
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
        where n.nspname = 'public' and p.proname in ('lh_agent_import_purchases','lh_agent_delete_store','lh_agent_delete_trip','lh_agent_reset_aisle_order','lh_agent_rename_store','lh_agent_repurchase_nudge','lh_agent_set_item_alias','lh_agent_delete_item_alias','lh_agent_item_aliases')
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
    for (let i = 0; i < 80; i++) {
      const r = await api("/me");
      if (r.status === 429) {
        limited = r;
        break;
      }
    }
    assert(limited && limited.status === 429, "never 429");
    const header = limited.headers.get("retry-after");
    assert(header && Number(header) >= 1, `Retry-After ${header}`);
    assert(limited.json.error === "rate_limited" && limited.json.limit === 60, `body ${JSON.stringify(limited.json)}`);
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
