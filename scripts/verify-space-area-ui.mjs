// Regression: picking a space chip must show that space's lists even when
// localStorage lh-area / areas[0] point at another space's "Home" area.
// Never talks to production Supabase.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const mock = `<script>
window.LH_CONFIG = { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
(function () {
  var SESSION = { access_token: "test-token", user: { id: "u1", email: "christian@cruxibl.com" } };
  var multi = /multi=1/.test(location.search);
  var shared = { id: "hh1", name: "Pollock Home", role: "owner", active: true, is_personal: false };
  var personal = { id: "hh-personal", name: "Personal", role: "owner", active: false, is_personal: true };
  var areaA = { id: "a-pollock-home", name: "Home", slug: "home", sort_order: 0, group_id: "hh1" };
  var areaB = { id: "a-personal-home", name: "Home", slug: "home", sort_order: 0, group_id: "hh-personal" };
  var areaWork = { id: "a-pollock-work", name: "Work", slug: "work", sort_order: 1, group_id: "hh1" };
  var listHouse = { id: "l-house", slug: "list", name: "Pollock House List", kind: "needs", status: "open", area_id: "a-pollock-home", created_at: "2026-01-01T00:00:00Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listWish = { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-pollock-home", created_at: "2026-01-01T00:00:01Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listGifts = { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: "a-personal-home", created_at: "2026-12-01T00:00:00Z", visibility: "group", builtin: false, created_by: "u1", member_ids: [], group_id: "hh-personal", group_name: "Personal", is_personal: true };
  var listWork = { id: "l-work", slug: "office", name: "Office", kind: "needs", status: "open", area_id: "a-pollock-work", created_at: "2026-12-02T00:00:00Z", visibility: "group", builtin: false, created_by: "u1", member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var BOOT = {
    member: { group_id: "hh1", household_id: "hh1", email: "christian@cruxibl.com", display_name: "Chris", role: "owner", user_id: "u1", personal_group_id: "hh-personal" },
    group: shared,
    household: shared,
    groups: [shared, personal],
    households: [shared, personal],
    members: [{ user_id: "u1", display_name: "Chris", role: "owner", email: "christian@cruxibl.com" }],
    areas: multi ? [areaB, areaA, areaWork] : [areaB, areaA],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null, group_id: "hh1" }],
    lists: multi ? [listHouse, listWish, listGifts, listWork] : [listHouse, listWish, listGifts],
    items: [
      { id: "i1", list_id: "l-house", name: "Eggs", qty: null, status: "needed", created_by: "Chris", category: "Food" },
      { id: "i2", list_id: "l-wish", name: "New grill", qty: null, status: "needed", created_by: "Chris", category: "Outdoor & Sports" },
      { id: "i3", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", created_by: "Chris", category: "Other" }
    ].concat(multi ? [{ id: "i4", list_id: "l-work", name: "Printer paper", qty: null, status: "needed", created_by: "Chris", category: "Household" }] : []),
    history: [],
    prefs: [],
    cats: {},
    trips: []
  };
  window.__lhLastCreate = null;
  function q(table) {
    var inserted = null;
    var api = {
      select: function () { return api; },
      insert: function (row) {
        if (table === "lh_items") {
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
            window.__lhLastCreate = args || {};
            var gid = (args && args.p_group_id) || "hh1";
            var row = {
              id: "l-new-" + Date.now(), name: args && args.p_name, kind: args && args.p_kind || "needs",
              slug: "new", status: "open", visibility: args && args.p_visibility || "group",
              created_by: SESSION.user.id, member_ids: [], builtin: false, group_id: gid,
              area_id: args && args.p_area_id || null,
              is_personal: gid === personal.id,
              created_at: new Date().toISOString()
            };
            BOOT.lists.push(row);
            return Promise.resolve({ data: { ok: true, id: row.id, name: row.name, group_id: gid, area_id: row.area_id, visibility: row.visibility }, error: null });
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
writeFileSync("/tmp/lh-space-area-ui.html", index);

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
await new Promise((r) => server.listen(4181, "127.0.0.1", r));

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
    return app && !app.classList.contains("hidden") && document.querySelector("#list-switcher-scroller .tab") && window.__lh && window.__lh.api;
  }, null, { timeout: 15000 });
}

function tabNames(page) {
  return page.evaluate(function () {
    function label(el) {
      var nameEl = el.querySelector(".tab-name");
      if (!nameEl) return el.textContent.replace(/\s+/g, " ").trim();
      var clone = nameEl.cloneNode(true);
      clone.querySelectorAll(".tab-space, .n, .list-lock").forEach(function (n) { n.remove(); });
      return clone.textContent.replace(/\s+/g, " ").trim();
    }
    return Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(label);
  });
}

function liveNames(page) {
  return page.evaluate(function () {
    return window.__lh.api.liveLists().map(function (li) { return li.name; });
  });
}

function state(page) {
  return page.evaluate(function () {
    return {
      space: window.__lh.S.spaceFilter,
      area: window.__lh.S.activeAreaId,
      listId: window.__lh.S.listId,
      live: window.__lh.api.liveLists().map(function (li) { return li.name; }),
      areas: window.__lh.api.areasForSpace().map(function (a) { return a.id; }),
      tabs: Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
        var nameEl = t.querySelector(".tab-name");
        if (!nameEl) return t.textContent.replace(/\s+/g, " ").trim();
        var clone = nameEl.cloneNode(true);
        clone.querySelectorAll(".tab-space, .n, .list-lock").forEach(function (n) { n.remove(); });
        return clone.textContent.replace(/\s+/g, " ").trim();
      }),
      areaChips: Array.from(document.querySelectorAll("#area-bar [data-area]")).map(function (b) {
        return { id: b.getAttribute("data-area"), text: b.textContent.trim(), on: b.classList.contains("on") };
      }),
      areaBarHidden: document.getElementById("area-bar").classList.contains("hidden")
    };
  });
}

async function clickSpace(page, id) {
  await page.click('#space-bar [data-space="' + id + '"]');
  await page.waitForFunction(function (want) {
    return window.__lh && window.__lh.S && window.__lh.S.spaceFilter === want;
  }, id, { timeout: 5000 });
}

function assertHas(names, want, label) {
  for (const n of want) {
    if (!names.includes(n)) throw new Error(label + " missing " + n + " in " + JSON.stringify(names));
  }
}

function assertMissing(names, want, label) {
  for (const n of want) {
    if (names.includes(n)) throw new Error(label + " unexpectedly has " + n + " in " + JSON.stringify(names));
  }
}

const browser = await chromium.launch();
try {
  const viewport = { width: 390, height: 844 };
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  await page.addInitScript(function () {
    try {
      localStorage.setItem("sb-example-auth-token", "1");
      localStorage.setItem("lh-area:hh1", "a-personal-home");
    } catch (e) {}
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("http://127.0.0.1:4181/", { waitUntil: "domcontentloaded" });
  await waitApp(page);
  await page.waitForTimeout(250);

  let st = await state(page);
  assertHas(st.live, ["Pollock House List", "Wishlist", "Gifts"], "startup All liveLists");
  assertHas(st.tabs, ["All", "Pollock House List", "Wishlist", "Gifts"], "startup All tabs");
  if (st.space !== "all") throw new Error("startup space " + st.space);
  if (st.area !== null) throw new Error("All view should clear activeAreaId, got " + st.area);

  await clickSpace(page, "hh1");
  st = await state(page);
  assertHas(st.live, ["Pollock House List", "Wishlist"], "Pollock Home liveLists");
  assertMissing(st.live, ["Gifts"], "Pollock Home liveLists");
  assertHas(st.tabs, ["Pollock House List", "Wishlist"], "Pollock Home tabs");
  assertMissing(st.tabs, ["Gifts"], "Pollock Home tabs");
  if (st.area !== "a-pollock-home") throw new Error("Pollock Home area " + st.area);
  if (!st.areaBarHidden) throw new Error("single-area Pollock Home should hide area bar");
  if (st.listId !== "l-house" && st.listId !== "l-wish") throw new Error("Pollock Home selected " + st.listId);
  await shot(page, "space-area-pollock-home-phone.png");

  await page.click('#list-switcher-scroller .tab[data-list="all"]');
  await page.waitForFunction(function () {
    return window.__lh && window.__lh.api && window.__lh.api.isAllView && window.__lh.api.isAllView();
  });
  const allBody = await page.evaluate(function () { return document.body.innerText; });
  if (!/Eggs/.test(allBody) || !/New grill/.test(allBody)) {
    throw new Error("Pollock All mode missing list items: " + allBody.slice(0, 500));
  }
  if (/Lego set/.test(allBody)) throw new Error("Pollock All mode leaked Personal item");
  await shot(page, "space-area-pollock-all-phone.png");

  await clickSpace(page, "hh-personal");
  st = await state(page);
  assertHas(st.live, ["Gifts"], "Personal liveLists");
  assertMissing(st.live, ["Pollock House List", "Wishlist"], "Personal liveLists");
  assertHas(st.tabs, ["Gifts"], "Personal tabs");
  if (st.area !== "a-personal-home") throw new Error("Personal area " + st.area);
  const personalAdd = await page.evaluate(function () {
    var t = window.__lh.api.addTargetList && window.__lh.api.addTargetList();
    return {
      id: t && t.id,
      name: t && t.name,
      placeholder: document.getElementById("item-name") && document.getElementById("item-name").placeholder
    };
  });
  if (personalAdd.name !== "Gifts") throw new Error("Personal add target leaked other space " + JSON.stringify(personalAdd));
  if (/Pollock/.test(personalAdd.placeholder || "")) throw new Error("Personal placeholder " + personalAdd.placeholder);
  await shot(page, "space-area-personal-phone.png");

  await clickSpace(page, "all");
  st = await state(page);
  assertHas(st.live, ["Pollock House List", "Wishlist", "Gifts"], "space All liveLists");
  assertHas(st.tabs, ["Pollock House List", "Wishlist", "Gifts"], "space All tabs");
  if (st.area !== null) throw new Error("space All should null activeAreaId, got " + st.area);

  await clickSpace(page, "hh1");
  await page.click("#list-add-btn");
  await page.waitForSelector("#create-list-name", { timeout: 4000 });
  await page.fill("#create-list-name", "Costco");
  await page.click("#create-list-go");
  await page.waitForFunction(function () {
    return window.__lhLastCreate && window.__lhLastCreate.p_name === "Costco";
  }, null, { timeout: 5000 });
  const created = await page.evaluate(function () { return window.__lhLastCreate; });
  if (created.p_group_id !== "hh1") throw new Error("create group " + JSON.stringify(created));
  if (created.p_area_id !== "a-pollock-home") throw new Error("create area should be Pollock Home, got " + JSON.stringify(created));
  await page.close();

  const multi = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  await multi.addInitScript(function () {
    try {
      localStorage.setItem("sb-example-auth-token", "1");
      localStorage.setItem("lh-area:hh1", "a-personal-home");
    } catch (e) {}
  });
  await multi.emulateMedia({ reducedMotion: "reduce" });
  await multi.goto("http://127.0.0.1:4181/?multi=1", { waitUntil: "domcontentloaded" });
  await waitApp(multi);
  await multi.waitForTimeout(250);

  await clickSpace(multi, "hh1");
  st = await state(multi);
  if (st.areaBarHidden) throw new Error("multi-area Pollock Home should show area bar");
  assertHas(st.areaChips.map((c) => c.text), ["Home", "Work"], "area chips");
  if (st.area !== "a-pollock-home") throw new Error("multi default area " + st.area);
  assertHas(st.live, ["Pollock House List", "Wishlist"], "multi Home lists");
  assertMissing(st.live, ["Office", "Gifts"], "multi Home lists");

  await multi.click('#area-bar [data-area="a-pollock-work"]');
  await multi.waitForFunction(function () {
    return window.__lh && window.__lh.S && window.__lh.S.activeAreaId === "a-pollock-work";
  });
  st = await state(multi);
  assertHas(st.live, ["Office"], "multi Work lists");
  assertMissing(st.live, ["Pollock House List", "Wishlist", "Gifts"], "multi Work lists");
  const saved = await multi.evaluate(function () { return localStorage.getItem("lh-area:hh1"); });
  if (saved !== "a-pollock-work") throw new Error("per-space area save " + saved);
  await shot(multi, "space-area-multi-work-phone.png");

  await clickSpace(multi, "hh-personal");
  st = await state(multi);
  assertHas(st.live, ["Gifts"], "multi Personal after Work");
  assertMissing(st.live, ["Office"], "multi Personal after Work");

  await clickSpace(multi, "hh1");
  st = await state(multi);
  if (st.area !== "a-pollock-work") throw new Error("Pollock should restore Work preference, got " + st.area);
  assertHas(st.live, ["Office"], "restored Work lists");
  await multi.close();
} finally {
  await browser.close();
  server.close();
}

if (!paths.length) {
  console.error("no screenshots written");
  process.exit(1);
}
console.log("space area ui ok");
console.log(paths.join("\n"));
