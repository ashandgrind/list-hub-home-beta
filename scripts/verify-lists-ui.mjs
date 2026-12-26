// Local mock screenshots of the list switcher, create/rename, multi-list trips,
// and the add form without discreet. Never talks to production Supabase.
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
    groups: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
    households: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0 }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null }, { id: "s2", slug: "costco", name: "Costco", kind: "club", sort_order: 2, app_hint: null }],
    lists: [
      { id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z" },
      { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z" },
      { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-12-01T00:00:00Z" }
    ],
    items: [
      { id: "i1", list_id: "l-needs", name: "Shredded lettuce", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1" },
      { id: "i2", list_id: "l-needs", name: "Chicken", qty: "2 lb", status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1" },
      { id: "i3", list_id: "l-needs", name: "Eggs", qty: "1 dozen", status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1" },
      { id: "i4", list_id: "l-needs", name: "Coffee", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local" },
      { id: "i5", list_id: "l-wish", name: "New PC", qty: null, status: "needed", created_by: "Chris", category: "Electronics", category_source: "ai" },
      { id: "i6", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", created_by: "Agent", category: "Other", category_source: "local" },
      { id: "i7", list_id: "l-gifts", name: "Gift wrap", qty: "1 roll", status: "needed", created_by: "Chris", category: "Household", category_source: "local" }
    ],
    history: [],
    prefs: [],
    cats: {},
    trips: [{
      id: "t1", store_id: "s1", store_name: "Publix", status: "active", created_by: "Chris",
      items: [
        { id: "ti1", item_id: "i1", name: "Shredded lettuce", qty: null, checked: false, category: "Food", subsection: "Produce" },
        { id: "ti2", item_id: "i6", name: "Lego set", qty: null, checked: false, category: "Other" }
      ]
    }]
  };
  function q(table) {
    var inserted = null;
    var api = {
      select: function () { return api; },
      insert: function (row) {
        if (table === "lh_trips") {
          inserted = Object.assign({ id: "t-new-" + Date.now(), items: [], status: "active" }, Array.isArray(row) ? row[0] : row);
          BOOT.trips.unshift(inserted);
        } else if (table === "lh_trip_items") {
          var rows = (Array.isArray(row) ? row : [row]).map(function (r, i) {
            return Object.assign({ id: "ti-new-" + Date.now() + "-" + i, checked: false }, r);
          });
          if (BOOT.trips[0]) BOOT.trips[0].items = (BOOT.trips[0].items || []).concat(rows);
          inserted = rows;
        } else if (table === "lh_items") {
          var item = Object.assign({ id: "i-new-" + Date.now(), status: "needed" }, Array.isArray(row) ? row[0] : row);
          BOOT.items.push(item);
          inserted = item;
        } else inserted = Array.isArray(row) ? row[0] : row;
        return api;
      },
      update: function (row) { inserted = row; return api; },
      upsert: function () { return api; },
      delete: function () { return api; },
      eq: function () { return api; },
      in: function () { return api; },
      order: function () { return api; },
      limit: function () { return api; },
      single: function () { return Promise.resolve({ data: Array.isArray(inserted) ? inserted[0] : inserted, error: null }); },
      then: function (a, b) { return Promise.resolve({ data: inserted || [], error: null }).then(a, b); }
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
          if (name === "lh_create_list") {
            var row = { id: "l-new-" + Date.now(), name: args && args.p_name, kind: args && args.p_kind || "needs", slug: "new", status: "open", area_id: args && args.p_area_id || "a-home", created_at: new Date().toISOString() };
            BOOT.lists.push(row);
            return Promise.resolve({ data: { ok: true, id: row.id, name: row.name, kind: row.kind, slug: row.slug, area_id: row.area_id, status: row.status }, error: null });
          }
          if (name === "lh_rename_list") {
            var li = BOOT.lists.find(function (l) { return l.id === (args && args.p_id); });
            if (li) li.name = args.p_name;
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
writeFileSync("/tmp/lh-lists-ui.html", index);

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
await new Promise((r) => server.listen(4176, "127.0.0.1", r));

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
    await page.goto("http://127.0.0.1:4176/", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await page.waitForTimeout(250);

    const switcher = await page.evaluate(function () {
      var tabs = Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
        var label = t.querySelector(".tab-name");
        var count = t.querySelector(".n");
        return {
          name: (label ? label.textContent : t.textContent).trim(),
          count: count ? count.textContent.trim() : "",
          id: t.getAttribute("data-list"),
          kind: t.getAttribute("data-kind")
        };
      });
      return { tabs: tabs, discreet: !!document.getElementById("item-discreet"), listId: window.__lh.S.listId };
    });
    if (switcher.discreet) throw new Error(label + ": discreet still in add form");
    const names = switcher.tabs.map(function (t) { return t.name; });
    if (names.join(",") !== "All,List,Wishlist,Gifts") throw new Error(label + ": switcher order " + JSON.stringify(switcher.tabs));
    if (!switcher.tabs.some(function (t) { return t.id === "all" && t.count === "7"; })) {
      throw new Error(label + ": All tab missing total count: " + JSON.stringify(switcher.tabs));
    }
    if (!switcher.tabs.some(function (t) { return t.id === "l-needs" && t.count === "4"; })) {
      throw new Error(label + ": List tab missing count: " + JSON.stringify(switcher.tabs));
    }
    if (switcher.listId !== "l-needs") throw new Error(label + ": default list " + switcher.listId);

    await shot(page, `switcher-three-lists-${label}.png`);

    await page.click('.tab[data-list="l-gifts"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts");
    await page.waitForTimeout(150);
    const gifts = await page.evaluate(function () {
      return {
        kind: window.__lh.S.kind,
        names: Array.from(document.querySelectorAll("#items .item-name")).map(function (s) { return s.textContent.trim(); }),
        wish: !!document.querySelector("#items .wish-item"),
        planHidden: document.getElementById("plan-bar").classList.contains("hidden")
      };
    });
    if (gifts.kind !== "wish" || !gifts.names.includes("Lego set") || gifts.names.includes("Eggs") || !gifts.wish || !gifts.planHidden) {
      throw new Error(label + ": gifts selection " + JSON.stringify(gifts));
    }
    await shot(page, `wishlist-gifts-selected-${label}.png`);

    await page.click('.tab[data-list="l-needs"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-needs");
    await page.waitForTimeout(150);
    await shot(page, `grocery-list-selected-${label}.png`);

    await page.click("#more-toggle");
    await page.waitForTimeout(120);
    await shot(page, `add-form-no-discreet-${label}.png`);
    await page.click("#more-toggle");

    await page.click("#list-add-btn");
    await page.waitForSelector("#create-list-name", { timeout: 4000 });
    await shot(page, `create-list-flow-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.click("#list-more-btn");
    await page.waitForSelector("#rename-list-name", { timeout: 4000 });
    await shot(page, `rename-archive-list-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.click("#plan-btn");
    await page.waitForSelector("#trip-start", { timeout: 4000 });
    await page.waitForSelector(".extra-lists summary", { timeout: 4000 });
    await page.click(".extra-lists summary");
    await page.waitForTimeout(120);
    await shot(page, `trip-start-extra-lists-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.click('.trip-banner [data-trip="t1"]');
    await page.waitForSelector("#trip-count", { timeout: 4000 });
    await shot(page, `trip-two-lists-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.evaluate(function () {
      var extras = [
        ["Costco", "needs"], ["Home depot", "needs"], ["Kids", "wish"],
        ["Pharmacy", "needs"], ["Party", "wish"]
      ];
      extras.forEach(function (pair, i) {
        var id = "l-extra-" + i;
        window.__lh.S.lists.push({
          id: id,
          slug: "extra-" + i,
          name: pair[0],
          kind: pair[1],
          status: "open",
          area_id: "a-home",
          created_at: "2026-12-0" + (2 + i) + "T00:00:00Z"
        });
        window.__lh.S.items.push({
          id: "ix-" + i,
          list_id: id,
          name: pair[0] + " item",
          status: "needed",
          category: "Other"
        });
      });
      window.__lh.api.render();
    });
    await page.waitForFunction(function () {
      return document.querySelectorAll("#list-switcher-scroller .tab").length >= 8;
    }, null, { timeout: 4000 });
    await page.click('.tab[data-list="l-extra-0"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-extra-0");
    await page.waitForTimeout(200);
    await shot(page, `switcher-eight-lists-${label}.png`);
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
console.log("lists ui screenshots ok");
console.log(paths.join("\n"));
