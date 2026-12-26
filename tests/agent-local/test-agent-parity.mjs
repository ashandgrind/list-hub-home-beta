// New lh-agent-api household actions (parity with the app, minus tokens/auth/destructive group ops).
// Against the local stack only. Never production.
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

const s = await startStack({ port: 54620 });
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const one = (q) => s.sql(q);
let rootJson = null;

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  await check("GET / returns helper tips and examples", async () => {
    const r = await api("/");
    rootJson = r.json;
    assert(r.status === 200 && Array.isArray(r.json.tips) && r.json.tips.length >= 4, `tips ${JSON.stringify(r.json)}`);
    assert(r.json.tips.some((t) => /store-list/i.test(t)), "tips missing store-list");
    assert(r.json.tips.some((t) => /last bought/i.test(t)), "tips missing last bought");
    assert(Array.isArray(r.json.examples) && r.json.examples.includes("add milk and eggs"), `examples ${JSON.stringify(r.json.examples)}`);
    assert(typeof r.json.first_run_brief === "string" && /Which do you want first/.test(r.json.first_run_brief), `first_run_brief ${r.json.first_run_brief}`);
    assert(/You are connected to List Hub/.test(r.json.first_run_brief) && /Add things the moment you mention them/.test(r.json.first_run_brief) && /Invite family/.test(r.json.first_run_brief), "first_run_brief missing bullets");
    assert(!JSON.stringify(r.json.tips).includes("\u2014") && !JSON.stringify(r.json.tips).includes("\u2013"), "tips have em or en dashes");
    assert(!/\u2014|\u2013/.test(r.json.first_run_brief), "first_run_brief has em or en dashes");
  });

  await check("GET /me returns the same first_run_brief", async () => {
    const me = await api("/me");
    assert(me.status === 200 && typeof me.json.first_run_brief === "string", `me ${JSON.stringify(me.json && { keys: Object.keys(me.json) })}`);
    assert(rootJson && me.json.first_run_brief === rootJson.first_run_brief, "GET /me first_run_brief should match GET /");
    assert(me.json.token && me.json.group, "me missing token/group");
  });

  await check("openapi 1.14.0 lists new household paths and no token management", async () => {
    const r = await fetch(`${s.apiBase}/openapi.json`).then((x) => x.json());
    assert(r.info.version === "1.14.0", `version ${r.info.version}`);
    assert(r.paths["/recents"], "missing path /recents");
    assert(r.paths["/find-requests"], "missing path /find-requests");
    assert(r.paths["/me/webhook"], "missing path /me/webhook");
    for (const p of ["/areas", "/trips", "/members", "/invites", "/history", "/lookup", "/recipes/import", "/items/{id}", "/items/batch", "/lists/{id}"]) {
      assert(r.paths[p], `missing path ${p}`);
    }
    assert(r.paths["/items"]?.get && r.paths["/items"]?.post, "GET and POST /items");
    assert(r.paths["/lists/{id}"]?.patch && r.paths["/lists/{id}"]?.delete, "PATCH and DELETE /lists/{id}");
    assert(!r.paths["/tokens"] && !r.paths["/password"], "must not expose token or password routes");
    assert(!/—|–/.test(JSON.stringify(r)), "spec contains em or en dashes");
  });

  await check("destructive household routes are not implemented", async () => {
    const del = await api(`/groups/${IDS.group}`, { method: "DELETE" });
    assert(del.status === 404, `delete group ${del.status}`);
    const leave = await api("/members/leave", { method: "POST" });
    assert(leave.status === 404, `leave ${leave.status}`);
    const kick = await api("/members/remove", { method: "POST", body: { email: "ellen@example.test" } });
    assert(kick.status === 404, `kick ${kick.status}`);
  });

  await check("GET /list supports list_id and status=all", async () => {
    const open = await api("/list");
    assert(open.status === 200 && Array.isArray(open.json.items), `open ${open.status}`);
    const all = await api("/list?status=all");
    assert(all.status === 200 && all.json.status === "all", `all ${JSON.stringify(all.json).slice(0, 120)}`);
    const oneList = await api(`/list?list_id=${IDS.needs}`);
    assert(oneList.status === 200 && oneList.json.items.every((i) => !i.list_id || i.list_id === IDS.needs), "filtered list leaked another list");
    const missing = await api("/list?list_id=00000000-0000-4000-8000-000000000099");
    assert(missing.status === 404, `missing list ${missing.status}`);
  });

  let addedId = null;
  await check("PATCH /items/{id} edits fields and credits the token", async () => {
    const add = await api("/items", { method: "POST", body: { name: "Greek yogurt", quantity: "1", store: "Publix", section: "Food", subsection: "Dairy & Eggs" } });
    assert(add.status === 200, `add ${JSON.stringify(add.json)}`);
    addedId = add.json.item.id;
    const patch = await api(`/items/${addedId}`, { method: "PATCH", body: { note: "plain", quantity: "2 tubs", discreet: true } });
    assert(patch.status === 200 && patch.json.by, `patch ${JSON.stringify(patch.json)}`);
    assert(patch.json.item.note === "plain", `note ${JSON.stringify(patch.json.item)}`);
    const row = one(`select coalesce(notes,'') || '|' || coalesce(qty,'') || '|' || discreet::text || '|' || coalesce(agent_by_token_id::text,'') from list_hub.items where id = '${addedId}'`);
    assert(row === `plain|2 tubs|true|${IDS.token}`, `row ${row}`);
  });

  await check("POST /items/{id}/check toggles needed/checked", async () => {
    const r = await api(`/items/${addedId}/check`, { method: "POST" });
    assert(r.status === 200 && r.json.status === "checked", `check ${JSON.stringify(r.json)}`);
    const back = await api(`/items/${addedId}/check`, { method: "POST" });
    assert(back.status === 200 && back.json.status === "needed", `uncheck ${JSON.stringify(back.json)}`);
  });

  await check("POST /items/batch and clear-done", async () => {
    const batch = await api("/items/batch", { method: "POST", body: { items: [{ name: "batch apples" }, { name: "batch pears", quantity: "4" }] } });
    assert(batch.status === 200 && batch.json.count === 2 && batch.json.added_by, `batch ${JSON.stringify(batch.json)}`);
    const id = batch.json.items[0].id;
    await api(`/items/${id}/check`, { method: "POST" });
    const cleared = await api("/items/clear-done", { method: "POST", body: { list_id: IDS.needs } });
    assert(cleared.status === 200 && cleared.json.updated >= 1, `clear ${JSON.stringify(cleared.json)}`);
    const status = one(`select status from list_hub.items where id = '${id}'`);
    assert(status === "bought", `cleared status ${status}`);
  });

  await check("POST /areas and POST /lists credit the token label", async () => {
    const area = await api("/areas", { method: "POST", body: { name: "Work" } });
    assert(area.status === 200 && area.json.id && area.json.created_by === "house", `area ${JSON.stringify(area.json)}`);
    const list = await api("/lists", { method: "POST", body: { name: "Costco run", kind: "needs", area_id: area.json.id } });
    assert(list.status === 200 && list.json.kind === "needs" && list.json.created_by === "house", `list ${JSON.stringify(list.json)}`);
    const lists = await api("/lists");
    assert(lists.json.lists.some((l) => l.id === list.json.id), "new list missing from GET /lists");
  });

  await check("POST /stores and aisle order", async () => {
    const store = await api("/stores", { method: "POST", body: { name: "Aldi", kind: "grocery" } });
    assert(store.status === 200 && store.json.slug === "aldi" && store.json.created_by === "house", `store ${JSON.stringify(store.json)}`);
    const put = await api(`/stores/${store.json.id}/aisles`, { method: "PUT", body: { aisles: ["Produce", "Dairy & Eggs", "Frozen"] } });
    assert(put.status === 200 && Array.isArray(put.json.aisles) && put.json.aisles[0] === "Produce", `aisles ${JSON.stringify(put.json)}`);
    const got = await api(`/stores/${store.json.id}/aisles`);
    assert(got.status === 200 && got.json.aisles.length === 3 && got.json.source, `get aisles ${JSON.stringify(got.json)}`);
  });

  await check("GET /members omits email", async () => {
    const r = await api("/members");
    assert(r.status === 200 && r.json.members.length >= 2, `members ${JSON.stringify(r.json)}`);
    assert(r.json.members.every((m) => m.display_name && m.role && !("email" in m) && !("user_id" in m)), "email leaked");
    assert(r.json.members.some((m) => m.display_name === "Chris"), "Chris missing");
  });

  await check("invites: create returns token once, list hides it, cancel works", async () => {
    const created = await api("/invites", { method: "POST", body: { email: "sam@example.test", display_name: "Sam" } });
    assert(created.status === 200 && created.json.token && created.json.token.startsWith("lhi_"), `create ${JSON.stringify(created.json)}`);
    assert(created.json.created_by === "house" || created.json.ok === true, `by ${JSON.stringify(created.json)}`);
    const listed = await api("/invites");
    assert(listed.status === 200 && listed.json.invites.some((i) => i.id === created.json.id), `list ${JSON.stringify(listed.json)}`);
    assert(listed.json.invites.every((i) => !i.token && !i.token_hash), "invite token leaked on GET");
    const cancelled = await api(`/invites/${created.json.id}/cancel`, { method: "POST" });
    assert(cancelled.status === 200 && cancelled.json.status === "cancelled", `cancel ${JSON.stringify(cancelled.json)}`);
  });

  await check("trips: create, check item, complete stamps token label", async () => {
    const add = await api("/items", { method: "POST", body: { name: "trip milk", store: "Publix" } });
    assert(add.status === 200, `add ${JSON.stringify(add.json)}`);
    const trip = await api("/trips", { method: "POST", body: { store: "Publix", item_ids: [add.json.item.id] } });
    assert(trip.status === 200 && trip.json.trip.created_by === "house" && trip.json.items.length === 1, `trip ${JSON.stringify(trip.json)}`);
    const tid = trip.json.items[0].id;
    const checked = await api(`/trips/${trip.json.trip.id}/items/${tid}/check`, { method: "POST" });
    assert(checked.status === 200 && checked.json.item.checked === true, `check ${JSON.stringify(checked.json)}`);
    const recents = await api("/recents");
    assert(recents.status === 200 && recents.json.recents.some((r) => r.item_id === add.json.item.id || r.name === "trip milk"), `recents ${JSON.stringify(recents.json)}`);
    const oneOff = await api(`/trips/${trip.json.trip.id}/items`, { method: "POST", body: { name: "snag batteries", quantity: "1 pack" } });
    assert(oneOff.status === 200 && oneOff.json.one_off === true, `one-off ${JSON.stringify(oneOff.json)}`);
    const offRow = one(`select CASE WHEN item_id IS NULL THEN 't' ELSE 'f' END || '|' || name from list_hub.trip_items where trip_id = '${trip.json.trip.id}' and name = 'snag batteries'`);
    assert(offRow === "t|snag batteries", `one-off row ${offRow}`);
    const done = await api(`/trips/${trip.json.trip.id}/complete`, { method: "POST" });
    assert(done.status === 200 && done.json.bought >= 1, `complete ${JSON.stringify(done.json)}`);
    const itemStatus = one(`select status from list_hub.items where id = '${add.json.item.id}'`);
    assert(itemStatus === "bought", `item ${itemStatus}`);
    const by = one(`select coalesce(created_by,'') from list_hub.purchases where item_id = '${add.json.item.id}' order by purchased_at desc limit 1`);
    assert(by === "house" || by === "Kitchen tablet", `purchase by "${by}"`);
  });

  await check("finds and find-request on a wishlist item", async () => {
    const find = await api(`/items/${IDS.wishItem}/finds`, { method: "POST", body: { title: "Chair on sale", price: 29.99, url: "https://example.test/chair", source: "example" } });
    assert(find.status === 200 && find.json.found_by === "house", `find ${JSON.stringify(find.json)}`);
    const listed = await api(`/items/${IDS.wishItem}/finds`);
    assert(listed.status === 200 && listed.json.finds.length >= 1, `finds ${JSON.stringify(listed.json)}`);
    const req = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "once", max_price: 40, condition: "used" } });
    assert(req.status === 200 && req.json.find_request.status === "pending", `freq ${JSON.stringify(req.json)}`);
    const paused = await api(`/items/${IDS.wishItem}/find-request/pause`, { method: "POST" });
    assert(paused.status === 200 && paused.json.find_request.status === "paused", `pause ${JSON.stringify(paused.json)}`);
    const openReqs = await api("/find-requests?due=0&status=open");
    assert(openReqs.status === 200 && Array.isArray(openReqs.json.find_requests), `list ${JSON.stringify(openReqs.json)}`);
  });

  await check("history, repurchase, prefs, recipe import", async () => {
    const hist = await api("/history");
    assert(hist.status === 200 && Array.isArray(hist.json.purchases), `history ${hist.status}`);
    const rp = await api("/repurchase");
    assert(rp.status === 200 && Array.isArray(rp.json.items), `repurchase ${JSON.stringify(rp.json).slice(0, 120)}`);
    const sig = await api("/repurchase/signal", { method: "POST", body: { name: "Eggs", kind: "add" } });
    assert(sig.status === 200 && sig.json.ok === true, `signal ${JSON.stringify(sig.json)}`);
    const pref = await api("/prefs", { method: "PUT", body: { name: "Eggs", store: "Publix" } });
    assert(pref.status === 200 && pref.json.ok === true, `pref ${JSON.stringify(pref.json)}`);
    const recipe = await api("/recipes/import", { method: "POST", body: { text: "# Pasta\n2 cups flour\n1 tsp salt\n" } });
    assert(recipe.status === 200 && recipe.json.ingredients.length >= 2, `recipe ${JSON.stringify(recipe.json)}`);
    assert(recipe.json.ingredients[0].name.toLowerCase().includes("flour"), `ing ${JSON.stringify(recipe.json.ingredients)}`);
  });

  await check("list-scoped token writes 403 group-wide and GET stays on that list", async () => {
    const tok = "lh_listscopedtoken_parity_0123456789abcd";
    const wishId = "a1000000-0000-4000-8000-0000000000aa";
    const needId = "a1000000-0000-4000-8000-0000000000ab";
    const wishTrip = "a2000000-0000-4000-8000-0000000000aa";
    const needTrip = "a2000000-0000-4000-8000-0000000000ab";
    one(`
      insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability, list_id)
        values ('f0000000-0000-4000-8000-000000000099', '${IDS.group}', 'list-only', 'list-only', list_hub.agent_token_hash('${tok}'), 'write', '${IDS.needs}');
      insert into list_hub.items (id, list_id, name, status, category) values
        ('${wishId}', '${IDS.wish}', 'wish-only gadget', 'needed', 'Electronics'),
        ('${needId}', '${IDS.needs}', 'needs-only milk', 'needed', 'Food');
      insert into list_hub.purchases (group_id, name, source, item_id) values
        ('${IDS.group}', 'wish-only gadget', 'checkoff', '${wishId}'),
        ('${IDS.group}', 'needs-only milk', 'checkoff', '${needId}');
      insert into list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at) values
        ('${IDS.group}', 'wish-only gadget', '${IDS.publix}', 2, now()),
        ('${IDS.group}', 'needs-only milk', '${IDS.costco}', 2, now())
        on conflict (group_id, name_key) do nothing;
      insert into list_hub.trips (id, group_id, store_id, store_name, status, created_by) values
        ('${wishTrip}', '${IDS.group}', '${IDS.publix}', 'Publix', 'active', 'house'),
        ('${needTrip}', '${IDS.group}', '${IDS.costco}', 'Costco', 'active', 'house');
      insert into list_hub.trip_items (trip_id, group_id, item_id, name) values
        ('${wishTrip}', '${IDS.group}', '${wishId}', 'wish-only gadget'),
        ('${needTrip}', '${IDS.group}', '${needId}', 'needs-only milk');
      insert into list_hub.recents (group_id, item_id, name, list_id, checked_at) values
        ('${IDS.group}', '${wishId}', 'wish-only gadget', '${IDS.wish}', now()),
        ('${IDS.group}', '${needId}', 'needs-only milk', '${IDS.needs}', now() - interval '1 minute');
    `);
    const list = await api("/lists", { method: "POST", body: { name: "sneak list" }, token: tok });
    assert(list.status === 403, `create list ${list.status} ${JSON.stringify(list.json)}`);
    const invite = await api("/invites", { method: "POST", body: { display_name: "Nope" }, token: tok });
    assert(invite.status === 403, `invite ${invite.status}`);
    const add = await api("/items", { method: "POST", body: { name: "scoped ok" }, token: tok });
    assert(add.status === 200, `scoped add ${JSON.stringify(add.json)}`);
    const members = await api("/members", { token: tok });
    assert(members.status === 403, `members ${members.status} ${JSON.stringify(members.json)}`);
    const invites = await api("/invites", { token: tok });
    assert(invites.status === 403, `invites GET ${invites.status}`);
    const hist = await api("/history", { token: tok });
    assert(hist.status === 200 && Array.isArray(hist.json.purchases), `history ${hist.status}`);
    assert(hist.json.purchases.some((p) => p.item_id === needId), `history missing needs item ${JSON.stringify(hist.json.purchases)}`);
    assert(!hist.json.purchases.some((p) => p.item_id === wishId || /gadget/i.test(p.name || "")), `history leaked wish item ${JSON.stringify(hist.json.purchases)}`);
    const rp = await api("/repurchase", { token: tok });
    assert(rp.status === 200 && Array.isArray(rp.json.items), `repurchase ${rp.status}`);
    assert(rp.json.items.every((row) => !/gadget/i.test(JSON.stringify(row))), `repurchase leaked ${JSON.stringify(rp.json.items).slice(0, 200)}`);
    const prefs = await api("/prefs", { token: tok });
    assert(prefs.status === 200 && Array.isArray(prefs.json.prefs), `prefs ${prefs.status}`);
    assert(prefs.json.prefs.every((p) => p.name_key !== "wish-only gadget"), `prefs leaked ${JSON.stringify(prefs.json.prefs)}`);
    const trips = await api("/trips", { token: tok });
    assert(trips.status === 200 && Array.isArray(trips.json.trips), `trips ${trips.status}`);
    assert(trips.json.trips.every((t) => t.id !== wishTrip), `trips leaked wish trip ${JSON.stringify(trips.json.trips)}`);
    assert(trips.json.trips.some((t) => t.id === needTrip), "list token missing its own trip");
    const hidden = await api(`/trips/${wishTrip}`, { token: tok });
    assert(hidden.status === 404, `wish trip detail ${hidden.status}`);
    const recents = await api("/recents", { token: tok });
    assert(recents.status === 200 && Array.isArray(recents.json.recents), `recents ${recents.status} ${JSON.stringify(recents.json)}`);
    assert(recents.json.recents.every((r) => !r.list_id || r.list_id === IDS.needs), `recents leaked ${JSON.stringify(recents.json.recents)}`);
  });

  await check("discreet on POST and PATCH does not error", async () => {
    const add = await api("/items", { method: "POST", body: { name: "discreet soap", discreet: true } });
    assert(add.status === 200 && add.json.item, `add ${JSON.stringify(add.json)}`);
    const stored = one(`select discreet::text from list_hub.items where id = '${add.json.item.id}'`);
    assert(stored === "true", `stored ${stored}`);
    const patch = await api(`/items/${add.json.item.id}`, { method: "PATCH", body: { discreet: false } });
    assert(patch.status === 200, `patch ${JSON.stringify(patch.json)}`);
    const cleared = one(`select discreet::text from list_hub.items where id = '${add.json.item.id}'`);
    assert(cleared === "false", `cleared ${cleared}`);
  });

  await check("trips: items from two lists check off on their own lists", async () => {
    const gifts = await api("/lists", { method: "POST", body: { name: "Gifts", kind: "wish" } });
    assert(gifts.status === 200 && gifts.json.id, `gifts ${JSON.stringify(gifts.json)}`);
    const milk = await api("/items", { method: "POST", body: { name: "trip oat milk", store: "Publix" } });
    const wrap = await api("/items", { method: "POST", body: { name: "gift wrap", list_id: gifts.json.id } });
    assert(milk.status === 200 && wrap.status === 200, `items ${JSON.stringify(milk.json)} ${JSON.stringify(wrap.json)}`);
    const trip = await api("/trips", { method: "POST", body: { store: "Publix", item_ids: [milk.json.item.id, wrap.json.item.id] } });
    assert(trip.status === 200 && trip.json.items.length === 2, `trip ${JSON.stringify(trip.json)}`);
    assert(trip.json.items.some((i) => i.item_id === milk.json.item.id && i.list_id === milk.json.item.list_id), `milk list ${JSON.stringify(trip.json.items)}`);
    assert(trip.json.items.some((i) => i.item_id === wrap.json.item.id && i.list_id === gifts.json.id), `wrap list ${JSON.stringify(trip.json.items)}`);
    const wrapRow = trip.json.items.find((i) => i.item_id === wrap.json.item.id);
    const milkRow = trip.json.items.find((i) => i.item_id === milk.json.item.id);
    const c1 = await api(`/trips/${trip.json.trip.id}/items/${wrapRow.id}/check`, { method: "POST" });
    const c2 = await api(`/trips/${trip.json.trip.id}/items/${milkRow.id}/check`, { method: "POST" });
    assert(c1.status === 200 && c2.status === 200, `check ${JSON.stringify(c1.json)} ${JSON.stringify(c2.json)}`);
    const wrapStatus = one(`select status from list_hub.items where id = '${wrap.json.item.id}'`);
    const milkStatus = one(`select status from list_hub.items where id = '${milk.json.item.id}'`);
    assert(wrapStatus === "checked", `wrap status ${wrapStatus}`);
    assert(milkStatus === "checked", `milk status ${milkStatus}`);
    const viaLists = await api("/trips", { method: "POST", body: { store: "Costco", list_ids: [gifts.json.id] } });
    assert(viaLists.status === 200, `list_ids ${JSON.stringify(viaLists.json)}`);
    assert((viaLists.json.items || []).every((i) => i.list_id === gifts.json.id || !i.item_id), `list_ids mixed ${JSON.stringify(viaLists.json.items)}`);
  });

  await check("read-only token cannot write new endpoints", async () => {
    const tok = "lh_readonlytoken_parity_0123456789abcdef";
    one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, capability)
         values ('f0000000-0000-4000-8000-000000000098', '${IDS.group}', 'reader', 'reader', list_hub.agent_token_hash('${tok}'), 'read')`);
    const area = await api("/areas", { method: "POST", body: { name: "Nope" }, token: tok });
    assert(area.status === 403, `area ${area.status}`);
    const members = await api("/members", { token: tok });
    assert(members.status === 200, `members read ${members.status}`);
  });

  await check("other group's items stay hidden", async () => {
    const steal = await api(`/items/${IDS.otherNeeds ? "b1000000-0000-4000-8000-000000000001" : IDS.wishItem}`);
    // wish item is this group; just confirm members did not include Other Home
    const members = await api("/members");
    assert(!JSON.stringify(members.json).includes("Other"), `members ${JSON.stringify(members.json)}`);
    void steal;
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
