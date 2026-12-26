// Playwright mobile layout: All mode must not overflow the phone viewport,
// header/switcher/add/rows share the same width, and list badges ellipsize
// instead of clipping. Group-by-list omits the redundant row pill.
// Never talks to production Supabase.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const houseItems = [
  "Milk", "Eggs", "Shredded lettuce", "Paper towels", "Coffee", "Chicken",
  "Tide pods", "Bananas", "Cottage cheese", "Toilet paper", "Olive oil",
  "Extra long grocery name that should ellipsis on a phone row"
];
const houseRows = houseItems.map((name, i) => ({
  id: "h" + i,
  list_id: "l-house",
  name,
  qty: i === 1 ? "1 dozen" : (i === 5 ? "2 lb" : null),
  status: "needed",
  created_by: "Chris",
  category: "Food",
  category_source: "local",
  created_at: "2026-12-0" + String((i % 9) + 1) + "T10:" + String(i).padStart(2, "0") + ":00Z"
}));

const mock = `<script>
window.LH_CONFIG = { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
(function () {
  var SESSION = { access_token: "test-token", user: { id: "u1", email: "christian@cruxibl.com" } };
  var shared = { id: "hh1", name: "Pollock Home", role: "owner", active: true, is_personal: false };
  var personal = { id: "hh-chris", name: "Personal", role: "owner", active: false, is_personal: true };
  var BOOT = {
    member: { group_id: "hh1", household_id: "hh1", email: "christian@cruxibl.com", display_name: "Chris", role: "owner", user_id: "u1", personal_group_id: "hh-chris" },
    group: shared,
    household: shared,
    groups: [shared, personal],
    households: [shared, personal],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0, group_id: "hh1" }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null, group_id: "hh1" }],
    lists: [
      { id: "l-house", slug: "list", name: "Pollock House List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z", visibility: "group", builtin: true, group_id: "hh1", group_name: "Pollock Home", is_personal: false },
      { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z", visibility: "group", builtin: true, group_id: "hh1", group_name: "Pollock Home", is_personal: false },
      { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: null, created_at: "2026-12-01T00:00:00Z", visibility: "group", builtin: false, created_by: "u1", group_id: "hh-chris", group_name: "Personal", is_personal: true }
    ],
    items: ${JSON.stringify(houseRows)}.concat([
      { id: "w1", list_id: "l-wish", name: "New PC", qty: null, status: "needed", created_by: "Chris", category: "Electronics", category_source: "ai", target_price: 800, created_at: "2026-12-10T10:00:00Z" },
      { id: "w2", list_id: "l-wish", name: "Traeger Woodbridge elite", qty: null, status: "needed", created_by: "Chris", category: "Household", category_source: "user", created_at: "2026-12-09T10:00:00Z" },
      { id: "g1", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", created_by: "Chris", category: "Other", category_source: "local", created_at: "2026-12-11T10:00:00Z" },
      { id: "g2", list_id: "l-gifts", name: "Gift wrap", qty: "1 roll", status: "needed", created_by: "Chris", category: "Household", category_source: "local", created_at: "2026-12-05T10:00:00Z" }
    ]),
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
      order: function () { return api; },
      limit: function () { return api; },
      single: function () { return Promise.resolve({ data: inserted, error: null }); },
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
        rpc: function (name) {
          if (name === "lh_bootstrap") return Promise.resolve({ data: BOOT, error: null });
          if (name === "lh_self_serve_signup") return Promise.resolve({ data: false, error: null });
          if (name === "lh_list_invites") return Promise.resolve({ data: [], error: null });
          if (name === "lh_is_admin") return Promise.resolve({ data: false, error: null });
          if (name === "lh_list_embed_tokens") return Promise.resolve({ data: [], error: null });
          if (name === "lh_list_agent_tokens") return Promise.resolve({ data: [], error: null });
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
writeFileSync("/tmp/lh-all-mobile-layout-ui.html", index);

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
await new Promise((r) => server.listen(4180, "127.0.0.1", r));

const outDir = process.env.OUT || "/opt/cursor/artifacts/screenshots";
mkdirSync(outDir, { recursive: true });
const paths = [];
const failures = [];

function fail(label, why) {
  failures.push(label + ": " + why);
  console.error("FAIL", label, why);
}

function near(a, b, tol) {
  return Math.abs(a - b) <= (tol == null ? 2 : tol);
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

async function layoutOf(page) {
  return page.evaluate(function () {
    function box(el) {
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return { w: r.width, left: r.left, right: r.right, overflow: el.scrollWidth > el.clientWidth + 1 };
    }
    var vw = window.innerWidth;
    var sw = document.documentElement.scrollWidth;
    var bodySw = document.body.scrollWidth;
    var header = document.querySelector(".top");
    var switcher = document.querySelector(".list-switcher");
    var chips = document.getElementById("space-bar");
    var add = document.querySelector(".add-form");
    var items = document.getElementById("items");
    var app = document.querySelector(".app");
    var rows = Array.from(document.querySelectorAll("#items .item"));
    var tags = Array.from(document.querySelectorAll("#items .all-item .list-tag"));
    var sections = Array.from(document.querySelectorAll("[data-list-sec] .list-sec-name, [data-list-sec] .group-title")).map(function (el) {
      return el.textContent.replace(/\s+/g, " ").trim();
    });
    var rowInfo = rows.map(function (row) {
      var r = row.getBoundingClientRect();
      var parent = (items || row.parentElement).getBoundingClientRect();
      var badges = Array.from(row.querySelectorAll(".list-tag")).map(function (t) {
        var tr = t.getBoundingClientRect();
        var name = t.querySelector(".list-tag-name");
        var cs = getComputedStyle(t);
        var ncs = name ? getComputedStyle(name) : null;
        return {
          text: (name ? name.textContent : t.textContent).replace(/\s+/g, " ").trim(),
          w: tr.width,
          right: tr.right,
          overflowsRow: tr.right > r.right + 1 || tr.left < r.left - 1,
          overflowsItems: tr.right > parent.right + 1,
          overflow: cs.overflowX || cs.overflow,
          textOverflow: ncs ? ncs.textOverflow : cs.textOverflow,
          whiteSpace: ncs ? ncs.whiteSpace : cs.whiteSpace,
          minWidth: ncs ? ncs.minWidth : cs.minWidth,
          scroll: name ? name.scrollWidth : t.scrollWidth,
          client: name ? name.clientWidth : t.clientWidth
        };
      });
      return { w: r.width, left: r.left, right: r.right, overflowsPage: r.right > vw + 1, badges: badges };
    });
    return {
      vw: vw,
      sw: sw,
      bodySw: bodySw,
      app: box(app),
      header: box(header),
      switcher: box(switcher),
      chips: box(chips),
      add: box(add),
      items: box(items),
      rows: rowInfo,
      tagCount: tags.length,
      tagTexts: tags.map(function (t) { return t.textContent.replace(/\s+/g, " ").trim(); }),
      sections: sections,
      spaces: Array.from(document.querySelectorAll("#space-bar .chip-btn")).map(function (b) { return b.textContent.trim(); }),
      groupBtn: ((document.getElementById("all-group-btn") || {}).textContent || "").replace(/\s+/g, " ").trim()
    };
  });
}

function assertLayout(label, lay, opts) {
  opts = opts || {};
  if (lay.sw > lay.vw) fail(label + " page overflow", lay.sw + ">" + lay.vw);
  if (lay.bodySw > lay.vw) fail(label + " body overflow", lay.bodySw + ">" + lay.vw);
  const blocks = [
    ["header", lay.header],
    ["switcher", lay.switcher],
    ["add", lay.add],
    ["items", lay.items]
  ];
  if (lay.chips && lay.chips.w > 0 && lay.spaces && lay.spaces.length) blocks.push(["chips", lay.chips]);
  const ref = lay.header;
  if (!ref) {
    fail(label + " missing header", "");
    return;
  }
  for (const [name, box] of blocks) {
    if (!box) {
      fail(label + " missing " + name, "");
      continue;
    }
    if (!near(box.w, ref.w)) fail(label + " " + name + " width", box.w + " vs header " + ref.w);
    if (!near(box.left, ref.left)) fail(label + " " + name + " left", box.left + " vs header " + ref.left);
    if (!near(box.right, ref.right)) fail(label + " " + name + " right", box.right + " vs header " + ref.right);
  }
  if (!lay.rows.length) fail(label + " no rows", "");
  for (let i = 0; i < lay.rows.length; i++) {
    const row = lay.rows[i];
    if (!near(row.w, ref.w)) fail(label + " row[" + i + "] width", row.w + " vs header " + ref.w);
    if (!near(row.left, ref.left)) fail(label + " row[" + i + "] left", row.left + " vs header " + ref.left);
    if (row.overflowsPage) fail(label + " row[" + i + "] past viewport", row.right + ">" + lay.vw);
    for (const badge of row.badges) {
      if (badge.overflowsRow) fail(label + " badge overflows row[" + i + "]", JSON.stringify(badge));
      if (badge.overflowsItems) fail(label + " badge overflows items[" + i + "]", JSON.stringify(badge));
      if (opts.expectTags) {
        if (!/hidden|clip/.test(badge.overflow)) fail(label + " badge overflow css", badge.overflow);
        if (badge.textOverflow !== "ellipsis") fail(label + " badge missing ellipsis", JSON.stringify(badge));
        if (badge.whiteSpace !== "nowrap") fail(label + " badge wrap", badge.whiteSpace);
        if (badge.minWidth !== "0px") fail(label + " badge min-width", badge.minWidth);
      }
    }
  }
  if (opts.expectTags && lay.tagCount < 1) fail(label + " expected list tags", String(lay.tagCount));
  if (opts.expectNoTags && lay.tagCount !== 0) fail(label + " unexpected list tags", JSON.stringify(lay.tagTexts));
}

const viewports = [
  ["phone-390", { width: 390, height: 844 }],
  ["phone-375", { width: 375, height: 812 }]
];

const browser = await chromium.launch();
try {
  for (const [label, viewport] of viewports) {
    const page = await browser.newPage({
      viewport,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true
    });
    await page.addInitScript(function () {
      try {
        localStorage.setItem("sb-example-auth-token", "1");
        localStorage.setItem("lh-list:hh1", "all");
        localStorage.setItem("lh-all-group:hh1", "list");
      } catch (e) {}
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("http://127.0.0.1:4180/?list=all", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await page.waitForFunction(() => window.__lh && window.__lh.api && window.__lh.api.isAllView && window.__lh.api.isAllView());
    await page.waitForTimeout(250);

    const grouped = await layoutOf(page);
    if (!grouped.spaces.includes("All") || !grouped.spaces.includes("Pollock Home") || !grouped.spaces.includes("Personal")) {
      fail(label + " space chips", JSON.stringify(grouped.spaces));
    }
    if (!/Group by list/i.test(grouped.groupBtn)) fail(label + " group label", grouped.groupBtn);
    if (!grouped.sections.some((s) => /Pollock House List/.test(s))) {
      fail(label + " missing house section", JSON.stringify(grouped.sections));
    }
    if (!grouped.sections.some((s) => /Wishlist/.test(s)) || !grouped.sections.some((s) => /Gifts/.test(s))) {
      fail(label + " missing wish/gifts sections", JSON.stringify(grouped.sections));
    }
    assertLayout(label + " group-by-list", grouped, { expectNoTags: true });
    if (label === "phone-390") await shot(page, "all-mobile-group-by-list-390.png");

    await page.click("#all-group-btn");
    await page.waitForSelector("#all-group-menu:not(.hidden)", { timeout: 4000 });
    await page.click('#all-group-menu [data-group="mix"]');
    await page.waitForFunction(() => window.__lh.api.allGroupBy() === "mix");
    await page.waitForTimeout(180);

    const mix = await layoutOf(page);
    if (mix.sections.length) fail(label + " mix still grouped", JSON.stringify(mix.sections));
    if (!mix.tagTexts.includes("Pollock House List") || !mix.tagTexts.includes("Wishlist") || !mix.tagTexts.includes("Gifts")) {
      fail(label + " mix tags", JSON.stringify(mix.tagTexts));
    }
    assertLayout(label + " mix", mix, { expectTags: true });
    if (label === "phone-390") await shot(page, "all-mobile-mix-390.png");

    await page.click('.tab[data-list="l-house"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-house");
    await page.waitForTimeout(180);
    const single = await layoutOf(page);
    if (single.tagCount) fail(label + " single-list tags", JSON.stringify(single.tagTexts));
    assertLayout(label + " single-list", single, { expectNoTags: true });

    await page.close();
  }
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
console.log("all mobile layout ui ok");
console.log(paths.join("\n"));
