// Local mock UI tests for the combined All lists view.
// Never talks to production Supabase.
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
      { id: "i1", list_id: "l-needs", name: "Shredded lettuce", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1", created_at: "2026-12-01T10:00:00Z" },
      { id: "i2", list_id: "l-needs", name: "Chicken", qty: "2 lb", status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1", created_at: "2026-12-02T10:00:00Z" },
      { id: "i3", list_id: "l-needs", name: "Eggs", qty: "1 dozen", status: "needed", created_by: "Chris", category: "Food", category_source: "local", preferred_store_id: "s1", created_at: "2026-12-03T10:00:00Z" },
      { id: "i4", list_id: "l-needs", name: "Coffee", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local", created_at: "2026-12-04T10:00:00Z" },
      { id: "i5", list_id: "l-wish", name: "New PC", qty: null, status: "needed", created_by: "Chris", category: "Electronics", category_source: "ai", notes: "16GB RAM, quiet fans", target_price: 800, product_links: [{"url":"https://example.com/pc","label":"Listing"}], created_at: "2026-12-10T10:00:00Z" },
      { id: "i6", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", created_by: "Agent", category: "Other", category_source: "local", created_at: "2026-12-11T10:00:00Z" },
      { id: "i7", list_id: "l-gifts", name: "Gift wrap", qty: "1 roll", status: "needed", created_by: "Chris", category: "Household", category_source: "local", created_at: "2026-12-05T10:00:00Z" }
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
    var pendingUpdate = null;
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
          var item = Object.assign({ id: "i-new-" + Date.now(), status: "needed", created_at: new Date().toISOString() }, Array.isArray(row) ? row[0] : row);
          inserted = item;
        } else inserted = Array.isArray(row) ? row[0] : row;
        return api;
      },
      update: function (row) { pendingUpdate = row; inserted = row; return api; },
      upsert: function () { return api; },
      delete: function () { return api; },
      eq: function (col, val) {
        if (pendingUpdate && table === "lh_items" && col === "id") {
          var it = BOOT.items.find(function (x) { return x.id === val; });
          it && Object.assign(it, pendingUpdate);
        }
        return api;
      },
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
writeFileSync("/tmp/lh-all-lists-ui.html", index);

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
await new Promise((r) => server.listen(4177, "127.0.0.1", r));

const outDir = process.env.OUT || "/opt/cursor/artifacts/screenshots";
mkdirSync(outDir, { recursive: true });
const paths = [];
const failures = [];

function fail(label, why) {
  failures.push(label + ": " + why);
  console.error("FAIL", label, why);
}

async function shot(page, name) {
  const dest = join(outDir, name);
  await page.screenshot({ path: dest, animations: "disabled", fullPage: false });
  paths.push(dest);
  console.log("wrote", dest);
}

async function waitApp(page) {
  await page.waitForFunction(function () {
    var app = document.getElementById("app");
    return app && !app.classList.contains("hidden") && document.querySelector("#list-switcher-scroller .tab");
  }, null, { timeout: 15000 });
}

async function namesOnPage(page) {
  return page.evaluate(function () {
    return Array.from(document.querySelectorAll("#items .item-name")).map(function (s) { return s.textContent.trim(); });
  });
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
    await page.goto("http://127.0.0.1:4177/", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await page.waitForTimeout(250);

    const switcher = await page.evaluate(function () {
      var tabs = Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
        var name = t.querySelector(".tab-name");
        var count = t.querySelector(".n");
        return {
          name: (name ? name.textContent : t.textContent).trim(),
          count: count ? count.textContent.trim() : "",
          id: t.getAttribute("data-list"),
          active: t.classList.contains("active")
        };
      });
      var sc = document.getElementById("list-switcher-scroller");
      return {
        tabs: tabs,
        listId: window.__lh.S.listId,
        overflow: sc.scrollWidth > sc.clientWidth + 4,
        scrollWidth: sc.scrollWidth,
        clientWidth: sc.clientWidth,
        addTo: !document.getElementById("add-to-row").classList.contains("hidden"),
        compact: !!document.querySelector("#items .all-item")
      };
    });
    if (switcher.tabs.map(function (t) { return t.name; }).join(",") !== "All,List,Wishlist,Gifts") {
      fail(label + " switcher order", JSON.stringify(switcher.tabs));
    }
    if (!switcher.tabs.some(function (t) { return t.id === "all" && t.count === "7"; })) {
      fail(label + " All count", JSON.stringify(switcher.tabs));
    }
    if (switcher.listId !== "l-needs") fail(label + " default list", switcher.listId);
    if (switcher.addTo) fail(label + " add-to visible on single list", "");
    if (label === "phone" && switcher.overflow) {
      fail(label + " All+3 lists should fit without scroll", switcher.scrollWidth + ">" + switcher.clientWidth);
    }

    await page.click('.tab[data-list="all"]');
    await page.waitForFunction(() => window.__lh && window.__lh.api && window.__lh.api.isAllView && window.__lh.api.isAllView());
    await page.waitForTimeout(180);

    const allView = await page.evaluate(function () {
      var stored = "";
      try { stored = localStorage.getItem("lh-list:hh1"); } catch (e) {}
      return {
        listId: window.__lh.S.listId,
        stored: stored,
        url: location.search,
        addTo: !document.getElementById("add-to-row").classList.contains("hidden"),
        planHidden: document.getElementById("plan-bar").classList.contains("hidden"),
        groupBtn: (document.getElementById("all-group-btn") || {}).textContent || "",
        sections: Array.from(document.querySelectorAll("[data-list-sec]")).map(function (s) { return s.getAttribute("data-list-sec"); }),
        openLinks: Array.from(document.querySelectorAll(".open-list-link")).map(function (b) { return b.textContent.trim(); }),
        names: Array.from(document.querySelectorAll("#items .all-item .item-name")).map(function (s) { return s.textContent.trim(); }),
        tags: Array.from(document.querySelectorAll("#items .list-tag")).map(function (t) { return t.textContent.trim(); }),
        dashes: /[\u2013\u2014]/.test(document.body.innerText)
      };
    });
    if (allView.listId !== "all") fail(label + " All listId", allView.listId);
    if (allView.stored !== "all") fail(label + " All localStorage", allView.stored);
    if (!/[?&]list=all/.test(allView.url)) fail(label + " All URL", allView.url);
    if (!allView.addTo) fail(label + " add-to hidden in All", "");
    if (allView.planHidden) fail(label + " trip bar hidden in All", "");
    if (!/Group by list/i.test(allView.groupBtn)) fail(label + " default group label", allView.groupBtn);
    if (allView.sections.join(",") !== "l-needs,l-wish,l-gifts") fail(label + " list sections", allView.sections.join(","));
    if (!allView.openLinks.every(function (t) { return t === "Open list >"; })) fail(label + " Open list copy", JSON.stringify(allView.openLinks));
    if (!allView.names.includes("Eggs") || !allView.names.includes("New PC") || !allView.names.includes("Lego set")) {
      fail(label + " All names", JSON.stringify(allView.names));
    }
    if (!allView.tags.includes("Gifts") || !allView.tags.includes("List")) fail(label + " list tags", JSON.stringify(allView.tags));
    if (allView.dashes) fail(label + " em/en dash in All view", "");
    const chipFit = await page.evaluate(function () {
      var sc = document.getElementById("list-switcher-scroller");
      var names = Array.from(document.querySelectorAll("#list-switcher-scroller .tab .tab-name")).map(function (el) {
        return { text: el.textContent.trim(), truncated: el.scrollWidth > el.clientWidth + 1 };
      });
      return {
        overflow: sc.scrollWidth > sc.clientWidth + 4,
        names: names
      };
    });
    if (label === "phone" && chipFit.overflow) fail(label + " All+3 overflow after All selected", JSON.stringify(chipFit));
    if (label === "phone" && chipFit.names.some(function (n) { return n.truncated; })) {
      fail(label + " chip labels truncated", JSON.stringify(chipFit.names));
    }

    await shot(page, `all-group-by-list-${label}.png`);

    await page.click("#all-group-btn");
    await page.waitForSelector("#all-group-menu:not(.hidden)", { timeout: 4000 });
    const menu = await page.evaluate(function () {
      return {
        options: Array.from(document.querySelectorAll("#all-group-menu [data-group]")).map(function (b) {
          return { v: b.getAttribute("data-group"), t: b.textContent.trim(), on: b.getAttribute("aria-selected") };
        }),
        expanded: document.getElementById("all-group-btn").getAttribute("aria-expanded")
      };
    });
    if (menu.options.map(function (o) { return o.v; }).join(",") !== "list,mix,area") fail(label + " group options", JSON.stringify(menu.options));
    if (menu.expanded !== "true") fail(label + " group menu expanded", menu.expanded);
    await shot(page, `all-group-menu-${label}.png`);

    await page.click('#all-group-menu [data-group="mix"]');
    await page.waitForFunction(() => window.__lh.api.allGroupBy() === "mix");
    await page.waitForTimeout(120);
    const mix = await page.evaluate(function () {
      var stored = "";
      try { stored = localStorage.getItem("lh-all-group:hh1"); } catch (e) {}
      return {
        stored: stored,
        sections: document.querySelectorAll("[data-list-sec]").length,
        first: (document.querySelector("#items .all-item .item-name") || {}).textContent,
        tags: document.querySelectorAll("#items .all-item .list-tag").length
      };
    });
    if (mix.stored !== "mix") fail(label + " mix localStorage", mix.stored);
    if (mix.sections !== 0) fail(label + " mix still has sections", String(mix.sections));
    if (mix.first !== "Lego set") fail(label + " mix newest first", mix.first);
    if (mix.tags < 7) fail(label + " mix missing list tags", String(mix.tags));
    await shot(page, `all-mix-together-${label}.png`);

    await page.click("#all-group-btn");
    await page.click('#all-group-menu [data-group="area"]');
    await page.waitForFunction(() => window.__lh.api.allGroupBy() === "area");
    await page.waitForTimeout(120);
    const area = await page.evaluate(function () {
      return Array.from(document.querySelectorAll("[data-area]")).map(function (s) { return s.getAttribute("data-area"); });
    });
    if (!area.includes("Produce") || !area.includes("Dairy & Eggs") || !area.includes("Cleaning") && !area.includes("Paper & Plastic")) {
      fail(label + " store areas", JSON.stringify(area));
    }

    await page.click("#all-group-btn");
    await page.click('#all-group-menu [data-group="list"]');
    await page.waitForFunction(() => window.__lh.api.allGroupBy() === "list");
    await page.waitForTimeout(80);

    await page.click('.all-item[data-id="i5"] .all-expand');
    await page.waitForSelector('.all-item[data-id="i5"] .item-expand-panel', { timeout: 4000 });
    const expanded = await page.evaluate(function () {
      var panel = document.querySelector('.all-item[data-id="i5"] .item-expand-panel');
      var text = panel ? panel.innerText : "";
      return {
        notes: /16GB RAM/.test(text),
        target: /800/.test(text),
        link: !!panel && !!panel.querySelector("a"),
        find: !!panel && !!panel.querySelector('[data-act="findopts"]'),
        move: Array.from(panel.querySelectorAll("[data-move-list]")).map(function (b) { return b.getAttribute("data-move-list"); }),
        del: !!panel && !!panel.querySelector('[data-act="del"]'),
        edit: !!panel && !!panel.querySelector('[data-act="edit"]')
      };
    });
    if (!expanded.notes || !expanded.target || !expanded.link || !expanded.find || !expanded.del || !expanded.edit) {
      fail(label + " expanded details", JSON.stringify(expanded));
    }
    if (!expanded.move.includes("l-needs") || !expanded.move.includes("l-gifts")) {
      fail(label + " move targets", JSON.stringify(expanded.move));
    }
    await shot(page, `all-item-expanded-${label}.png`);

    const addRow = await page.evaluate(function () {
      return {
        chips: Array.from(document.querySelectorAll("#add-to-chips [data-add-list]")).map(function (b) {
          return { id: b.getAttribute("data-add-list"), on: b.classList.contains("on"), name: b.textContent.trim() };
        }),
        hasNew: !!document.getElementById("add-to-new"),
        placeholder: document.getElementById("item-name").placeholder
      };
    });
    if (addRow.chips.map(function (c) { return c.id; }).join(",") !== "l-needs,l-wish,l-gifts" || !addRow.hasNew) {
      fail(label + " add picker lists", JSON.stringify(addRow));
    }

    await page.click('#add-to-chips [data-add-list="l-gifts"]');
    await page.waitForTimeout(80);
    await page.click("#item-name");
    await shot(page, `all-add-picker-${label}.png`);

    await page.click("#plan-btn");
    await page.waitForSelector("#trip-include", { timeout: 4000 });
    await page.click('#trip-stores [data-store="s1"]');
    await page.waitForTimeout(150);
    await shot(page, `all-trip-start-${label}.png`);
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.click('.tab[data-list="l-gifts"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts");
    await page.waitForTimeout(150);
    await shot(page, `gifts-single-list-${label}.png`);
    await page.click('.tab[data-list="all"]');
    await page.waitForFunction(() => window.__lh.api.isAllView());
    await page.waitForTimeout(120);

    await page.fill("#item-name", "Socks");
    await page.click('#add-form button[type="submit"]');
    await page.waitForFunction(function () {
      return Array.from(document.querySelectorAll("#items .item-name")).some(function (s) { return s.textContent.trim() === "Socks"; });
    }, null, { timeout: 4000 });
    const added = await page.evaluate(function () {
      var item = window.__lh.S.items.find(function (i) { return i.name === "Socks"; });
      return {
        list: item && item.list_id,
        inGifts: !!document.querySelector('[data-list-sec="l-gifts"] .item-name') &&
          Array.from(document.querySelectorAll('[data-list-sec="l-gifts"] .item-name')).some(function (s) { return s.textContent.trim() === "Socks"; })
      };
    });
    if (added.list !== "l-gifts" || !added.inGifts) fail(label + " add to Gifts", JSON.stringify(added));

    await page.click('.all-item[data-id="i3"] [data-act="toggle"]');
    await page.waitForFunction(function () {
      return !Array.from(document.querySelectorAll("#items .item-name")).some(function (s) { return s.textContent.trim() === "Eggs"; });
    }, null, { timeout: 4000 });

    await page.click('.all-item[data-id="i6"] .all-expand');
    await page.waitForSelector('.all-item[data-id="i6"] [data-move-list="l-needs"]', { timeout: 4000 });
    await page.click('.all-item[data-id="i6"] [data-move-list="l-needs"]');
    await page.waitForFunction(function () {
      var item = window.__lh.S.items.find(function (i) { return i.id === "i6"; });
      return item && item.list_id === "l-needs";
    }, null, { timeout: 4000 });
    const moved = await page.evaluate(function () {
      var item = window.__lh.S.items.find(function (i) { return i.id === "i6"; });
      var inList = Array.from(document.querySelectorAll('[data-list-sec="l-needs"] .item-name')).some(function (s) { return s.textContent.trim() === "Lego set"; });
      var inGifts = Array.from(document.querySelectorAll('[data-list-sec="l-gifts"] .item-name')).some(function (s) { return s.textContent.trim() === "Lego set"; });
      return { list: item && item.list_id, inList: inList, inGifts: inGifts };
    });
    if (moved.list !== "l-needs" || !moved.inList || moved.inGifts) fail(label + " move Lego to List", JSON.stringify(moved));

    await page.click("#plan-btn");
    await page.waitForSelector("#trip-include", { timeout: 4000 });
    await page.click('#trip-stores [data-store="s1"]');
    await page.waitForTimeout(120);
    const tripAll = await page.evaluate(function () {
      var picks = Array.from(document.querySelectorAll("#trip-include [data-include]")).map(function (b) {
        return { id: b.getAttribute("data-include"), on: b.classList.contains("on"), pressed: b.getAttribute("aria-pressed") };
      });
      var names = Array.from(document.querySelectorAll("#sheet .pick[data-pick] .item-name")).map(function (s) { return s.textContent.trim(); });
      var hint = (document.getElementById("trip-include-hint") || {}).textContent || "";
      var extra = !!document.querySelector(".extra-lists");
      return { picks: picks, names: names, hint: hint, extra: extra };
    });
    if (tripAll.picks.length !== 3 || tripAll.picks.some(function (p) { return !p.on; })) {
      fail(label + " All trip lists preselected", JSON.stringify(tripAll.picks));
    }
    if (!/All included/i.test(tripAll.hint)) fail(label + " All trip hint", tripAll.hint);
    if (tripAll.extra) fail(label + " All trip still has extra-lists", "");
    if (!tripAll.names.includes("Gift wrap") || !tripAll.names.includes("Chicken")) {
      fail(label + " All trip items", JSON.stringify(tripAll.names));
    }

    await page.click('#trip-include [data-include="l-gifts"]');
    await page.waitForTimeout(120);
    const tripMinus = await page.evaluate(function () {
      var giftsOn = document.querySelector('#trip-include [data-include="l-gifts"]').classList.contains("on");
      var names = Array.from(document.querySelectorAll("#sheet .pick[data-pick] .item-name")).map(function (s) { return s.textContent.trim(); });
      return { giftsOn: giftsOn, names: names };
    });
    if (tripMinus.giftsOn) fail(label + " uncheck Gifts", "");
    if (tripMinus.names.includes("Gift wrap") || tripMinus.names.includes("Socks")) {
      fail(label + " excluded Gifts items still listed", JSON.stringify(tripMinus.names));
    }
    if (!tripMinus.names.includes("Chicken")) fail(label + " List items dropped after uncheck", JSON.stringify(tripMinus.names));
    await page.click("#sheet [data-close]");
    await page.waitForTimeout(120);

    await page.click('.tab[data-list="l-gifts"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts");
    await page.waitForTimeout(150);
    const gifts = await page.evaluate(function () {
      var stored = "";
      try { stored = localStorage.getItem("lh-list:hh1"); } catch (e) {}
      return {
        listId: window.__lh.S.listId,
        stored: stored,
        compact: !!document.querySelector("#items .all-item"),
        addTo: !document.getElementById("add-to-row").classList.contains("hidden"),
        names: Array.from(document.querySelectorAll("#items .item-name")).map(function (s) { return s.textContent.trim(); }),
        planHidden: document.getElementById("plan-bar").classList.contains("hidden"),
        wish: !!document.querySelector("#items .wish-item")
      };
    });
    if (gifts.listId !== "l-gifts" || gifts.stored !== "l-gifts") fail(label + " gifts restore key", JSON.stringify(gifts));
    if (gifts.compact || gifts.addTo) fail(label + " gifts still in All chrome", JSON.stringify(gifts));
    if (!gifts.names.includes("Gift wrap") || gifts.names.includes("Chicken") || gifts.names.includes("Lego set")) {
      fail(label + " gifts items", JSON.stringify(gifts.names));
    }
    if (!gifts.planHidden || !gifts.wish) fail(label + " gifts wish chrome", JSON.stringify(gifts));

    await page.click('.tab[data-list="l-needs"]');
    await page.waitForFunction(() => window.__lh.S.listId === "l-needs");
    await page.click("#plan-btn");
    await page.waitForSelector("#trip-start", { timeout: 4000 });
    const tripOne = await page.evaluate(function () {
      return {
        include: !!document.getElementById("trip-include"),
        extra: !!document.querySelector(".extra-lists"),
        names: Array.from(document.querySelectorAll("#sheet .pick[data-pick] .item-name")).map(function (s) { return s.textContent.trim(); })
      };
    });
    if (tripOne.include) fail(label + " single-list trip has All include strip", "");
    if (!tripOne.extra) fail(label + " single-list trip missing extra lists", "");
    if (tripOne.names.includes("Gift wrap") || tripOne.names.includes("New PC")) {
      fail(label + " single-list trip pulled other lists", JSON.stringify(tripOne.names));
    }
    await page.click("#sheet [data-close]");

    await page.click('.tab[data-list="all"]');
    await page.waitForFunction(() => window.__lh.api.isAllView());
    await page.goto("http://127.0.0.1:4177/?list=all", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await page.waitForTimeout(200);
    const restored = await page.evaluate(function () {
      var stored = "";
      try { stored = localStorage.getItem("lh-list:hh1"); } catch (e) {}
      return { listId: window.__lh.S.listId, stored: stored, all: window.__lh.api.isAllView() };
    });
    if (!restored.all || restored.listId !== "all") fail(label + " ?list=all restore", JSON.stringify(restored));

    await page.close();
  }

  const restorePage = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await restorePage.addInitScript(function () {
    try {
      localStorage.setItem("sb-example-auth-token", "1");
      localStorage.setItem("lh-list:hh1", "all");
      localStorage.setItem("lh-all-group:hh1", "mix");
    } catch (e) {}
  });
  await restorePage.goto("http://127.0.0.1:4177/", { waitUntil: "domcontentloaded" });
  await waitApp(restorePage);
  await restorePage.waitForTimeout(250);
  const fromStore = await restorePage.evaluate(function () {
    return {
      all: window.__lh.api.isAllView(),
      group: window.__lh.api.allGroupBy(),
      sections: document.querySelectorAll("[data-list-sec]").length
    };
  });
  if (!fromStore.all) fail("localStorage restore All", JSON.stringify(fromStore));
  if (fromStore.group !== "mix" || fromStore.sections !== 0) fail("localStorage restore mix", JSON.stringify(fromStore));
  await restorePage.close();
} finally {
  await browser.close();
  server.close();
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
if (!paths.length) {
  console.error("no screenshots written");
  process.exit(1);
}
console.log("all lists ui ok");
console.log(paths.join("\n"));
