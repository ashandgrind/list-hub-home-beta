// Phone screenshots: Chris sees shared + Personal Gifts; Ellen sees shared lists
// without Chris's Gifts; Create/Move list picks Personal vs shared group.
// Never talks to production Supabase.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const mock = `<script>
window.LH_CONFIG = { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
(function () {
  var who = /ellen=1/.test(location.search) ? "ellen" : "chris";
  var SESSION = who === "ellen"
    ? { access_token: "test-token", user: { id: "u2", email: "ellen@example.test" } }
    : { access_token: "test-token", user: { id: "u1", email: "christian@cruxibl.com" } };
  var shared = { id: "hh1", name: "Pollock Home", role: who === "ellen" ? "member" : "owner", active: true, is_personal: false };
  var chrisPersonal = { id: "hh-chris", name: "Personal", role: "owner", active: false, is_personal: true };
  var ellenPersonal = { id: "hh-ellen", name: "Personal", role: "owner", active: false, is_personal: true };
  var listNeeds = { id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listWish = { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listGifts = { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: null, created_at: "2026-12-01T00:00:00Z", visibility: "group", builtin: false, created_by: "u1", member_ids: [], group_id: "hh-chris", group_name: "Personal", is_personal: true };
  var listBooks = { id: "l-books", slug: "books", name: "Books", kind: "wish", status: "open", area_id: null, created_at: "2026-12-02T00:00:00Z", visibility: "group", builtin: false, created_by: "u2", member_ids: [], group_id: "hh-ellen", group_name: "Personal", is_personal: true };
  var BOOT = {
    member: who === "ellen"
      ? { group_id: "hh1", household_id: "hh1", email: "ellen@example.test", display_name: "Ellen", role: "member", user_id: "u2", personal_group_id: "hh-ellen" }
      : { group_id: "hh1", household_id: "hh1", email: "christian@cruxibl.com", display_name: "Chris", role: "owner", user_id: "u1", personal_group_id: "hh-chris" },
    group: shared,
    household: shared,
    groups: who === "ellen" ? [shared, ellenPersonal] : [shared, chrisPersonal],
    households: who === "ellen" ? [shared, ellenPersonal] : [shared, chrisPersonal],
    members: [
      { user_id: "u1", display_name: "Chris", role: "owner", email: "christian@cruxibl.com" },
      { user_id: "u2", display_name: "Ellen", role: "member", email: "ellen@example.test" }
    ],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0, group_id: "hh1" }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null, group_id: "hh1" }],
    lists: who === "ellen" ? [listNeeds, listWish, listBooks] : [listNeeds, listWish, listGifts],
    items: who === "ellen"
      ? [
          { id: "i1", list_id: "l-needs", name: "Eggs", qty: null, status: "needed", created_by: "Chris", category: "Food" },
          { id: "i8", list_id: "l-books", name: "Circe", qty: null, status: "needed", created_by: "Ellen", category: "Other" }
        ]
      : [
          { id: "i1", list_id: "l-needs", name: "Eggs", qty: null, status: "needed", created_by: "Chris", category: "Food" },
          { id: "i6", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", created_by: "Chris", category: "Other" }
        ],
    history: [],
    prefs: [],
    cats: {},
    trips: []
  };
  function q(table) {
    var inserted = null;
    var api = {
      select: function () { return api; },
      insert: function (row) { inserted = Array.isArray(row) ? row[0] : row; return api; },
      update: function (row) { inserted = row; return api; },
      upsert: function () { return api; },
      delete: function () { return api; },
      eq: function () { return api; },
      in: function () { return api; },
      order: function () { return Promise.resolve({ data: table === "lh_members" ? BOOT.members : [], error: null }); },
      limit: function () { return api; },
      single: function () { return Promise.resolve({ data: inserted, error: null }); },
      then: function (a, b) { return Promise.resolve({ data: table === "lh_members" ? BOOT.members : (inserted || []), error: null }).then(a, b); }
    };
    return api;
  }
  window.supabase = {
    createClient: function () {
      return {
        auth: {
          getSession: function () { return Promise.resolve({ data: { session: SESSION }, error: null }); },
          getUser: function () { return Promise.resolve({ data: { user: SESSION.user }, error: null }); },
          onAuthStateChange: function (cb) {
            setTimeout(function () { cb("INITIAL_SESSION", SESSION); }, 0);
            return { data: { subscription: { unsubscribe: function () {} } } };
          },
          signOut: function () { return Promise.resolve({ error: null }); }
        },
        rpc: function (name, args) {
          if (name === "lh_bootstrap") return Promise.resolve({ data: BOOT, error: null });
          if (name === "lh_self_serve_signup") return Promise.resolve({ data: false, error: null });
          if (name === "lh_list_invites") return Promise.resolve({ data: [], error: null });
          if (name === "lh_is_admin") return Promise.resolve({ data: false, error: null });
          if (name === "lh_list_embed_tokens") return Promise.resolve({ data: [], error: null });
          if (name === "lh_list_agent_tokens") return Promise.resolve({ data: [], error: null });
          if (name === "lh_group_members") return Promise.resolve({ data: BOOT.members, error: null });
          if (name === "lh_create_list") {
            var gid = (args && args.p_group_id) || "hh1";
            var row = {
              id: "l-new-" + Date.now(), name: args && args.p_name, kind: args && args.p_kind || "needs",
              slug: "new", status: "open", visibility: args && args.p_visibility || "group",
              created_by: SESSION.user.id, member_ids: [], builtin: false, group_id: gid,
              is_personal: gid === chrisPersonal.id || gid === ellenPersonal.id,
              created_at: new Date().toISOString()
            };
            BOOT.lists.push(row);
            return Promise.resolve({ data: { ok: true, id: row.id, name: row.name, group_id: gid, visibility: row.visibility }, error: null });
          }
          if (name === "lh_move_list") {
            var mv = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (mv) {
              mv.group_id = args.p_group_id;
              mv.is_personal = args.p_group_id === chrisPersonal.id || args.p_group_id === ellenPersonal.id;
              mv.visibility = mv.is_personal ? "group" : (args.p_visibility || mv.visibility);
            }
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, group_id: args && args.p_group_id, moved: true }, error: null });
          }
          if (name === "lh_rename_list") {
            var rn = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (rn) rn.name = args.p_name;
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, name: args && args.p_name }, error: null });
          }
          if (name === "lh_set_list_access") {
            var li = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (li) li.visibility = args.p_visibility;
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, visibility: args && args.p_visibility }, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        from: function (table) { return q(table); }
      };
    }
  };
})();
</script>`;

let index = readFileSync("index.html", "utf8")
  .replace(/<script src="config\.js"><\/script>/, "")
  .replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js[\s\S]*?<\/script>\s*/, "")
  .replace("</head>", mock + "\n</head>");
writeFileSync("/tmp/lh-personal-spaces-ui.html", index);

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/" || url === "/index.html" || url === "/listhub/" || url === "/listhub") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(index);
    return;
  }
  const file = join(".", url.replace(/^\/+/, "").replace(/^listhub\//, ""));
  if (!existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(4179, "127.0.0.1", r));

const outDir = "/opt/cursor/artifacts/screenshots";
mkdirSync(outDir, { recursive: true });
const paths = [];

async function shot(page, name) {
  const dest = join(outDir, name);
  await page.screenshot({ path: dest, animations: "disabled" });
  paths.push(dest);
  console.log("wrote", dest);
}

async function waitApp(page) {
  await page.waitForFunction(function () {
    var app = document.getElementById("app");
    return app && !app.classList.contains("hidden") && document.querySelector("#list-switcher-scroller .tab");
  }, null, { timeout: 15000 });
}

function tabNames(page) {
  return page.evaluate(function () {
    return Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
      return (t.querySelector(".tab-name") ? t.querySelector(".tab-name").textContent : t.textContent).replace(/\s+/g, " ").trim();
    });
  });
}

const browser = await chromium.launch();
try {
  const viewport = { width: 390, height: 844 };
  const chris = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  await chris.addInitScript(function () {
    try { localStorage.setItem("sb-example-auth-token", "1"); } catch (e) {}
  });
  await chris.emulateMedia({ reducedMotion: "reduce" });
  await chris.goto("http://127.0.0.1:4179/", { waitUntil: "domcontentloaded" });
  await waitApp(chris);
  await chris.waitForTimeout(300);
  const chrisTabs = await tabNames(chris);
  if (!chrisTabs.some((t) => /^List/.test(t)) || !chrisTabs.some((t) => /Wishlist/.test(t)) || !chrisTabs.some((t) => /Gifts/.test(t))) {
    throw new Error("Chris missing shared+personal lists " + JSON.stringify(chrisTabs));
  }
  const spaces = await chris.evaluate(function () {
    return Array.from(document.querySelectorAll("#space-bar [data-space]")).map(function (b) {
      return { id: b.getAttribute("data-space"), text: b.textContent.trim(), on: b.classList.contains("on") };
    });
  });
  if (!spaces.some((s) => s.id === "all" && s.on) || !spaces.some((s) => s.text === "Pollock Home") || !spaces.some((s) => s.text === "Personal")) {
    throw new Error("Chris space bar " + JSON.stringify(spaces));
  }
  await chris.evaluate(function () {
    var tab = document.querySelector('.tab[data-list="l-gifts"]');
    if (tab) tab.scrollIntoView({ inline: "end", block: "nearest" });
  });
  await chris.waitForTimeout(80);
  await shot(chris, "personal-spaces-chris-phone.png");

  await chris.click("#list-add-btn");
  await chris.waitForSelector("#create-list-name", { timeout: 4000 });
  const create = await chris.evaluate(function () {
    return {
      where: Array.from(document.querySelectorAll("#sheet .hint")).some(function (p) { return /Where this list lives/.test(p.textContent); }),
      spaces: Array.from(document.querySelectorAll("#sheet .kind-pick[data-space]")).map(function (b) {
        return b.textContent.replace(/\s+/g, " ").trim();
      })
    };
  });
  if (!create.where || !create.spaces.some((t) => /Personal \(only me\)/.test(t)) || !create.spaces.some((t) => /Pollock Home/.test(t))) {
    throw new Error("Create space picks " + JSON.stringify(create));
  }
  await shot(chris, "personal-spaces-create-phone.png");
  await chris.click("#sheet [data-close]");
  await chris.waitForTimeout(80);

  await chris.click('.tab[data-list="l-gifts"]');
  await chris.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts");
  await chris.click("#list-more-btn");
  await chris.waitForSelector("#rename-list-name", { timeout: 4000 });
  const move = await chris.evaluate(function () {
    return Array.from(document.querySelectorAll("#sheet .kind-pick[data-space]")).map(function (b) {
      return { id: b.getAttribute("data-space"), text: b.textContent.replace(/\s+/g, " ").trim(), on: b.classList.contains("on") };
    });
  });
  if (!move.some((p) => p.id === "hh-chris" && p.on && /Personal/.test(p.text)) || !move.some((p) => /Pollock Home/.test(p.text))) {
    throw new Error("Move space picks " + JSON.stringify(move));
  }
  await shot(chris, "personal-spaces-move-phone.png");
  await chris.close();

  const ellen = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  await ellen.addInitScript(function () {
    try { localStorage.setItem("sb-example-auth-token", "1"); } catch (e) {}
  });
  await ellen.emulateMedia({ reducedMotion: "reduce" });
  await ellen.goto("http://127.0.0.1:4179/?ellen=1", { waitUntil: "domcontentloaded" });
  await waitApp(ellen);
  await ellen.waitForTimeout(300);
  const ellenTabs = await tabNames(ellen);
  if (!ellenTabs.some((t) => /^List/.test(t)) || !ellenTabs.some((t) => /Wishlist/.test(t))) {
    throw new Error("Ellen missing shared lists " + JSON.stringify(ellenTabs));
  }
  if (ellenTabs.some((t) => /Gifts/.test(t)) || ellenTabs.some((t) => /Lego/.test(t))) {
    throw new Error("Ellen saw Chris personal list " + JSON.stringify(ellenTabs));
  }
  const pageText = await ellen.evaluate(function () { return document.body.innerText; });
  if (/Gifts|Lego set/.test(pageText)) throw new Error("Ellen page leaked Chris personal " + pageText.slice(0, 400));
  await ellen.evaluate(function () {
    var tab = document.querySelector('.tab[data-list="l-books"]');
    if (tab) tab.scrollIntoView({ inline: "end", block: "nearest" });
  });
  await ellen.waitForTimeout(80);
  await shot(ellen, "personal-spaces-ellen-phone.png");
  await ellen.close();
} finally {
  await browser.close();
  server.close();
}

if (!paths.length) {
  console.error("no screenshots written");
  process.exit(1);
}
console.log("personal spaces ui screenshots ok");
console.log(paths.join("\n"));
