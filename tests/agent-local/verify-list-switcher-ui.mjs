// Fixture-driven screenshots of the list switcher. Serves the real app with a
// mock config and injected household state. Never talks to production Supabase.
// Run: node tests/agent-local/verify-list-switcher-ui.mjs
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function loadChromium() {
  try {
    const m = await import("playwright");
    return m.chromium || (m.default && m.default.chromium);
  } catch (e) {
    const fallback = "/tmp/pw/node_modules/playwright-core/index.js";
    if (!existsSync(fallback)) throw e;
    const m = await import(pathToFileURL(fallback).href);
    return m.chromium || (m.default && m.default.chromium);
  }
}
const chromium = await loadChromium();
const chromePath = ["/usr/local/bin/google-chrome", "/usr/bin/google-chrome-stable"].find((p) => existsSync(p));

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const OUT = process.env.OUT || (existsSync("/opt/cursor/artifacts")
  ? "/opt/cursor/artifacts/screenshots"
  : join(here, "out"));
mkdirSync(OUT, { recursive: true });

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};
const site = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/") url = "/index.html";
  if (url === "/config.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end('window.LH_CONFIG = { supabaseUrl: "http://127.0.0.1:9", supabaseAnonKey: "local" };\n');
    return;
  }
  const file = join(repo, url.replace(/^\/+/, ""));
  if (!existsSync(file) || !file.startsWith(repo)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => site.listen(4196, "127.0.0.1", r));
const APP = "http://127.0.0.1:4196/";

const results = [];
const record = (name, ok, why = "") => results.push([name, ok ? "PASS" : "FAIL", ok ? "" : why]);

const HOME = "area-home";
const LIST = "list-list";
const WISH = "list-wish";
const GIFTS = "list-gifts";

function threeLists() {
  return [
    { id: LIST, slug: "list", name: "List", kind: "needs", status: "open", area_id: HOME, created_at: "2026-01-01T00:00:00Z" },
    { id: WISH, slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: HOME, created_at: "2026-01-01T00:00:01Z" },
    { id: GIFTS, slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: HOME, created_at: "2026-06-01T00:00:00Z" },
  ];
}

function eightLists() {
  const extra = ["Costco", "Party", "Hardware", "Kids", "Vacation"];
  return threeLists().concat(extra.map((name, i) => ({
    id: "list-extra-" + i,
    slug: name.toLowerCase(),
    name,
    kind: i % 2 ? "wish" : "needs",
    status: "open",
    area_id: HOME,
    created_at: "2026-07-0" + (i + 1) + "T00:00:00Z",
  })));
}

function itemsFor(lists) {
  const gifts = [
    "LEGO orchid", "Wool socks", "Pour-over kettle", "Board game", "Trail shoes",
    "Sketchbook", "Espresso cups", "Plant stand", "Noise-cancelling headphones",
    "Cast-iron pan", "Puzzle"
  ];
  const rows = [
    { id: "i-milk", list_id: LIST, name: "Milk", status: "needed", category: "Food", subsection: "Dairy & Eggs" },
    { id: "i-eggs", list_id: LIST, name: "Eggs", status: "needed", category: "Food", subsection: "Dairy & Eggs" },
    { id: "i-bananas", list_id: LIST, name: "Bananas", status: "needed", category: "Food", subsection: "Produce" },
    { id: "i-tent", list_id: WISH, name: "Tent", status: "needed", category: "Outdoor & Sports" },
    { id: "i-pc", list_id: WISH, name: "New PC", status: "needed", category: "Electronics", subsection: "Computers" },
  ];
  gifts.forEach((name, i) => {
    rows.push({ id: "i-gift-" + i, list_id: GIFTS, name, status: "needed", category: "Other" });
  });
  lists.filter((l) => l.id.startsWith("list-extra-")).forEach((l, i) => {
    rows.push({ id: "i-extra-" + i, list_id: l.id, name: l.name + " item", status: "needed", category: "Other" });
  });
  return rows;
}

async function showApp(page, { lists, select }) {
  await page.waitForFunction(() => window.__lh && window.__lh.api && window.__lh.S, null, { timeout: 15000 });
  await page.evaluate(({ lists, items, area, select, HOME, member }) => {
    document.documentElement.className = "";
    const splash = document.getElementById("splash");
    const gate = document.getElementById("gate");
    const app = document.getElementById("app");
    splash && splash.classList.add("hidden");
    gate && gate.classList.add("hidden");
    app && app.classList.remove("hidden");
    const S = window.__lh.S;
    S.view = "app";
    S.member = member;
    S.displayName = "Chris";
    S.who = "chris";
    S.groupName = "Home";
    S.householdName = "Home";
    S.areas = [{ id: HOME, name: "Home", slug: "home", sort_order: 0 }];
    S.activeAreaId = HOME;
    S.lists = lists;
    S.items = items;
    S.stores = [{ id: "st-publix", name: "Publix", slug: "publix" }];
    S.trips = [];
    S.history = [];
    S.prefs = [];
    S.cats = {};
    S.subcats = {};
    S.groups = [{ id: member.group_id, name: "Home", active: true }];
    S.households = S.groups;
    S.pending = null;
    if (select) window.__lh.api.selectList(select);
    else window.__lh.api.render();
  }, {
    lists,
    items: itemsFor(lists),
    area: HOME,
    select,
    HOME,
    member: { group_id: "group-home", household_id: "group-home", display_name: "Chris", role: "owner" },
  });
  await page.waitForSelector("#list-tabs .tab", { timeout: 5000 });
}

async function shot(page, name) {
  const path = join(OUT, name);
  await page.screenshot({ path, animations: "disabled" });
  return path;
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME || chromePath,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  async function contextFor(viewport, scale) {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: scale,
      isMobile: viewport.width < 500,
      hasTouch: viewport.width < 500,
    });
    await context.addInitScript(() => {
      window.supabase = {
        createClient() {
          return {
            auth: {
              getSession: async () => ({ data: { session: null }, error: null }),
              onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
            },
            rpc: async () => ({ data: null, error: null }),
            from() {
              const chain = {
                insert() { return chain; },
                update() { return chain; },
                delete() { return chain; },
                select() { return chain; },
                eq() { return chain; },
                in() { return chain; },
                upsert() { return chain; },
                then: (ok) => Promise.resolve({ data: null, error: null }).then(ok),
                single: async () => ({ data: null, error: null }),
              };
              return chain;
            },
          };
        },
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    return { context, page };
  }

  {
    const { context, page } = await contextFor({ width: 390, height: 844 }, 3);
    await page.goto(APP, { waitUntil: "domcontentloaded" });
    await showApp(page, { lists: threeLists(), select: LIST });
    const tabs = await page.locator("#list-tabs .tab").allTextContents();
    const tabJoined = tabs.map((t) => t.replace(/\s+/g, " ").trim()).join(" | ");
    record("phone: List, Wishlist, and Gifts all show", /List/.test(tabJoined) && /Wishlist/.test(tabJoined) && /Gifts/.test(tabJoined) && !/\.\.\./.test(tabJoined), tabJoined);
    record("phone: grocery List is selected", /active/.test(await page.locator('#list-tabs [data-list="list-list"]').getAttribute("class") || ""), "");
    record("phone: grocery features (trip bar, add item)", !(await page.locator("#plan-bar").getAttribute("class") || "").includes("hidden") && /Add item/.test(await page.locator("#item-name").getAttribute("placeholder") || ""), "");
    await shot(page, "phone-switcher-list-grocery.png");

    await page.locator('#list-tabs [data-list="list-gifts"]').click();
    await page.waitForFunction(() => document.querySelector("#item-name") && /Gifts/.test(document.querySelector("#item-name").placeholder));
    record("phone: Gifts selected is wish behavior", (await page.locator("#plan-bar").getAttribute("class") || "").includes("hidden") && /Add to Gifts/.test(await page.locator("#item-name").getAttribute("placeholder") || ""), await page.locator("#item-name").getAttribute("placeholder"));
    const giftCount = await page.locator("#items .item").count();
    record("phone: Gifts shows its own items", giftCount >= 11, `items=${giftCount}`);
    await shot(page, "phone-switcher-gifts-wish.png");

    await page.locator('#list-tabs [data-list="list-wish"]').click();
    await page.waitForFunction(() => /Wishlist/.test(document.querySelector("#item-name").placeholder));
    await shot(page, "phone-switcher-wishlist.png");

    await page.locator("#list-new-btn").click();
    await page.locator("#create-list-name").waitFor();
    record("phone: create-list sheet has name + grocery/wishlist type", await page.locator("#create-list-name").count() === 1 && await page.locator("[data-create-kind=needs]").count() === 1 && await page.locator("[data-create-kind=wish]").count() === 1, "");
    await shot(page, "phone-create-list.png");
    await page.locator("#sheet [data-close]").first().click();

    await page.locator('#list-tabs [data-list="list-gifts"]').click();
    await page.locator("#list-menu-btn").click();
    await page.locator("#switcher-rename-btn").waitFor();
    record("phone: rename/archive actions on the current list", await page.locator("#switcher-rename-btn").count() === 1 && await page.locator("#switcher-archive-btn").count() === 1, "");
    await shot(page, "phone-list-menu-rename-archive.png");
    await page.locator("#switcher-rename-btn").click();
    await page.locator("#rename-list-name").waitFor();
    await shot(page, "phone-rename-list.png");
    await page.locator("#sheet [data-close]").first().click();
    await page.locator("#list-menu-btn").click();
    await page.locator("#switcher-archive-btn").click();
    await page.locator("#archive-list-go").waitFor();
    await shot(page, "phone-archive-list.png");
    await context.close();
  }

  {
    const { context, page } = await contextFor({ width: 390, height: 844 }, 3);
    await page.goto(APP, { waitUntil: "domcontentloaded" });
    await showApp(page, { lists: eightLists(), select: LIST });
    const n = await page.locator("#list-tabs .tab").count();
    record("phone: eight-list switcher renders every open list", n === 8, `tabs=${n}`);
    await shot(page, "phone-switcher-eight-lists.png");
    await page.locator('#list-tabs [data-list="list-gifts"]').click();
    await page.waitForFunction(() => /Gifts/.test(document.querySelector("#item-name").placeholder));
    await shot(page, "phone-switcher-eight-lists-gifts.png");
    await page.locator("#list-menu-btn").click();
    await page.locator("#sheet .list-pick").first().waitFor();
    const pickCount = await page.locator("#sheet .list-pick").count();
    record("phone: eight-list sheet lists every open list", pickCount === 8, `picks=${pickCount}`);
    await shot(page, "phone-switcher-eight-lists-sheet.png");
    await context.close();
  }

  {
    const { context, page } = await contextFor({ width: 1280, height: 800 }, 2);
    await page.goto(APP, { waitUntil: "domcontentloaded" });
    await showApp(page, { lists: threeLists(), select: LIST });
    await shot(page, "desktop-switcher-list-grocery.png");
    await page.locator('#list-tabs [data-list="list-gifts"]').click();
    await page.waitForFunction(() => /Gifts/.test(document.querySelector("#item-name").placeholder));
    await shot(page, "desktop-switcher-gifts-wish.png");
    await page.locator("#list-new-btn").click();
    await page.locator("#create-list-name").waitFor();
    await shot(page, "desktop-create-list.png");
    await page.locator("#sheet [data-close]").first().click();
    await page.locator("#list-menu-btn").click();
    await page.locator("#switcher-rename-btn").waitFor();
    await shot(page, "desktop-list-menu-rename-archive.png");
    await context.close();
  }

  {
    const { context, page } = await contextFor({ width: 1280, height: 800 }, 2);
    await page.goto(APP, { waitUntil: "domcontentloaded" });
    await showApp(page, { lists: eightLists(), select: LIST });
    await shot(page, "desktop-switcher-eight-lists.png");
    await context.close();
  }

  {
    const { context, page } = await contextFor({ width: 390, height: 844 }, 3);
    await page.goto(APP + "?list=gifts", { waitUntil: "domcontentloaded" });
    await showApp(page, { lists: threeLists(), select: null });
    const picked = await page.evaluate(() => window.__lh.api.currentList() && window.__lh.api.currentList().slug);
    record("deep link ?list=gifts selects Gifts", picked === "gifts" || await page.locator('#list-tabs [data-list="list-gifts"].active').count() === 1, `picked=${picked}`);
    await context.close();
  }
} catch (err) {
  record("verify-list-switcher-ui threw", false, String(err && err.message || err).slice(0, 240));
} finally {
  await browser.close();
  site.close();
}

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`screenshots -> ${OUT}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
