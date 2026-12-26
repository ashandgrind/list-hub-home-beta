// Per-list visibility: RLS, bootstrap, items, and group-wide agent tokens.
// Run: node tests/agent-local/test-list-visibility.mjs   (exit 1 if any check fails)
import { startStack, TOKEN, IDS, ANON_JWT, memberJwt } from "./stack.mjs";

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, "PASS", ""]); }
  catch (err) { results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 240)]); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const s = await startStack({ port: 54480 });
const one = (q) => s.sql(q);
const rest = (path, { method = "GET", body, jwt = ANON_JWT, prefer } = {}) =>
  fetch(`${s.base}/rest/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, apikey: ANON_JWT, "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const rpc = (name, args = {}, jwt = ANON_JWT) => rest(`/rpc/${name}`, { method: "POST", body: args, jwt });
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 180)}`); return r.json; };
const listNames = (boot) => (boot && boot.lists || []).map((l) => l.name);
const itemNames = (boot) => (boot && boot.items || []).map((i) => i.name);

const chris = memberJwt("chris"), ellen = memberJwt("ellen");
let gift = null, shared = null, giftItem = null, scopedTok = null;

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  await check("existing built-in lists default to visibility=group", async () => {
    const vis = one(`select string_agg(slug||':'||visibility, ',' order by slug) from list_hub.lists where group_id='${IDS.group}'`);
    assert(vis === "list:group,wish:group", `vis ${vis}`);
  });

  await check("Chris can create a private gift list; Ellen cannot see the list or its items", async () => {
    gift = ok(await rpc("lh_create_list", { p_name: "Gift list", p_kind: "wish", p_visibility: "private", p_group_id: IDS.group }, chris), "create gift");
    assert(gift.visibility === "private" && gift.created_by === IDS.chris, `gift ${JSON.stringify(gift)}`);
    const item = ok(await rest("/lh_items", { method: "POST", body: { list_id: gift.id, name: "Yeti cooler", status: "needed" }, jwt: chris, prefer: "return=representation" }), "add gift item");
    giftItem = Array.isArray(item) ? item[0] : item;
    assert(giftItem && giftItem.id, `item ${JSON.stringify(item)}`);

    const chrisBoot = ok(await rpc("lh_bootstrap", {}, chris), "chris boot");
    assert(listNames(chrisBoot).includes("Gift list"), `chris lists ${listNames(chrisBoot)}`);
    assert(itemNames(chrisBoot).includes("Yeti cooler"), `chris items ${itemNames(chrisBoot)}`);

    const ellenBoot = ok(await rpc("lh_bootstrap", {}, ellen), "ellen boot");
    assert(!listNames(ellenBoot).includes("Gift list"), `ellen lists ${listNames(ellenBoot)}`);
    assert(!itemNames(ellenBoot).includes("Yeti cooler"), `ellen items ${itemNames(ellenBoot)}`);

    const ellenLists = await rest("/lh_lists?select=id,name,visibility", { jwt: ellen });
    assert(ellenLists.status === 200, `lh_lists ${ellenLists.status}`);
    const names = (ellenLists.json || []).map((l) => l.name);
    assert(!names.includes("Gift list"), `ellen view lists ${names}`);

    const ellenItems = await rest("/lh_items?select=id,name,list_id", { jwt: ellen });
    assert(ellenItems.status === 200, `lh_items ${ellenItems.status}`);
    const inames = (ellenItems.json || []).map((i) => i.name);
    assert(!inames.includes("Yeti cooler"), `ellen view items ${inames}`);
  });

  await check("group-wide lists stay visible to every member", async () => {
    const ellenBoot = ok(await rpc("lh_bootstrap", {}, ellen), "ellen boot");
    assert(listNames(ellenBoot).includes("List") && listNames(ellenBoot).includes("Wishlist"), `ellen ${listNames(ellenBoot)}`);
    assert(itemNames(ellenBoot).includes("Eggs"), `ellen items ${itemNames(ellenBoot)}`);
  });

  await check("selected-members list is visible only to the creator and chosen members", async () => {
    shared = ok(await rpc("lh_create_list", {
      p_name: "Costco two",
      p_kind: "needs",
      p_visibility: "selected",
      p_member_ids: [IDS.ellen],
      p_group_id: IDS.group,
    }, chris), "create selected");
    assert(shared.visibility === "selected", `shared ${JSON.stringify(shared)}`);
    ok(await rest("/lh_items", { method: "POST", body: { list_id: shared.id, name: "Club soda", status: "needed" }, jwt: chris, prefer: "return=representation" }), "add selected item");

    const chrisBoot = ok(await rpc("lh_bootstrap", {}, chris), "chris boot");
    const ellenBoot = ok(await rpc("lh_bootstrap", {}, ellen), "ellen boot");
    assert(listNames(chrisBoot).includes("Costco two") && itemNames(chrisBoot).includes("Club soda"), "chris missing selected");
    assert(listNames(ellenBoot).includes("Costco two") && itemNames(ellenBoot).includes("Club soda"), "ellen missing selected");
  });

  await check("Ellen cannot change Chris's private list access; Chris can", async () => {
    const nope = await rpc("lh_set_list_access", { p_id: gift.id, p_visibility: "group" }, ellen);
    assert(nope.status >= 400, `ellen set access ${nope.status} ${JSON.stringify(nope.json)}`);
    const vis = one(`select visibility from list_hub.lists where id='${gift.id}'`);
    assert(vis === "private", `still ${vis}`);
    const share = ok(await rpc("lh_set_list_access", { p_id: gift.id, p_visibility: "group" }, chris), "chris share");
    assert(share.visibility === "group", `share ${JSON.stringify(share)}`);
    const ellenBoot = ok(await rpc("lh_bootstrap", {}, ellen), "ellen after share");
    assert(listNames(ellenBoot).includes("Gift list"), `ellen after share ${listNames(ellenBoot)}`);
    const hide = ok(await rpc("lh_set_list_access", { p_id: gift.id, p_visibility: "private" }, chris), "chris hide");
    assert(hide.visibility === "private", `hide ${JSON.stringify(hide)}`);
  });

  await check("built-in List and Wishlist cannot be made private", async () => {
    const r = await rpc("lh_set_list_access", { p_id: IDS.needs, p_visibility: "private" }, chris);
    assert(r.status >= 400, `list private ${r.status} ${JSON.stringify(r.json)}`);
    const w = await rpc("lh_set_list_access", { p_id: IDS.wish, p_visibility: "selected", p_member_ids: [IDS.chris] }, chris);
    assert(w.status >= 400, `wish selected ${w.status} ${JSON.stringify(w.json)}`);
    const vis = one(`select string_agg(slug||':'||visibility, ',' order by slug) from list_hub.lists where id in ('${IDS.needs}','${IDS.wish}')`);
    assert(vis === "list:group,wish:group", `vis ${vis}`);
  });

  await check("group-wide agent token omits private lists and their items", async () => {
    const lists = await api("/lists");
    assert(lists.status === 200, `GET /lists ${lists.status}`);
    const names = (lists.json.lists || []).map((l) => l.name);
    assert(!names.includes("Gift list"), `group token lists ${names}`);
    assert(names.includes("List") && names.includes("Wishlist"), `group token missing shared ${names}`);
    const items = await api("/items?status=open");
    assert(items.status === 200, `GET /items ${items.status}`);
    const inames = (items.json.items || []).map((i) => i.name);
    assert(!inames.includes("Yeti cooler"), `group token items ${inames}`);
    const oneItem = await api(`/items/${giftItem.id}`);
    assert(oneItem.status === 404, `GET private item ${oneItem.status} ${JSON.stringify(oneItem.json)}`);
  });

  await check("list-scoped token on a private list can see that list; Ellen cannot mint one", async () => {
    const minted = ok(await rpc("lh_create_agent_token", { name: "gifts-bot", p_capability: "write", p_list_id: gift.id, p_group_id: IDS.group }, chris), "mint scoped");
    assert(minted.token && minted.list_id === gift.id, `minted ${JSON.stringify({ ...minted, token: "[redacted]" })}`);
    scopedTok = minted.token;
    const lists = await api("/lists", { token: scopedTok });
    assert(lists.status === 200, `scoped lists ${lists.status}`);
    const names = (lists.json.lists || []).map((l) => l.name);
    assert(names.includes("Gift list") && names.length === 1, `scoped lists ${names}`);
    const items = await api("/items?status=open", { token: scopedTok });
    const inames = (items.json.items || []).map((i) => i.name);
    assert(inames.includes("Yeti cooler"), `scoped items ${inames}`);

    const ellenMint = await rpc("lh_create_agent_token", { name: "ellen-gifts", p_capability: "read", p_list_id: gift.id, p_group_id: IDS.group }, ellen);
    assert(ellenMint.status >= 400, `ellen mint ${ellenMint.status} ${JSON.stringify(ellenMint.json)}`);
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
