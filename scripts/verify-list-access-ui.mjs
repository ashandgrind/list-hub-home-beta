// Local mock screenshots of create/edit list access (Everyone / Just me / Specific people)
// and lock indicators. Never talks to production Supabase.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const mock = `<script>
window.LH_CONFIG = { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
(function () {
  var SESSION = { access_token: "test-token", user: { id: "u1", email: "christian@cruxibl.com" } };
  var BOOT = {
    member: { group_id: "hh1", household_id: "hh1", email: "christian@cruxibl.com", display_name: "Chris", role: "owner", user_id: "u1" },
    group: { id: "hh1", name: "Test Home" },
    household: { id: "hh1", name: "Test Home" },
    groups: [
      { id: "hh1", name: "Test Home", role: "owner", active: true, is_personal: false },
      { id: "hh2", name: "Work crew", role: "member", active: false, is_personal: false },
      { id: "hh-me", name: "Personal", role: "owner", active: false, is_personal: true }
    ],
    households: [
      { id: "hh1", name: "Test Home", role: "owner", active: true, is_personal: false },
      { id: "hh2", name: "Work crew", role: "member", active: false, is_personal: false },
      { id: "hh-me", name: "Personal", role: "owner", active: false, is_personal: true }
    ],
    members: [
      { user_id: "u1", display_name: "Chris", role: "owner", email: "christian@cruxibl.com" },
      { user_id: "u2", display_name: "Ellen", role: "member", email: "ellen@example.test" }
    ],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0 }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null }],
    lists: [
      { id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1" },
      { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1" },
      { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-12-01T00:00:00Z", visibility: "private", builtin: false, created_by: "u1", member_ids: [], group_id: "hh1" }
    ],
    items: [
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
            var vis = (args && args.p_visibility) || "group";
            var gid = (args && args.p_group_id) || "hh1";
            var row = {
              id: "l-new-" + Date.now(), name: args && args.p_name, kind: args && args.p_kind || "needs",
              slug: "new", status: "open", area_id: args && args.p_area_id || "a-home",
              created_at: new Date().toISOString(), visibility: vis, created_by: "u1",
              member_ids: vis === "selected" ? (args && args.p_member_ids || []) : [], builtin: false,
              group_id: gid, is_personal: gid === "hh-me"
            };
            BOOT.lists.push(row);
            return Promise.resolve({ data: { ok: true, id: row.id, name: row.name, kind: row.kind, slug: row.slug, visibility: row.visibility, created_by: row.created_by, group_id: gid }, error: null });
          }
          if (name === "lh_move_list") {
            var mv = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (mv) {
              mv.group_id = args.p_group_id;
              mv.is_personal = args.p_group_id === "hh-me";
              mv.visibility = args.p_group_id === "hh-me" ? "group" : (args.p_visibility || mv.visibility);
            }
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, group_id: args && args.p_group_id, moved: true, visibility: mv && mv.visibility }, error: null });
          }
          if (name === "lh_set_list_access") {
            var li = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (li) {
              li.visibility = args.p_visibility;
              li.member_ids = args.p_visibility === "selected" ? (args.p_member_ids || []) : [];
            }
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, visibility: args && args.p_visibility }, error: null });
          }
          if (name === "lh_rename_list") {
            var rn = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (rn) rn.name = args.p_name;
            return Promise.resolve({ data: { ok: true, id: args && args.p_id, name: args && args.p_name }, error: null });
          }
          if (name === "lh_archive_list") {
            var ar = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (ar) ar.status = args && args.p_archived ? "archived" : "open";
            return Promise.resolve({ data: { ok: true }, error: null });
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
writeFileSync("/tmp/lh-list-access-ui.html", index);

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
await new Promise((r) => server.listen(4178, "127.0.0.1", r));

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

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [
    ["phone", { width: 390, height: 844 }],
    ["desktop", { width: 1280, height: 900 }],
  ]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: label === "phone" ? 2 : 1 });
    await page.addInitScript(function () {
      try { localStorage.setItem("sb-example-auth-token", "1"); } catch (e) {}
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("http://127.0.0.1:4178/", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await page.waitForTimeout(250);

    const switcher = await page.evaluate(function () {
      var tabs = Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
        return {
          name: (t.querySelector(".tab-name") ? t.querySelector(".tab-name").textContent : t.textContent).replace(/\s+/g, " ").trim(),
          id: t.getAttribute("data-list"),
          lock: !!t.querySelector(".list-lock")
        };
      });
      return tabs;
    });
    const gifts = switcher.find(function (t) { return t.id === "l-gifts"; });
    const listTab = switcher.find(function (t) { return t.id === "l-needs"; });
    if (!gifts || !gifts.lock) throw new Error(label + ": Gifts tab missing lock " + JSON.stringify(switcher));
    if (!listTab || listTab.lock) throw new Error(label + ": shared List should not lock " + JSON.stringify(switcher));
    await shot(page, `list-access-switcher-${label}.png`);

    await page.click("#list-add-btn");
    await page.waitForSelector("#create-list-name", { timeout: 4000 });
    const create = await page.evaluate(function () {
      var spaces = Array.from(document.querySelectorAll("#sheet .kind-pick[data-space]")).map(function (b) {
        return { space: b.getAttribute("data-space"), text: b.textContent.replace(/\s+/g, " ").trim(), on: b.classList.contains("on") };
      });
      var picks = Array.from(document.querySelectorAll("#sheet .kind-pick[data-access]")).map(function (b) {
        return { access: b.getAttribute("data-access"), text: b.textContent.replace(/\s+/g, " ").trim(), on: b.classList.contains("on") };
      });
      return {
        title: document.querySelector("#sheet .modal-top strong") && document.querySelector("#sheet .modal-top strong").textContent,
        where: !!Array.from(document.querySelectorAll("#sheet .hint")).some(function (p) { return /Where this list lives/.test(p.textContent); }),
        who: !!Array.from(document.querySelectorAll("#sheet .hint")).some(function (p) { return /Who has access/.test(p.textContent); }),
        spaces: spaces,
        picks: picks,
        members: !!document.getElementById("access-members")
      };
    });
    if (!create.where) throw new Error(label + ": create missing Where this list lives " + JSON.stringify(create));
    if (!create.spaces.some(function (p) { return /Personal \(only me\)/.test(p.text); })) {
      throw new Error(label + ": missing Personal space " + JSON.stringify(create.spaces));
    }
    if (!create.spaces.some(function (p) { return p.on && /Test Home/.test(p.text); })) {
      throw new Error(label + ": default shared group " + JSON.stringify(create.spaces));
    }
    if (!create.who) throw new Error(label + ": create missing Who has access " + JSON.stringify(create));
    if (!create.picks.some(function (p) { return p.access === "group" && p.on && /Everyone in Test Home/.test(p.text); })) {
      throw new Error(label + ": default Everyone pick " + JSON.stringify(create.picks));
    }
    if (!create.picks.some(function (p) { return p.access === "selected" && /Specific people/.test(p.text); })) {
      throw new Error(label + ": missing Specific people " + JSON.stringify(create.picks));
    }
    await shot(page, `list-access-create-${label}.png`);

    await page.click('#sheet .kind-pick[data-space="hh-me"]');
    await page.waitForTimeout(80);
    await page.fill("#create-list-name", "Secret gifts");
    await shot(page, `list-access-create-private-${label}.png`);
    await page.click("#create-list-go");
    await page.waitForFunction(function () {
      return Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).some(function (t) {
        return /Secret gifts/.test(t.textContent || "");
      });
    }, null, { timeout: 4000 });

    await page.click("#list-add-btn");
    await page.waitForSelector("#create-list-name", { timeout: 4000 });
    await page.click('#sheet .kind-pick[data-access="selected"]');
    await page.waitForSelector("#access-members", { timeout: 4000 });
    const members = await page.evaluate(function () {
      return Array.from(document.querySelectorAll("#access-members .access-member")).map(function (el) {
        var input = el.querySelector("input");
        return { text: el.textContent.replace(/\s+/g, " ").trim(), checked: input && input.checked, disabled: input && input.disabled };
      });
    });
    if (!members.some(function (m) { return /Chris/.test(m.text) && m.checked && m.disabled; })) {
      throw new Error(label + ": creator not locked on " + JSON.stringify(members));
    }
    if (!members.some(function (m) { return /Ellen/.test(m.text) && !m.disabled; })) {
      throw new Error(label + ": Ellen missing " + JSON.stringify(members));
    }
    await shot(page, `list-access-create-selected-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(80);

    await page.click('.tab[data-list="l-gifts"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts");
    await page.click("#list-more-btn");
    await page.waitForSelector("#rename-list-name", { timeout: 4000 });
    const edit = await page.evaluate(function () {
      var picks = Array.from(document.querySelectorAll("#sheet .kind-pick[data-access]")).map(function (b) {
        return { access: b.getAttribute("data-access"), on: b.classList.contains("on") };
      });
      return {
        lock: !!document.querySelector("#sheet .list-lock"),
        picks: picks,
        save: !!document.getElementById("rename-list-go")
      };
    });
    if (!edit.lock) throw new Error(label + ": edit missing lock");
    if (!edit.picks.some(function (p) { return p.access === "private" && p.on; })) {
      throw new Error(label + ": edit not on Just me " + JSON.stringify(edit.picks));
    }
    await shot(page, `list-access-edit-gifts-${label}.png`);
    await page.click('#sheet .kind-pick[data-access="group"]');
    await page.click("#rename-list-go");
    await page.waitForFunction(function () {
      var tab = document.querySelector('.tab[data-list="l-gifts"]');
      return tab && !tab.querySelector(".list-lock");
    }, null, { timeout: 4000 });

    await page.click('.tab[data-list="l-needs"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-needs");
    await page.click("#list-more-btn");
    await page.waitForSelector("#rename-list-name", { timeout: 4000 });
    const builtin = await page.evaluate(function () {
      return {
        picks: document.querySelectorAll("#sheet .kind-pick[data-access]").length,
        hint: Array.from(document.querySelectorAll("#sheet .hint")).map(function (p) { return p.textContent; }).join(" ")
      };
    });
    if (builtin.picks !== 0) throw new Error(label + ": built-in List should not offer access picks " + JSON.stringify(builtin));
    if (!/Everyone in Test Home/.test(builtin.hint) && !/shared List and Wishlist/.test(builtin.hint)) {
      throw new Error(label + ": built-in access hint " + JSON.stringify(builtin));
    }
    await shot(page, `list-access-edit-builtin-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

if (!paths.length) {
  console.error("no screenshots written");
  process.exit(1);
}
console.log("list access ui screenshots ok");
console.log(paths.join("\n"));
