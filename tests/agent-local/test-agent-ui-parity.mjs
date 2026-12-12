// Agent API UI parity: move items, rename/delete custom lists, GET /items All view.
// Local stack only. Never production.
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

const s = await startStack({ port: 54630 });
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => {
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  });
const one = (q) => s.sql(q);

const READ = "lh_uiparity_read_token_0123456789abcdef";
const LIST = "lh_uiparity_list_token_0123456789abcdef";
const LIST_CUSTOM = "lh_uiparity_list_custom_0123456789abcde";
const READ_ID = "f0000000-0000-4000-8000-0000000000aa";
const LIST_ID = "f0000000-0000-4000-8000-0000000000ab";
const LIST_CUSTOM_ID = "f0000000-0000-4000-8000-0000000000ac";

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by, capability)
       values ('${READ_ID}', '${IDS.group}', 'reader', 'reader', list_hub.agent_token_hash('${READ}'), 'Chris', 'read')`);
  one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by, capability, list_id)
       values ('${LIST_ID}', '${IDS.group}', 'list-only', 'list-only', list_hub.agent_token_hash('${LIST}'), 'Chris', 'write', '${IDS.needs}')`);

  await check("discovery and OpenAPI 1.14.0 document GET /items and PATCH/DELETE /lists/{id}", async () => {
    const root = await api("/");
    assert(root.status === 200, `GET / ${root.status}`);
    const eps = root.json.endpoints || [];
    assert(eps.includes("GET /items"), "GET / missing GET /items");
    assert(eps.includes("PATCH /lists/{id}"), "GET / missing PATCH /lists/{id}");
    assert(eps.includes("DELETE /lists/{id}"), "GET / missing DELETE /lists/{id}");
    assert(new Set(eps).size === eps.length, "duplicate discovery endpoints");
    const spec = await fetch(`${s.apiBase}/openapi.json`).then((r) => r.json());
    assert(spec.info.version === "1.14.0", `version ${spec.info.version}`);
    assert(spec.paths["/items"]?.get && spec.paths["/items"]?.post, "GET and POST /items");
    assert(spec.paths["/lists/{id}"]?.patch && spec.paths["/lists/{id}"]?.delete, "PATCH and DELETE /lists/{id}");
    assert(/list_id/.test(spec.paths["/items/{id}"]?.patch?.description || ""), "PATCH /items/{id} missing list_id");
    assert(/protected_list/.test(spec.paths["/lists/{id}"]?.delete?.description || ""), "DELETE /lists/{id} missing protected_list");
    assert(/needs_confirm/.test(spec.paths["/lists/{id}"]?.delete?.description || ""), "DELETE /lists/{id} missing needs_confirm");
    assert(spec.paths["/lists/{id}"]?.delete?.parameters?.some((p) => p.name === "confirm"), "DELETE /lists/{id} missing confirm query");
    assert(spec.paths["/lists/{id}"]?.delete?.responses?.["409"], "DELETE /lists/{id} missing 409");
    assert(spec.components.schemas.ListDeletePreview && spec.components.schemas.ListDeleteResult && spec.components.schemas.ListDeleteNeedsConfirm, "list delete schemas");
    assert(spec.components.schemas.Item.properties.list_kind, "Item.list_kind");
    assert(spec.components.schemas.ItemList.properties.kind.enum.includes("all"), "ItemList.kind missing all");
  });

  await check("GET /list and GET /wishlist stay grocery-only and wish-only", async () => {
    const grocery = await api("/list");
    assert(grocery.status === 200 && grocery.json.kind === "list", `list kind ${grocery.json && grocery.json.kind}`);
    const names = (grocery.json.items || []).map((i) => i.name);
    assert(names.includes("Eggs"), `list missing Eggs ${JSON.stringify(names)}`);
    assert(!names.includes("Camping chair"), `list leaked wish item ${JSON.stringify(names)}`);
    assert((grocery.json.items || []).every((i) => i.list_id === IDS.needs), "list leaked another grocery list");
    const wish = await api("/wishlist");
    assert(wish.status === 200 && wish.json.kind === "wishlist", `wish kind ${wish.json && wish.json.kind}`);
    const wishNames = (wish.json.items || []).map((i) => i.name);
    assert(wishNames.includes("Camping chair"), `wishlist missing Camping chair ${JSON.stringify(wishNames)}`);
    assert(!wishNames.includes("Eggs"), `wishlist leaked grocery ${JSON.stringify(wishNames)}`);
    const csv = await api("/list?format=csv");
    assert(csv.status === 200 && /^id,name,quantity/.test(csv.text), `list csv header ${csv.text.slice(0, 80)}`);
    assert(!/list_kind/.test(csv.text.split("\n")[0]), "GET /list csv grew list columns");
  });

  await check("GET /items returns every list kind with list_id, list_name, list_kind", async () => {
    const r = await api("/items");
    assert(r.status === 200 && r.json.kind === "all" && r.json.status === "open", `body ${JSON.stringify(r.json).slice(0, 180)}`);
    const items = r.json.items || [];
    const eggs = items.find((i) => i.name === "Eggs");
    const chair = items.find((i) => i.name === "Camping chair");
    assert(eggs && eggs.list_id === IDS.needs && eggs.list_name === "List" && eggs.list_kind === "needs", `eggs ${JSON.stringify(eggs)}`);
    assert(chair && chair.list_id === IDS.wish && chair.list_name === "Wishlist" && chair.list_kind === "wish", `chair ${JSON.stringify(chair)}`);
  });

  await check("GET /items status, kind, list_id, and format filters", async () => {
    await api(`/items/${IDS.memberItem}/check`, { method: "POST" });
    const open = await api("/items");
    assert(open.status === 200 && !(open.json.items || []).some((i) => i.id === IDS.memberItem), "open still has checked Eggs");
    assert((open.json.items || []).some((i) => i.id === IDS.wishItem), "open missing Camping chair");
    const checked = await api("/items?status=checked");
    assert(checked.status === 200 && (checked.json.items || []).some((i) => i.id === IDS.memberItem), "checked missing Eggs");
    const all = await api("/items?status=all");
    assert(all.status === 200 && all.json.status === "all", `all status ${all.json && all.json.status}`);
    const ids = (all.json.items || []).map((i) => i.id);
    assert(ids.includes(IDS.memberItem) && ids.includes(IDS.wishItem), `all items ${JSON.stringify(ids)}`);
    const needs = await api("/items?kind=needs");
    assert(needs.status === 200 && (needs.json.items || []).every((i) => i.list_kind === "needs"), `kind=needs ${JSON.stringify(needs.json.items)}`);
    const groceryAlias = await api("/items?kind=grocery&status=all");
    assert(groceryAlias.status === 200 && (groceryAlias.json.items || []).every((i) => i.list_kind === "needs"), "kind=grocery should match needs");
    const wish = await api("/items?kind=wish");
    assert(wish.status === 200 && (wish.json.items || []).every((i) => i.list_kind === "wish"), `kind=wish ${JSON.stringify(wish.json.items)}`);
    const oneList = await api(`/items?list_id=${IDS.wish}&status=all`);
    assert(oneList.status === 200 && (oneList.json.items || []).every((i) => i.list_id === IDS.wish), "list_id leaked another list");
    const missing = await api("/items?list_id=00000000-0000-4000-8000-000000000099");
    assert(missing.status === 404 && missing.json.error === "not_found", `missing list ${missing.status} ${JSON.stringify(missing.json)}`);
    const otherGroup = await api(`/items?list_id=${IDS.otherNeeds}`);
    assert(otherGroup.status === 404, `other-group list_id ${otherGroup.status}`);
    const badKind = await api("/items?kind=nope");
    assert(badKind.status === 400 && badKind.json.error === "bad_kind", `bad_kind ${JSON.stringify(badKind.json)}`);
    const badStatus = await api("/items?status=done");
    assert(badStatus.status === 400 && badStatus.json.error === "bad_status", `bad_status ${JSON.stringify(badStatus.json)}`);
    const badFormat = await api("/items?format=xml");
    assert(badFormat.status === 400 && badFormat.json.error === "bad_format", `bad_format ${JSON.stringify(badFormat.json)}`);
    await api(`/items/${IDS.memberItem}/check`, { method: "POST" });
  });

  await check("GET /items markdown and csv include list grouping/columns", async () => {
    const md = await api("/items?format=markdown");
    assert(md.status === 200 && md.headers.get("content-type")?.includes("markdown"), `md type ${md.headers.get("content-type")}`);
    assert(md.text.startsWith("# List Hub - All"), `md title ${md.text.slice(0, 40)}`);
    assert(/## List/.test(md.text) && /## Wishlist/.test(md.text), `md groups ${md.text.slice(0, 200)}`);
    assert(md.text.includes("Eggs") && md.text.includes("Camping chair"), "md missing seeded items");
    assert(!md.text.includes("\u2014") && !md.text.includes("\u2013"), "md has em/en dashes");
    const csv = await api("/items?format=csv");
    assert(csv.status === 200 && csv.headers.get("content-type")?.includes("csv"), `csv type ${csv.headers.get("content-type")}`);
    const header = csv.text.split("\n")[0];
    assert(/list_id/.test(header) && /list_name/.test(header) && /list_kind/.test(header), `csv header ${header}`);
    assert(csv.text.includes(IDS.needs) && csv.text.includes(IDS.wish), "csv missing list ids");
  });

  await check("list-scoped GET /items only returns that list; GET /list still works", async () => {
    const all = await api("/items", { token: LIST });
    assert(all.status === 200 && (all.json.items || []).every((i) => i.list_id === IDS.needs), `scoped items ${JSON.stringify(all.json)}`);
    assert(!(all.json.items || []).some((i) => i.id === IDS.wishItem), "list-scoped token saw wishlist");
    const wishList = await api(`/items?list_id=${IDS.wish}`, { token: LIST });
    assert(wishList.status === 404, `scoped other list ${wishList.status} ${JSON.stringify(wishList.json)}`);
    const grocery = await api("/list", { token: LIST });
    assert(grocery.status === 200 && (grocery.json.items || []).every((i) => !i.list_id || i.list_id === IDS.needs), "scoped GET /list leaked");
  });

  await check("read-only token can GET /items but cannot write", async () => {
    const read = await api("/items", { token: READ });
    assert(read.status === 200 && Array.isArray(read.json.items), `read GET ${read.status}`);
    const move = await api(`/items/${IDS.wishItem}`, { method: "PATCH", body: { list_id: IDS.needs }, token: READ });
    assert(move.status === 403 && move.json.error === "forbidden", `read move ${move.status} ${JSON.stringify(move.json)}`);
    const rename = await api(`/lists/${IDS.needs}`, { method: "PATCH", body: { name: "Nope" }, token: READ });
    assert(rename.status === 403 && rename.json.error === "forbidden", `read rename ${rename.status} ${JSON.stringify(rename.json)}`);
    const del = await api(`/lists/${IDS.needs}`, { method: "DELETE", token: READ });
    assert(del.status === 403 && del.json.error === "forbidden", `read delete ${del.status} ${JSON.stringify(del.json)}`);
  });

  await check("PATCH /items/{id} list_id moves within the group", async () => {
    const moved = await api(`/items/${IDS.wishItem}`, { method: "PATCH", body: { list_id: IDS.needs } });
    assert(moved.status === 200 && moved.json.item.list_id === IDS.needs, `move ${JSON.stringify(moved.json)}`);
    assert(moved.json.item.list_name === "List" && moved.json.item.list_kind === "needs", `moved meta ${JSON.stringify(moved.json.item)}`);
    assert(one(`select list_id from list_hub.items where id='${IDS.wishItem}'`) === IDS.needs, "db list_id not updated");
    const grocery = await api("/list");
    assert((grocery.json.items || []).some((i) => i.id === IDS.wishItem), "moved item missing from GET /list");
    const wish = await api("/wishlist");
    assert(!(wish.json.items || []).some((i) => i.id === IDS.wishItem), "moved item still on GET /wishlist");
    const back = await api(`/items/${IDS.wishItem}`, { method: "PATCH", body: { list_id: IDS.wish } });
    assert(back.status === 200 && back.json.item.list_id === IDS.wish, `move back ${JSON.stringify(back.json)}`);
  });

  await check("move denies list-scoped tokens, other-group lists, and bad ids", async () => {
    const scopedOut = await api(`/items/${IDS.memberItem}`, { method: "PATCH", body: { list_id: IDS.wish }, token: LIST });
    assert(scopedOut.status === 403 && scopedOut.json.error === "forbidden", `scoped out ${scopedOut.status} ${JSON.stringify(scopedOut.json)}`);
    assert(one(`select list_id from list_hub.items where id='${IDS.memberItem}'`) === IDS.needs, "list-scoped move wrote");
    const same = await api(`/items/${IDS.memberItem}`, { method: "PATCH", body: { list_id: IDS.needs, note: "stay" }, token: LIST });
    assert(same.status === 200 && same.json.item.list_id === IDS.needs, `same-list patch ${JSON.stringify(same.json)}`);
    const other = await api(`/items/${IDS.memberItem}`, { method: "PATCH", body: { list_id: IDS.otherNeeds } });
    assert(other.status === 404 && other.json.error === "not_found", `other group ${other.status} ${JSON.stringify(other.json)}`);
    const bad = await api(`/items/${IDS.memberItem}`, { method: "PATCH", body: { list_id: "not-a-uuid" } });
    assert(bad.status === 400 && bad.json.error === "bad_id", `bad id ${bad.status} ${JSON.stringify(bad.json)}`);
    const missing = await api(`/items/${IDS.memberItem}`, { method: "PATCH", body: { list_id: "00000000-0000-4000-8000-000000000099" } });
    assert(missing.status === 404, `missing dest ${missing.status} ${JSON.stringify(missing.json)}`);
  });

  await check("PATCH /lists/{id} renames without changing slug; archive and area_id work", async () => {
    const created = await api("/lists", { method: "POST", body: { name: "Garage", kind: "other" } });
    assert(created.status === 200 && created.json.id && created.json.slug, `create ${JSON.stringify(created.json)}`);
    const slug = created.json.slug;
    const renamed = await api(`/lists/${created.json.id}`, { method: "PATCH", body: { name: "Workshop" } });
    assert(renamed.status === 200 && renamed.json.name === "Workshop" && renamed.json.slug === slug, `rename ${JSON.stringify(renamed.json)}`);
    const area = await api("/areas", { method: "POST", body: { name: "Shed" } });
    assert(area.status === 200 && area.json.id, `area ${JSON.stringify(area.json)}`);
    const withArea = await api(`/lists/${created.json.id}`, { method: "PATCH", body: { area_id: area.json.id } });
    assert(withArea.status === 200 && withArea.json.area_id === area.json.id, `area_id ${JSON.stringify(withArea.json)}`);
    const cleared = await api(`/lists/${created.json.id}`, { method: "PATCH", body: { area_id: null } });
    assert(cleared.status === 200 && (cleared.json.area_id == null), `clear area ${JSON.stringify(cleared.json)}`);
    const archived = await api(`/lists/${created.json.id}`, { method: "PATCH", body: { status: "archived" } });
    assert(archived.status === 200 && archived.json.status === "archived", `archive ${JSON.stringify(archived.json)}`);
    const lists = await api("/lists");
    assert(!(lists.json.lists || []).some((l) => l.id === created.json.id), "archived list still in GET /lists");
    const restored = await api(`/lists/${created.json.id}`, { method: "PATCH", body: { status: "open" } });
    assert(restored.status === 200 && restored.json.status === "open", `restore ${JSON.stringify(restored.json)}`);
    const empty = await api(`/lists/${created.json.id}`, { method: "PATCH", body: {} });
    assert(empty.status === 400 && empty.json.error === "bad_request", `empty patch ${JSON.stringify(empty.json)}`);
    await api(`/lists/${created.json.id}?confirm=true`, { method: "DELETE" });
  });

  await check("PATCH/DELETE /lists/{id} deny list-scoped tokens and cross-group ids", async () => {
    const scopedRename = await api(`/lists/${IDS.needs}`, { method: "PATCH", body: { name: "Nope" }, token: LIST });
    assert(scopedRename.status === 403 && scopedRename.json.error === "forbidden", `scoped rename ${scopedRename.status} ${JSON.stringify(scopedRename.json)}`);
    const scopedDel = await api(`/lists/${IDS.needs}`, { method: "DELETE", token: LIST });
    assert(scopedDel.status === 403 && scopedDel.json.error === "forbidden", `scoped delete ${scopedDel.status} ${JSON.stringify(scopedDel.json)}`);
    const otherRename = await api(`/lists/${IDS.otherNeeds}`, { method: "PATCH", body: { name: "Stolen" } });
    assert(otherRename.status === 404 && otherRename.json.error === "not_found", `other rename ${otherRename.status} ${JSON.stringify(otherRename.json)}`);
    const otherDel = await api(`/lists/${IDS.otherNeeds}`, { method: "DELETE" });
    assert(otherDel.status === 404 && otherDel.json.error === "not_found", `other delete ${otherDel.status} ${JSON.stringify(otherDel.json)}`);
    assert(one(`select name from list_hub.lists where id='${IDS.otherNeeds}'`) === "List", "other-group list was mutated");
  });

  await check("DELETE /lists/{id} refuses built-in List and Wishlist even after rename", async () => {
    const listDel = await api(`/lists/${IDS.needs}`, { method: "DELETE" });
    assert(listDel.status === 400 && listDel.json.error === "protected_list", `list delete ${listDel.status} ${JSON.stringify(listDel.json)}`);
    const wishDel = await api(`/lists/${IDS.wish}`, { method: "DELETE" });
    assert(wishDel.status === 400 && wishDel.json.error === "protected_list", `wish delete ${wishDel.status} ${JSON.stringify(wishDel.json)}`);
    const renamed = await api(`/lists/${IDS.needs}`, { method: "PATCH", body: { name: "Groceries" } });
    assert(renamed.status === 200 && renamed.json.slug === "list", `rename built-in ${JSON.stringify(renamed.json)}`);
    const still = await api(`/lists/${IDS.needs}`, { method: "DELETE" });
    assert(still.status === 400 && still.json.error === "protected_list", `renamed built-in delete ${still.status}`);
    await api(`/lists/${IDS.needs}`, { method: "PATCH", body: { name: "List" } });
    assert(one(`select count(*) from list_hub.lists where id='${IDS.needs}'`) === "1", "built-in List was deleted");
    assert(one(`select count(*) from list_hub.lists where id='${IDS.wish}'`) === "1", "built-in Wishlist was deleted");
  });

  await check("DELETE /lists/{id} previews without confirm, then removes a custom list, its items, trip rows, and list-scoped tokens", async () => {
    const created = await api("/lists", { method: "POST", body: { name: "Party", kind: "needs" } });
    assert(created.status === 200 && created.json.id, `create ${JSON.stringify(created.json)}`);
    const add = await api("/items", { method: "POST", body: { name: "balloons", list_id: created.json.id } });
    assert(add.status === 200 && add.json.item.id, `add ${JSON.stringify(add.json)}`);
    const itemId = add.json.item.id;
    const trip = await api("/trips", { method: "POST", body: { store: "Publix", item_ids: [itemId] } });
    assert(trip.status === 200 && trip.json.trip && trip.json.items?.length === 1, `trip ${JSON.stringify(trip.json)}`);
    const tripId = trip.json.trip.id;
    one(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by, capability, list_id)
         values ('${LIST_CUSTOM_ID}', '${IDS.group}', 'party-only', 'party-only', list_hub.agent_token_hash('${LIST_CUSTOM}'), 'Chris', 'write', '${created.json.id}')`);
    const preview = await api(`/lists/${created.json.id}`, { method: "DELETE" });
    assert(preview.status === 409 && preview.json.error === "needs_confirm" && preview.json.preview, `preview ${preview.status} ${JSON.stringify(preview.json)}`);
    assert(preview.json.preview.list && preview.json.preview.list.id === created.json.id, `preview list ${JSON.stringify(preview.json.preview)}`);
    assert(preview.json.preview.items >= 1, `preview items ${JSON.stringify(preview.json.preview)}`);
    assert(one(`select count(*) from list_hub.lists where id='${created.json.id}'`) === "1", "deleted without confirm");
    assert(one(`select count(*) from list_hub.items where id='${itemId}'`) === "1", "item deleted without confirm");
    const falseConfirm = await api(`/lists/${created.json.id}?confirm=false`, { method: "DELETE" });
    assert(falseConfirm.status === 409 && falseConfirm.json.error === "needs_confirm", `confirm=false ${falseConfirm.status} ${JSON.stringify(falseConfirm.json)}`);
    const del = await api(`/lists/${created.json.id}?confirm=true`, { method: "DELETE" });
    assert(del.status === 200 && del.json.deleted === true && del.json.items_deleted >= 1, `delete ${JSON.stringify(del.json)}`);
    assert(del.json.preview && del.json.preview.items === del.json.items_deleted, `delete preview ${JSON.stringify(del.json)}`);
    assert(one(`select count(*) from list_hub.lists where id='${created.json.id}'`) === "0", "list row remains");
    assert(one(`select count(*) from list_hub.items where id='${itemId}'`) === "0", "item row remains");
    const tripRow = one(`select name || '|' || item_removed::text || '|' || coalesce(item_id::text, '') from list_hub.trip_items where trip_id='${tripId}'`);
    assert(/^balloons\|(t|true)\|/.test(tripRow), `trip preserve ${tripRow}`);
    assert(one(`select count(*) from list_hub.agent_tokens where id='${LIST_CUSTOM_ID}'`) === "0", "list-scoped token remains");
    const namedList = await api("/lists", { method: "POST", body: { name: "List" } });
    assert(namedList.status === 200 && namedList.json.slug !== "list", `custom named List slug ${namedList.json && namedList.json.slug}`);
    const namedPreview = await api(`/lists/${namedList.json.id}`, { method: "DELETE" });
    assert(namedPreview.status === 409 && namedPreview.json.error === "needs_confirm", `named preview ${namedPreview.status} ${JSON.stringify(namedPreview.json)}`);
    const delNamed = await api(`/lists/${namedList.json.id}`, { method: "DELETE", body: { confirm: true } });
    assert(delNamed.status === 200 && delNamed.json.deleted === true, `delete custom List-named ${JSON.stringify(delNamed.json)}`);
  });

  await check("GET /list after custom-list work is still grocery-only", async () => {
    const grocery = await api("/list");
    assert(grocery.status === 200 && grocery.json.kind === "list", `kind ${grocery.json && grocery.json.kind}`);
    const wish = await api("/wishlist");
    assert(wish.status === 200 && wish.json.kind === "wishlist", `wish kind ${wish.json && wish.json.kind}`);
    assert((wish.json.items || []).some((i) => i.id === IDS.wishItem), "Camping chair missing from wishlist");
    assert(!(grocery.json.items || []).some((i) => i.id === IDS.wishItem), "Camping chair leaked onto GET /list");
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
if (failed) process.exit(1);
