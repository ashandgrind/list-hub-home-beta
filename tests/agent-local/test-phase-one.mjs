// Phase one: invite-only signup (flag off by default), several groups, store-list,
// scoped tokens, stale-tab writes, Kroger setup field.
// Against the local stack only. Never production.
// Run: node tests/agent-local/test-phase-one.mjs   (exit 1 if any check fails)
import { startStack, TOKEN, IDS, ANON_JWT, memberJwt, userJwt } from "./stack.mjs";

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, "PASS", ""]); }
  catch (err) { results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function gid(row) { return row && (row.group_id || row.household_id); }

const s = await startStack({ port: 54510 });
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null), text: null }));
const rest = (path, { method = "GET", body, jwt = ANON_JWT, prefer } = {}) =>
  fetch(`${s.base}/rest/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, apikey: ANON_JWT, "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const rpc = (name, args = {}, jwt = ANON_JWT) => rest(`/rpc/${name}`, { method: "POST", body: args, jwt });
const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 180)}`); return r.json; };
const one = (q) => s.sql(q);

const NEW = { id: "c0000000-0000-4000-8000-0000000000b1", email: "pat@example.test" };
const NEW2 = { id: "c0000000-0000-4000-8000-0000000000b2", email: "alex@example.test" };
const INVITED = { id: "c0000000-0000-4000-8000-0000000000b3", email: "sam@example.test" };
const jwtNew = userJwt(NEW.id, NEW.email);
const jwtNew2 = userJwt(NEW2.id, NEW2.email);
const jwtInv = userJwt(INVITED.id, INVITED.email);
const chris = memberJwt("chris");
const ellen = memberJwt("ellen");

try {
  one(`insert into auth.users (id, email) values ('${NEW.id}', '${NEW.email}'), ('${NEW2.id}', '${NEW2.email}'), ('${INVITED.id}', '${INVITED.email}')`);
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  await check("invite-only: unknown email is refused (can_signup false, create_own_group blocked)", async () => {
    const hint = ok(await rpc("lh_auth_hint", { p_email: NEW.email }), "hint");
    assert(hint.member === false && hint.can_signup === false, `hint ${JSON.stringify(hint)}`);
    const flag = ok(await rpc("lh_self_serve_signup", {}), "flag");
    assert(flag === false, `flag ${JSON.stringify(flag)}`);
    const create = await rpc("lh_create_own_group", { p_name: "Pat Home" }, jwtNew);
    assert(create.status >= 400, `create allowed ${create.status} ${JSON.stringify(create.json)}`);
    const msg = JSON.stringify(create.json || {});
    assert(/invite_only|not_allowed|42501/i.test(msg + create.status), `error ${msg}`);
    assert(one(`select count(*) from list_hub.members where email='${NEW.email}'`) === "0", "member row created");
  });

  await check("invite-only: invited email gets in and joins the inviting group", async () => {
    const inv = ok(await rpc("lh_create_invite", { p_email: INVITED.email, p_display_name: "Sam", p_group_id: IDS.group }, chris), "invite");
    assert(inv.token && inv.token.startsWith("lhi_"), "invite token");
    const hint = ok(await rpc("lh_auth_hint", { p_email: INVITED.email, p_invite: inv.token }), "hint invited");
    assert(hint.member === true && hint.invited === true, `hint ${JSON.stringify(hint)}`);
    const accepted = ok(await rpc("lh_accept_invite", { p_token: inv.token }, jwtInv), "accept");
    assert(accepted.ok, `accept ${JSON.stringify(accepted)}`);
    const boot = ok(await rpc("lh_bootstrap", {}, jwtInv), "boot");
    assert(boot.member && gid(boot.member) === IDS.group, `joined ${JSON.stringify(boot.member)}`);
    assert((boot.group && boot.group.name === "Test Home") || (boot.household && boot.household.name === "Test Home"), `name ${JSON.stringify(boot.group || boot.household)}`);
  });

  await check("invite-only: existing member can create another group with the flag off", async () => {
    const r = ok(await rpc("lh_create_own_group", { p_name: "Chris Work" }, chris), "create");
    assert(r.ok && gid(r) && r.name === "Chris Work", `create ${JSON.stringify(r)}`);
    const mine = ok(await rpc("lh_my_groups", {}, chris), "mine");
    assert(mine.length >= 2, `mine ${JSON.stringify(mine)}`);
    const names = mine.map((h) => h.name);
    assert(names.includes("Test Home") && names.includes("Chris Work"), `names ${names}`);
    // deprecated alias still works
    const old = ok(await rpc("lh_my_households", {}, chris), "alias");
    assert(old.length === mine.length, "households alias mismatch");
  });

  await check("flag on: unknown email can self-serve start a group", async () => {
    one(`update list_hub.app_settings set value = 'true'::jsonb where key = 'self_serve_signup'`);
    const hint = ok(await rpc("lh_auth_hint", { p_email: NEW.email }), "hint on");
    assert(hint.can_signup === true, `hint ${JSON.stringify(hint)}`);
    const r = ok(await rpc("lh_create_own_group", { p_name: "Pat Home", p_display_name: "Pat" }, jwtNew), "create");
    assert(r.ok && r.role === "owner" && gid(r) && r.name === "Pat Home", `create ${JSON.stringify(r)}`);
    const boot = ok(await rpc("lh_bootstrap", {}, jwtNew), "boot");
    assert(boot.member && gid(boot.member) === gid(r) && boot.member.role === "owner", `member ${JSON.stringify(boot.member)}`);
    assert((boot.group && boot.group.name === "Pat Home") || (boot.household && boot.household.name === "Pat Home"), `group ${JSON.stringify(boot.group || boot.household)}`);
    assert(Array.isArray(boot.areas) && boot.areas.some((a) => a.slug === "home"), `areas ${JSON.stringify(boot.areas)}`);
    assert(Array.isArray(boot.lists) && boot.lists.length === 2, `lists ${JSON.stringify(boot.lists)}`);
    one(`update list_hub.app_settings set value = 'false'::jsonb where key = 'self_serve_signup'`);
  });

  await check("signup: anon cannot create a group; empty name refused", async () => {
    one(`update list_hub.app_settings set value = 'true'::jsonb where key = 'self_serve_signup'`);
    const anon = await rpc("lh_create_own_group", { p_name: "Nope" });
    assert(anon.status >= 400, `anon ${anon.status}`);
    const empty = await rpc("lh_create_own_group", { p_name: "  " }, jwtNew2);
    assert(empty.status >= 400, `empty ${empty.status}`);
    one(`update list_hub.app_settings set value = 'false'::jsonb where key = 'self_serve_signup'`);
  });

  await check("unlimited groups: Pat can create several more (no owned/joined cap)", async () => {
    one(`update list_hub.app_settings set value = 'true'::jsonb where key = 'self_serve_signup'`);
    for (let i = 0; i < 3; i++) {
      const r = ok(await rpc("lh_create_own_group", { p_name: "Pat Extra " + i }, jwtNew), "extra " + i);
      assert(r.ok && gid(r), `extra ${JSON.stringify(r)}`);
    }
    const mine = ok(await rpc("lh_my_groups", {}, jwtNew), "mine");
    assert(mine.length >= 4, `expected 4+ groups, got ${mine.length}`);
    one(`update list_hub.app_settings set value = 'false'::jsonb where key = 'self_serve_signup'`);
  });

  await check("stale-tab: create area/list on the on-screen group, not the active one", async () => {
    // Active group is Chris Work from an earlier create. On-screen is Test Home.
    const work = ok(await rpc("lh_my_groups", {}, chris), "mine").find((g) => g.name === "Chris Work");
    assert(work, "missing Chris Work");
    ok(await rpc("lh_set_active_group", { p_group_id: work.id }, chris), "switch work");
    const area = ok(await rpc("lh_create_area", { p_name: "Garage", p_group_id: IDS.group }, chris), "area on Test Home");
    assert(area.ok && area.slug === "garage", `area ${JSON.stringify(area)}`);
    const onHome = one(`select count(*) from list_hub.areas where group_id='${IDS.group}' and slug='garage'`);
    const onWork = one(`select count(*) from list_hub.areas where group_id='${work.id}' and slug='garage'`);
    assert(onHome === "1" && onWork === "0", `landed home=${onHome} work=${onWork}`);
    const list = ok(await rpc("lh_create_list", { p_name: "Garage tools", p_kind: "needs", p_area_id: area.id, p_group_id: IDS.group }, chris), "list");
    assert(list.ok, `list ${JSON.stringify(list)}`);
    assert(one(`select count(*) from list_hub.lists where group_id='${IDS.group}' and name='Garage tools'`) === "1", "list not on Test Home");
    ok(await rpc("lh_set_active_group", { p_group_id: IDS.group }, chris), "switch back");
  });

  await check("areas: add Work, a list in it, and group existing lists under Home", async () => {
    const areas = ok(await rpc("lh_list_areas", {}, chris), "areas");
    assert(areas.some((a) => a.slug === "home"), `areas ${JSON.stringify(areas)}`);
    const work = ok(await rpc("lh_create_area", { p_name: "Work", p_group_id: IDS.group }, chris), "create area");
    assert(work.ok && work.slug === "work", `work ${JSON.stringify(work)}`);
    const list = ok(await rpc("lh_create_list", { p_name: "Office snacks", p_kind: "needs", p_area_id: work.id, p_group_id: IDS.group }, chris), "create list");
    assert(list.ok && list.kind === "needs" && list.area_id === work.id, `list ${JSON.stringify(list)}`);
    const boot = ok(await rpc("lh_bootstrap", { p_group_id: IDS.group }, chris), "boot");
    assert(boot.areas.length >= 2 && boot.lists.some((l) => l.name === "Office snacks"), `boot lists ${JSON.stringify(boot.lists)}`);
    const homeLists = boot.lists.filter((l) => boot.areas.find((a) => a.slug === "home" && a.id === l.area_id));
    assert(homeLists.some((l) => l.kind === "needs") && homeLists.some((l) => l.kind === "wish"), "Home lost List/Wishlist");
  });

  await check("store-list: default order, then group aisle order, no other-store items", async () => {
    one(`set request.jwt.claims = '{"role":"authenticated","sub":"${IDS.chris}","email":"chris@example.test"}';
      update list_hub.items set category='Food', subsection='Dairy & Eggs', preferred_store_id='${IDS.publix}' where id='${IDS.memberItem}';
      insert into list_hub.items (list_id, name, status, category, subsection) values
        ('${IDS.needs}', 'Bananas', 'needed', 'Food', 'Produce');
      insert into list_hub.items (list_id, name, status, category, subsection, preferred_store_id) values
        ('${IDS.needs}', 'Beef jerky', 'needed', 'Food', 'Snacks', '${IDS.costco}');
      reset request.jwt.claims;`);
    const r = await api("/store-list?store=Publix");
    assert(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
    assert(r.json.store === "Publix" && (r.json.order === "default"), `meta ${JSON.stringify({ store: r.json.store, order: r.json.order })}`);
    const names = r.json.items.map((i) => i.name);
    assert(names.includes("Eggs") && names.includes("Bananas"), `items ${names}`);
    assert(!names.includes("Beef jerky"), "Costco-only item leaked into Publix list");
    assert(!names.includes("Camping chair"), "wishlist leaked");
    const produce = r.json.groups.find((g) => g.aisle === "Produce");
    const dairy = r.json.groups.find((g) => g.aisle === "Dairy & Eggs");
    assert(produce && dairy, `groups ${r.json.groups.map((g) => g.aisle)}`);
    const produceIdx = r.json.groups.findIndex((g) => g.aisle === "Produce");
    const dairyIdx = r.json.groups.findIndex((g) => g.aisle === "Dairy & Eggs");
    assert(produceIdx < dairyIdx, `default order Produce=${produceIdx} Dairy=${dairyIdx}`);

    const saved = ok(await rpc("lh_set_store_aisle_order", {
      p_store_id: IDS.publix,
      p_aisles: ["Dairy & Eggs", "Produce", "Frozen"],
    }, chris), "save aisles");
    assert(saved.ok && saved.aisles[0] === "Dairy & Eggs", `saved ${JSON.stringify(saved)}`);
    const r2 = await api("/store-list?store=publix");
    assert(r2.status === 200 && (r2.json.order === "group" || r2.json.order === "household"), `order ${r2.json.order}`);
    const g0 = r2.json.groups[0] && r2.json.groups[0].aisle;
    assert(g0 === "Dairy & Eggs", `first aisle ${g0}`);
    const md = await fetch(s.apiBase + "/store-list?store=Publix&format=markdown", { headers: { Authorization: `Bearer ${TOKEN}` } }).then((x) => x.text());
    assert(md.includes("# Publix list") && md.includes("## Dairy & Eggs") && !md.includes("—") && !md.includes("–"), `md ${md.slice(0, 180)}`);
    const unknown = await api("/store-list?store=Target");
    assert(unknown.status === 400 && unknown.json.error === "unknown_store", `unknown ${JSON.stringify(unknown.json)}`);
  });

  await check("existing house token still has group-wide write (back-compat)", async () => {
    const me = await api("/me");
    assert(me.status === 200, `me ${me.status}`);
    assert(me.json.token.capability === "write", `token ${JSON.stringify(me.json.token)}`);
    assert(me.json.token.scope === "group" || me.json.token.scope === "household", `scope ${me.json.token.scope}`);
    assert(me.json.token.group_id === IDS.group || me.json.token.household_id === IDS.group, "token missing group id");
    assert(me.json.kroger_aisles && me.json.kroger_aisles.enabled === false, `kroger ${JSON.stringify(me.json.kroger_aisles)}`);
    const add = await api("/items", { method: "POST", body: { name: "phase-one apples", store: "Publix" } });
    assert(add.status === 200 && add.json.ok, `add ${JSON.stringify(add.json)}`);
  });

  await check("POST /items without list_id uses the oldest needs list", async () => {
    const older = "d0000000-0000-4000-8000-0000000000c1";
    one(`insert into list_hub.lists (id, group_id, slug, name, kind, status, created_at)
         values ('${older}', '${IDS.group}', 'older-list', 'Older list', 'needs', 'open', '2020-01-01T00:00:00Z')`);
    const add = await api("/items", { method: "POST", body: { name: "oldest-list milk" } });
    assert(add.status === 200 && add.json.ok, `add ${JSON.stringify(add.json)}`);
    const landed = one(`select list_id from list_hub.items where name='oldest-list milk'`);
    assert(landed === older, `landed on ${landed}, want oldest ${older}`);
  });

  let readToken = null, listToken = null, wishId = IDS.wish;
  await check("scoped tokens: read-only cannot write; list-scoped cannot see the other list", async () => {
    const read = ok(await rpc("lh_create_agent_token", { name: "reader", p_capability: "read", p_group_id: IDS.group }, chris), "read token");
    assert(read.token && read.token.startsWith("lh_") && read.capability === "read" && !read.list_id, `read ${JSON.stringify({ ...read, token: "[redacted]" })}`);
    readToken = read.token;
    const listed = ok(await rpc("lh_list_agent_tokens", {}, chris), "list tokens");
    assert(listed.some((t) => t.id === read.id && t.capability === "read" && ("list_id" in t) && ("list_name" in t)), "list_tokens missing capability/list_id/list_name");
    const listTok = ok(await rpc("lh_create_agent_token", { name: "list-only", p_capability: "write", p_list_id: IDS.needs, p_group_id: IDS.group }, chris), "list token");
    assert(listTok.list_id === IDS.needs && listTok.capability === "write", `listTok ${JSON.stringify({ ...listTok, token: "[redacted]" })}`);
    listToken = listTok.token;

    const denied = await api("/items", { method: "POST", body: { name: "should fail" }, token: readToken });
    assert(denied.status === 403 && denied.json.error === "forbidden", `read add ${denied.status} ${JSON.stringify(denied.json)}`);
    const listOk = await api("/list", { token: readToken });
    assert(listOk.status === 200 && listOk.json.count >= 1, "read token cannot read list");

    const wishAsList = await api("/wishlist", { token: listToken });
    assert(wishAsList.status === 200 && wishAsList.json.count === 0, `list-scoped wishlist ${JSON.stringify(wishAsList.json)}`);
    const grocery = await api("/list", { token: listToken });
    assert(grocery.status === 200 && grocery.json.items.every((i) => !i.list_id || i.list_id === IDS.needs), "list token saw other lists");
    const addWish = await api("/items", { method: "POST", body: { name: "sneak", list_id: wishId }, token: listToken });
    assert(addWish.status === 403 || addWish.status === 404, `add to wish ${addWish.status} ${JSON.stringify(addWish.json)}`);
    const addOwn = await api("/items", { method: "POST", body: { name: "list-scoped milk" }, token: listToken });
    assert(addOwn.status === 200, `add own ${JSON.stringify(addOwn.json)}`);
    const removed = await api(`/items/${IDS.wishItem}/remove`, { method: "POST", token: listToken });
    assert(removed.status === 404, `remove wish ${removed.status} ${JSON.stringify(removed.json)}`);
    assert(one(`select count(*) from list_hub.items where id='${IDS.wishItem}'`) === "1", "wishlist item was deleted");
  });

  await check("from-scratch schema: groups is a table, households is a compatibility view", async () => {
    const kind = one("select c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='list_hub' and c.relname='groups'");
    assert(kind === "r", `groups relkind ${kind}`);
    const view = one("select c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='list_hub' and c.relname='households'");
    assert(view === "v", `households relkind ${view}`);
  });

  await check("openapi 1.11.0 documents 403, kroger aisles, and group aliases", async () => {
    const r = await fetch(`${s.apiBase}/openapi.json`).then((x) => x.json());
    assert(r.info.version === "1.11.0", `version ${r.info.version}`);
    assert(r.paths["/"] && r.paths["/store-list"] && r.paths["/me"] && r.paths["/stores"] && r.paths["/lists"] && r.paths["/kroger-aisles"], `paths ${Object.keys(r.paths)}`);
    assert(/oldest needs list/i.test(r.paths["/items"].post.description || ""), "POST /items missing oldest-needs default");
    assert(/Group stores/i.test(r.paths["/stores"].get.summary || ""), `stores summary ${r.paths["/stores"].get.summary}`);
    assert(!/household store/i.test(JSON.stringify(r.components.schemas.AddBody)), "AddBody still says household store");
    assert(r.paths["/items"].post.responses["403"], "POST /items missing 403");
    assert(r.paths["/items/{id}/remove"].post.responses["403"], "remove missing 403");
    assert(r.paths["/items/{id}/status"].post.responses["403"], "status missing 403");
    assert(r.components.schemas.Item.properties.aisle, "Item.aisle missing");
    assert(/read or write/i.test(r.components.securitySchemes.AgentToken.description), "token scheme missing scope text");
    assert(!/—|–/.test(JSON.stringify(r)), "spec contains em or en dashes");
    assert(!/Pollock/.test(JSON.stringify(r)), "spec still says Pollock");
  });

  await check("isolation: Pat cannot read Test Home; house token cannot see Pat items", async () => {
    const patItems = ok(await rest("/lh_items?select=name", { jwt: jwtNew }), "pat items");
    assert(!JSON.stringify(patItems).includes("Eggs"), `pat saw ${JSON.stringify(patItems)}`);
    const agent = await api("/list");
    assert(!JSON.stringify(agent.json).includes("Pat"), `house token saw ${JSON.stringify(agent.json).slice(0, 200)}`);
    const steal = await rpc("lh_set_active_group", { p_group_id: IDS.group }, jwtNew);
    assert(steal.status >= 400, `pat switched into Test Home: ${steal.status}`);
  });

  await check("GET /list markdown uses ASCII hyphens", async () => {
    const md = await fetch(s.apiBase + "/list?format=markdown", { headers: { Authorization: `Bearer ${TOKEN}` } }).then((x) => x.text());
    assert(md.includes("# List Hub - List") || md.includes("# List Hub -"), `title ${md.slice(0, 80)}`);
    assert(!md.includes("—") && !md.includes("–"), `em/en dash in markdown ${md.slice(0, 200)}`);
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
