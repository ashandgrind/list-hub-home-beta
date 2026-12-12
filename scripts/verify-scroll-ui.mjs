// Headless Chromium check: interacting with items near the bottom of a long
// list must not jump the viewport (or trip sheet) back to the top.
// Mock auth; never talks to production Supabase.
// Run: node scripts/verify-scroll-ui.mjs
import { createServer } from "node:http";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const groceryNames = [
  "Shredded lettuce", "Bananas", "Chicken", "Ground beef", "Eggs", "Cottage cheese",
  "Coffee", "Oikos yogurt", "Tide pods", "Toilet paper", "Paper towels", "Ibuprofen",
  "Shampoo", "Cat litter", "HDMI cable", "Socks", "Protein bars", "Fruity Pebbles",
  "Diapers", "Motor oil", "New batteries", "Olive oil", "Rice", "Black beans",
  "Salsa", "Tortillas", "Cheddar", "Butter", "Milk", "Orange juice", "Frozen peas",
  "Ice cream", "Dish soap", "Trash bags", "Paper plates", "Napkins", "Garlic",
  "Onions", "Carrots", "Spinach"
];
const wishNames = [
  "New PC", "Camping chair", "Noise cancelling headphones", "Cast iron skillet",
  "Stand mixer", "Garden hose", "Tool chest", "Air fryer", "Robot vacuum",
  "Kindle", "Bike lights", "Hiking boots", "Wool blanket", "Desk lamp",
  "Monitor arm", "Mechanical keyboard", "Webcam", "Luggage set"
];
const giftNames = [
  "Lego set", "Gift wrap", "Board game", "Coffee mug", "Candle", "Photo frame",
  "Cookbook", "Scarf", "Puzzle", "Plant pot", "Wine glasses", "Throw pillow",
  "Journal", "Tote bag", "Socks gift", "Hot cocoa mix", "Ornament", "Gift card holder"
];

function item(id, listId, name, extra) {
  return Object.assign({
    id: id,
    list_id: listId,
    name: name,
    qty: null,
    status: "needed",
    created_by: "Chris",
    category: "Food",
    category_source: "local",
    created_at: "2026-12-01T10:00:00Z"
  }, extra || {});
}

const grocery = groceryNames.map((name, i) => item("g" + i, "l-needs", name, {
  created_at: "2026-12-01T10:" + String(i).padStart(2, "0") + ":00Z"
}));
const wishes = wishNames.map((name, i) => item("w" + i, "l-wish", name, {
  category: "Electronics",
  created_at: "2026-12-02T10:" + String(i).padStart(2, "0") + ":00Z",
  notes: i === wishNames.length - 1 ? "Bottom wish notes" : null
}));
const gifts = giftNames.map((name, i) => item("f" + i, "l-gifts", name, {
  category: "Other",
  created_at: "2026-12-03T10:" + String(i).padStart(2, "0") + ":00Z"
}));
const items = grocery.concat(wishes, gifts);
const tripItems = grocery.slice(0, 28).map((it, i) => ({
  id: "ti" + i, item_id: it.id, name: it.name, qty: null, checked: false,
  category: it.category, subsection: ""
}));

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
    items: ${JSON.stringify(items)},
    history: [],
    prefs: [],
    cats: {},
    trips: [{
      id: "t1", store_id: "s1", store_name: "Publix", status: "active", created_by: "Chris",
      items: ${JSON.stringify(tripItems)}
    }]
  };
  function q(table) {
    var inserted = null;
    var pendingUpdate = null;
    var api = {
      select: function () { return api; },
      insert: function (row) {
        inserted = Array.isArray(row) ? row[0] : row;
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

const outDir = process.env.OUT || "/opt/cursor/artifacts/screenshots";
mkdirSync(outDir, { recursive: true });
const failures = [];
function fail(label, why) {
  failures.push(label + ": " + why);
  console.error("FAIL", label, why);
}

async function waitApp(page) {
  await page.waitForFunction(function () {
    var app = document.getElementById("app");
    return app && !app.classList.contains("hidden") && document.querySelector("#items .item, #items .all-item");
  }, null, { timeout: 15000 });
}

async function settle(page) {
  await page.evaluate(function () {
    return new Promise(function (resolve) {
      requestAnimationFrame(function () { requestAnimationFrame(resolve); });
    });
  });
  await page.waitForTimeout(60);
}

async function pageY(page) {
  return page.evaluate(function () {
    var el = document.scrollingElement || document.documentElement;
    return Math.round(el.scrollTop);
  });
}

async function maxY(page) {
  return page.evaluate(function () {
    var el = document.scrollingElement || document.documentElement;
    return Math.round(Math.max(0, el.scrollHeight - el.clientHeight));
  });
}

async function scrollToBottomItem(page, selector) {
  await page.waitForSelector(selector, { timeout: 8000 });
  await page.evaluate(function (sel) {
    var el = document.querySelector(sel);
    var sc = document.scrollingElement || document.documentElement;
    if (el) el.scrollIntoView({ block: "end" });
    sc.scrollTop = Math.max(sc.scrollTop, sc.scrollHeight - sc.clientHeight);
    document.body.scrollTop = sc.scrollTop;
  }, selector);
  await settle(page);
}

async function tap(page, selector) {
  const n = await page.locator(selector).count();
  if (!n) throw new Error("missing " + selector);
  await page.evaluate(function (sel) {
    var el = document.querySelector(sel);
    if (!el) throw new Error("missing " + sel);
    el.click();
  }, selector);
}

function assertKept(label, before, after, max) {
  if (!(before > 120)) {
    fail(label + " setup", "list was not scrolled (y=" + before + " max=" + max + ")");
    return;
  }
  if (after < 80) {
    fail(label, "jumped to top: before=" + before + " after=" + after + " max=" + max);
    return;
  }
  if (Math.abs(after - before) > 320) {
    fail(label, "scroll moved too far: before=" + before + " after=" + after + " max=" + max);
  }
}

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [
    ["phone", { width: 390, height: 844 }],
    ["desktop", { width: 1280, height: 900 }],
  ]) {
    const page = await browser.newPage({
      viewport,
      deviceScaleFactor: label === "phone" ? 2 : 1,
      hasTouch: label === "phone",
      isMobile: label === "phone"
    });
    await page.addInitScript(function () {
      try { localStorage.setItem("sb-example-auth-token", "1"); } catch (e) {}
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("http://127.0.0.1:4178/", { waitUntil: "domcontentloaded" });
    await waitApp(page);
    await settle(page);

    const listMax = await maxY(page);
    if (listMax < 200) fail(label + " grocery list is long enough", "maxY=" + listMax);

    const lastGrocery = `#items .item[data-id="g${grocery.length - 1}"]`;
    await scrollToBottomItem(page, lastGrocery);
    const y0 = await pageY(page);
    const max0 = await maxY(page);
    await tap(page, `${lastGrocery} [data-act="toggle"]`);
    await settle(page);
    assertKept(label + " grocery check-off keeps scroll", y0, await pageY(page), max0);

    const lastLeft = `#items .item[data-id="g${grocery.length - 2}"]`;
    await scrollToBottomItem(page, lastLeft);
    const yDel = await pageY(page);
    await tap(page, `${lastLeft} [data-act="del"]`);
    await settle(page);
    assertKept(label + " grocery delete keeps scroll", yDel, await pageY(page), await maxY(page));

    const catTarget = `#items .item[data-id="g${grocery.length - 3}"] [data-act="cat"]`;
    await scrollToBottomItem(page, `#items .item[data-id="g${grocery.length - 3}"]`);
    const yCat = await pageY(page);
    await tap(page, catTarget);
    await page.waitForSelector("#sheet [data-section]", { timeout: 4000 });
    assertKept(label + " grocery category sheet does not jump page", yCat, await pageY(page), await maxY(page));
    await page.locator("#sheet [data-close]").click();
    await settle(page);
    assertKept(label + " grocery category close keeps scroll", yCat, await pageY(page), await maxY(page));

    await page.locator("#trip-banners [data-trip], #plan-btn").first().click();
    await page.waitForSelector("#sheet [data-ti], #trip-start", { timeout: 5000 });
    const tripOpen = await page.locator("#sheet [data-ti]").count();
    if (tripOpen) {
      await page.evaluate(function () {
        var last = document.querySelector("#sheet [data-ti]:last-of-type");
        var body = document.querySelector("#sheet-card .sheet-body") || document.querySelector("#sheet-card");
        if (last) last.scrollIntoView({ block: "end" });
        if (body) body.scrollTop = Math.max(body.scrollTop, body.scrollHeight - body.clientHeight);
      });
      await settle(page);
      const sheetBefore = await page.evaluate(function () {
        var body = document.querySelector("#sheet-card .sheet-body") || document.querySelector("#sheet-card");
        return { y: Math.round(body.scrollTop), max: Math.round(Math.max(0, body.scrollHeight - body.clientHeight)) };
      });
      if (sheetBefore.max < 80) fail(label + " trip sheet is long enough", JSON.stringify(sheetBefore));
      await page.locator("#sheet [data-ti]").last().click();
      await settle(page);
      const sheetAfter = await page.evaluate(function () {
        var body = document.querySelector("#sheet-card .sheet-body") || document.querySelector("#sheet-card");
        return Math.round(body.scrollTop);
      });
      if (sheetBefore.y > 80 && sheetAfter < 40) {
        fail(label + " trip check keeps sheet scroll", "before=" + sheetBefore.y + " after=" + sheetAfter);
      }
      await page.screenshot({ path: join(outDir, `scroll-trip-${label}.png`), animations: "disabled" });
    } else {
      fail(label + " trip sheet opened", "no [data-ti] rows");
    }
    await page.locator("#sheet [data-close]").click();
    await settle(page);

    await page.click('.tab[data-list="l-wish"]');
    await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-wish");
    await settle(page);
    const wishYAfterSwitch = await pageY(page);
    if (wishYAfterSwitch > 80) fail(label + " switching lists resets to top", "y=" + wishYAfterSwitch);

    const lastWish = `#items .item[data-id="w${wishes.length - 1}"]`;
    await scrollToBottomItem(page, lastWish);
    const yWish = await pageY(page);
    await tap(page, `${lastWish} [data-act="toggle"]`);
    await settle(page);
    assertKept(label + " wishlist check-off keeps scroll", yWish, await pageY(page), await maxY(page));

    const lastWishOpen = `#items .item[data-id="w${wishes.length - 2}"]`;
    await scrollToBottomItem(page, lastWishOpen);
    const yWishOpen = await pageY(page);
    await tap(page, `${lastWishOpen} [data-act="findopts"]`);
    await page.waitForSelector("#sheet [data-close], #sheet .modal-top", { timeout: 4000 });
    assertKept(label + " wishlist find-options does not jump page", yWishOpen, await pageY(page), await maxY(page));
    await page.locator("#sheet [data-close]").click();
    await settle(page);

    await page.click('.tab[data-list="l-gifts"]');
    await page.waitForFunction(() => window.__lh.S.listId === "l-gifts");
    await settle(page);
    const lastGift = `#items .item[data-id="f${gifts.length - 1}"]`;
    await scrollToBottomItem(page, lastGift);
    const yGift = await pageY(page);
    await tap(page, `${lastGift} [data-act="toggle"]`);
    await settle(page);
    assertKept(label + " custom list check-off keeps scroll", yGift, await pageY(page), await maxY(page));

    await page.click('.tab[data-list="all"]');
    await page.waitForFunction(() => window.__lh.api && window.__lh.api.isAllView && window.__lh.api.isAllView());
    await settle(page);
    const lastAll = `#items .all-item[data-id="f${gifts.length - 2}"]`;
    await scrollToBottomItem(page, lastAll);
    const yAll = await pageY(page);
    await tap(page, `${lastAll} [data-act="expand"]`);
    await page.waitForSelector(`${lastAll} .item-expand-panel`, { timeout: 4000 });
    await settle(page);
    assertKept(label + " All expand keeps scroll", yAll, await pageY(page), await maxY(page));

    const lastAllToggle = `#items .all-item[data-id="f${gifts.length - 3}"]`;
    await scrollToBottomItem(page, lastAllToggle);
    const yAllTog = await pageY(page);
    await tap(page, `${lastAllToggle} [data-act="toggle"]`);
    await settle(page);
    assertKept(label + " All check-off keeps scroll", yAllTog, await pageY(page), await maxY(page));

    await page.click("#all-group-btn");
    await page.click('#all-group-menu [data-group="mix"]');
    await page.waitForFunction(() => window.__lh.api.allGroupBy() === "mix");
    await settle(page);
    const mixItems = await page.locator("#items .all-item").count();
    if (mixItems < 20) fail(label + " mix has enough items", "count=" + mixItems);
    const lastMixId = await page.evaluate(function () {
      var nodes = document.querySelectorAll("#items .all-item");
      return nodes[nodes.length - 1] && nodes[nodes.length - 1].getAttribute("data-id");
    });
    const lastMix = `#items .all-item[data-id="${lastMixId}"]`;
    await scrollToBottomItem(page, lastMix);
    const yMix = await pageY(page);
    await tap(page, `${lastMix} [data-act="expand"]`);
    await settle(page);
    assertKept(label + " All mix expand keeps scroll", yMix, await pageY(page), await maxY(page));

    await page.screenshot({ path: join(outDir, `scroll-all-mix-${label}.png`), animations: "disabled" });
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
console.log("scroll ui ok");
