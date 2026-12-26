// Personal space per user + shared groups. Chris and Ellen each have a Personal
// group; Test Home stays shared. Whole-group agent tokens never see private or
// Personal-space names. Run: node tests/agent-local/test-personal-spaces.mjs
import { startStack, TOKEN, IDS, ANON_JWT, memberJwt } from "./stack.mjs";

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, "PASS", ""]); }
  catch (err) { results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const s = await startStack({ port: 54490 });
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
const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`); return r.json; };
const listNames = (boot) => (boot && boot.lists || []).map((l) => l.name);
const itemNames = (boot) => (boot && boot.items || []).map((i) => i.name);
const groupNames = (boot) => (boot && boot.groups || boot.households || []).map((g) => g.is_personal ? "Personal" : g.name);

const chris = memberJwt("chris"), ellen = memberJwt("ellen");
let chrisPersonal = null, ellenPersonal = null, gifts = null, giftsItem = null, secret = null, secretItem = null;

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  await check("backfill: Chris and Ellen each have a Personal space; Test Home stays shared", async () => {
    chrisPersonal = one(`select id from list_hub.groups where is_personal and personal_user_id='${IDS.chris}'`);
    ellenPersonal = one(`select id from list_hub.groups where is_personal and personal_user_id='${IDS.ellen}'`);
    assert(/^[0-9a-f-]{36}$/i.test(chrisPersonal), `chris personal ${chrisPersonal}`);
    assert(/^[0-9a-f-]{36}$/i.test(ellenPersonal), `ellen personal ${ellenPersonal}`);
    assert(chrisPersonal !== ellenPersonal, "same personal group");
    const shared = one(`select is_personal::text||'|'||coalesce(personal_user_id::text,'') from list_hub.groups where id='${IDS.group}'`);
    assert(shared === "false|" || shared === "f|", `shared ${shared}`);
    const builtins = one(`select string_agg(slug, ',' order by slug) from list_hub.lists where group_id='${IDS.group}'`);
    assert(builtins === "list,wish", `shared lists ${builtins}`);
    const persLists = one(`select count(*) from list_hub.lists where group_id in ('${chrisPersonal}','${ellenPersonal}')`);
    assert(persLists === "0", `personal came with builtin lists ${persLists}`);
  });

  await check("Personal cannot gain other members or invites", async () => {
    const extra = one(`
      begin;
      set local request.jwt.claims = '{"role":"authenticated","sub":"${IDS.chris}","email":"chris@example.test"}';
      do $b$ begin
        insert into list_hub.members (group_id, email, display_name, role, user_id)
        values ('${chrisPersonal}', 'ellen@example.test', 'Ellen', 'member', '${IDS.ellen}');
      exception when others then
        if sqlerrm not like '%personal_group%' then raise; end if;
      end $b$;
      select count(*) from list_hub.members where group_id='${chrisPersonal}';
      rollback;`);
    const n = extra.split("\n").filter(Boolean).pop();
    assert(n === "1", `personal members ${n}`);
    const invite = await rpc("lh_create_invite", { p_email: "pat@example.test", p_group_id: chrisPersonal }, chris);
    assert(invite.status >= 400, `invite personal ${invite.status} ${JSON.stringify(invite.json)}`);
  });

  await check("Chris sees Test Home List + Wishlist plus Personal Gifts; Ellen never sees Gifts", async () => {
    gifts = ok(await rpc("lh_create_list", { p_name: "Gifts", p_kind: "wish", p_group_id: chrisPersonal }, chris), "create gifts");
    assert(gifts.group_id === chrisPersonal && gifts.visibility === "group", `gifts ${JSON.stringify(gifts)}`);
    const item = ok(await rest("/lh_items", { method: "POST", body: { list_id: gifts.id, name: "Yeti cooler", status: "needed" }, jwt: chris, prefer: "return=representation" }), "gifts item");
    giftsItem = Array.isArray(item) ? item[0] : item;

    const chrisBoot = ok(await rpc("lh_bootstrap", {}, chris), "chris boot");
    assert(groupNames(chrisBoot).includes("Test Home") && groupNames(chrisBoot).includes("Personal"), `chris groups ${groupNames(chrisBoot)}`);
    assert(listNames(chrisBoot).includes("List") && listNames(chrisBoot).includes("Wishlist") && listNames(chrisBoot).includes("Gifts"), `chris lists ${listNames(chrisBoot)}`);
    assert(itemNames(chrisBoot).includes("Eggs") && itemNames(chrisBoot).includes("Yeti cooler"), `chris items ${itemNames(chrisBoot)}`);
    const giftsRow = (chrisBoot.lists || []).find((l) => l.name === "Gifts");
    assert(giftsRow && giftsRow.is_personal && giftsRow.group_id === chrisPersonal, `gifts row ${JSON.stringify(giftsRow)}`);

    const ellenBoot = ok(await rpc("lh_bootstrap", {}, ellen), "ellen boot");
    assert(groupNames(ellenBoot).includes("Test Home") && groupNames(ellenBoot).includes("Personal"), `ellen groups ${groupNames(ellenBoot)}`);
    assert(listNames(ellenBoot).includes("List") && listNames(ellenBoot).includes("Wishlist"), `ellen shared ${listNames(ellenBoot)}`);
    assert(!listNames(ellenBoot).includes("Gifts"), `ellen saw Gifts ${listNames(ellenBoot)}`);
    assert(itemNames(ellenBoot).includes("Eggs") && !itemNames(ellenBoot).includes("Yeti cooler"), `ellen items ${itemNames(ellenBoot)}`);
    const ellenLists = ok(await rest("/lh_lists?select=id,name,group_id", { jwt: ellen }), "ellen lists");
    assert(!(ellenLists || []).some((l) => l.name === "Gifts" || l.id === gifts.id), `ellen rest lists ${JSON.stringify(ellenLists)}`);
  });

  await check("create in Personal vs shared group; move Gifts into Test Home then back to Personal", async () => {
    const sharedList = ok(await rpc("lh_create_list", { p_name: "Costco run", p_kind: "needs", p_group_id: IDS.group, p_visibility: "group" }, chris), "create shared");
    assert(sharedList.group_id === IDS.group && sharedList.visibility === "group", `shared ${JSON.stringify(sharedList)}`);
    const toGroup = ok(await rpc("lh_move_list", { p_id: gifts.id, p_group_id: IDS.group, p_visibility: "group" }, chris), "move to group");
    assert(toGroup.moved === true && toGroup.group_id === IDS.group, `to group ${JSON.stringify(toGroup)}`);
    const ellenSees = ok(await rpc("lh_bootstrap", {}, ellen), "ellen after share");
    assert(listNames(ellenSees).includes("Gifts"), `ellen after share ${listNames(ellenSees)}`);
    const back = ok(await rpc("lh_move_list", { p_id: gifts.id, p_group_id: chrisPersonal }, chris), "move to personal");
    assert(back.moved === true && back.group_id === chrisPersonal && back.visibility === "group", `back ${JSON.stringify(back)}`);
    const ellenHide = ok(await rpc("lh_bootstrap", {}, ellen), "ellen after move home");
    assert(!listNames(ellenHide).includes("Gifts"), `ellen still sees Gifts ${listNames(ellenHide)}`);
    const builtin = await rpc("lh_move_list", { p_id: IDS.needs, p_group_id: chrisPersonal }, chris);
    assert(builtin.status >= 400, `moved builtin ${builtin.status} ${JSON.stringify(builtin.json)}`);
  });

  await check("whole-group agent token cannot see private or Personal list names on lists/items/recents/find-requests/history/possible-duplicates", async () => {
    secret = ok(await rpc("lh_create_list", { p_name: "Secret stash", p_kind: "needs", p_group_id: IDS.group, p_visibility: "private" }, chris), "secret list");
    const sItem = ok(await rest("/lh_items", { method: "POST", body: { list_id: secret.id, name: "Secret chocolate", status: "needed" }, jwt: chris, prefer: "return=representation" }), "secret item");
    secretItem = Array.isArray(sItem) ? sItem[0] : sItem;
    one(`insert into list_hub.recents (group_id, item_id, name, list_id, checked_at)
         values ('${IDS.group}', '${secretItem.id}', 'Secret chocolate', '${secret.id}', now()),
                ('${chrisPersonal}', '${giftsItem.id}', 'Yeti cooler', '${gifts.id}', now()),
                ('${IDS.group}', '${IDS.memberItem}', 'Eggs', '${IDS.needs}', now())`);
    one(`insert into list_hub.purchases (group_id, name, name_key, item_id, purchased_at, source)
         values ('${IDS.group}', 'Secret chocolate', 'secret chocolate', '${secretItem.id}', now(), 'checkoff'),
                ('${chrisPersonal}', 'Yeti cooler', 'yeti cooler', '${giftsItem.id}', now(), 'checkoff'),
                ('${IDS.group}', 'Eggs', 'eggs', '${IDS.memberItem}', now(), 'checkoff')`);
    one(`insert into list_hub.find_requests (group_id, item_id, requested_by, frequency, status, next_run_at)
         values ('${IDS.group}', '${secretItem.id}', 'Chris', 'once', 'pending', now()),
                ('${chrisPersonal}', '${giftsItem.id}', 'Chris', 'once', 'pending', now()),
                ('${IDS.group}', '${IDS.memberItem}', 'Chris', 'once', 'pending', now())`);

    const lists = await api("/lists");
    assert(lists.status === 200, `GET /lists ${lists.status}`);
    const names = (lists.json.lists || []).map((l) => l.name);
    assert(names.includes("List") && names.includes("Wishlist"), `missing shared ${names}`);
    assert(!names.includes("Gifts") && !names.includes("Secret stash"), `token lists ${names}`);

    const items = await api("/items?status=open");
    const inames = (items.json.items || []).map((i) => i.name);
    assert(inames.includes("Eggs") && !inames.includes("Yeti cooler") && !inames.includes("Secret chocolate"), `token items ${inames}`);

    const recents = await api("/recents");
    assert(recents.status === 200, `GET /recents ${recents.status}`);
    const rnames = (recents.json.recents || []).map((r) => r.name);
    assert(rnames.includes("Eggs") && !rnames.includes("Yeti cooler") && !rnames.includes("Secret chocolate"), `token recents ${rnames}`);

    const finds = await api("/find-requests?due=0&status=open");
    assert(finds.status === 200, `GET /find-requests ${finds.status}`);
    const fnames = (finds.json.find_requests || []).map((r) => r.item_name);
    assert(fnames.includes("Eggs") && !fnames.includes("Yeti cooler") && !fnames.includes("Secret chocolate"), `token finds ${fnames}`);

    const hist = await api("/history?limit=50");
    assert(hist.status === 200, `GET /history ${hist.status}`);
    const hnames = (hist.json.purchases || []).map((p) => p.name);
    assert(hnames.includes("Eggs") && !hnames.includes("Yeti cooler") && !hnames.includes("Secret chocolate"), `token history ${hnames}`);

    const dups = await api("/possible-duplicates?name=Secret");
    assert(dups.status === 200, `GET /possible-duplicates ${dups.status}`);
    const dnames = (dups.json.names || []).map(String);
    assert(!dnames.some((n) => /secret chocolate|yeti cooler/i.test(n)), `token dups ${dnames}`);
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
