// Headless Chromium + WebKit: signed-in path must call lh_bootstrap and render.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium, webkit } from "playwright";

const dist = "dist";
let index = readFileSync(join(dist, "index.html"), "utf8");
if (/var C = window\.LHCats|C = window\.LHCats/.test(readFileSync("app.js", "utf8"))) {
  throw new Error("app.js still aliases LHCats as C — that shadows lhBootstrap");
}
if (!/async function lhBootstrap\(/.test(readFileSync("app.js", "utf8"))) {
  throw new Error("app.js is missing async function lhBootstrap");
}
const appSrc = readFileSync("app.js", "utf8");
if (/\b(var|let|const|function) C\b/.test(appSrc)) {
  throw new Error("app.js introduces a top-level C identifier (clashes with lhBootstrap)");
}
if (!/function formatOpenListMarkdown\(/.test(appSrc) || !/function openAgentSettings\(/.test(appSrc)) {
  throw new Error("app.js is missing agent export helpers");
}

const mock = `<script>
window.LH_CONFIG = window.LH_CONFIG || { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
window.LH_BOOT_CALLS = 0;
(function () {
  var SESSION = { access_token: "test-token", user: { id: "u1", email: "christian@cruxibl.com" } };
  var BOOT = {
    member: { group_id: "hh1", household_id: "hh1", email: "christian@cruxibl.com", display_name: "Chris", role: "owner", user_id: "u1" },
    group: { id: "hh1", name: "Test Home" },
    household: { id: "hh1", name: "Test Home" },
    groups: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
    households: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0 }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null }],
    lists: [
      { id: "l-needs", slug: "needs", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z" },
      { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z" },
      { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-12-01T00:00:00Z" }
    ],
    items: [
      { id: "i1", list_id: "l-needs", name: "Shredded lettuce", qty: null, status: "needed", discreet: false, created_by: "Chris", category: "Food", category_source: "local", barcode: null, preferred_store_id: "s1" },
      { id: "i2", list_id: "l-needs", name: "Chicken", qty: "2 lb", status: "needed", discreet: false, created_by: "Chris", category: "Food", category_source: "local", barcode: null, preferred_store_id: "s1" },
      { id: "i3", list_id: "l-needs", name: "Eggs", qty: "1 dozen", status: "needed", discreet: false, created_by: "Chris", category: "Food", category_source: "local", barcode: null, preferred_store_id: "s1" },
      { id: "i4", list_id: "l-needs", name: "Coffee", qty: null, status: "needed", discreet: false, created_by: "Chris", category: "Food", category_source: "local", barcode: null },
      { id: "i5", list_id: "l-wish", name: "New PC", qty: null, status: "needed", discreet: false, created_by: "Chris", category: "Electronics", category_source: "ai", barcode: null },
      { id: "i6", list_id: "l-gifts", name: "Lego set", qty: null, status: "needed", discreet: false, created_by: "Agent", category: "Other", category_source: "local", barcode: null }
    ],
    history: [],
    prefs: [],
    cats: {},
    trips: []
  };
  function q() {
    var api = {
      select: function () { return api; },
      insert: function () { return api; },
      update: function () { return api; },
      upsert: function () { return api; },
      delete: function () { return api; },
      eq: function () { return api; },
      in: function () { return api; },
      order: function () { return api; },
      limit: function () { return api; },
      single: function () { return Promise.resolve({ data: null, error: null }); },
      then: function (a, b) { return Promise.resolve({ data: [], error: null }).then(a, b); }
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
          if (name === "lh_bootstrap") {
            window.LH_BOOT_CALLS++;
            return Promise.resolve({ data: BOOT, error: null });
          }
          if (name === "lh_self_serve_signup") {
            return Promise.resolve({ data: false, error: null });
          }
          if (name === "lh_list_invites") {
            return Promise.resolve({ data: [], error: null });
          }
          if (name === "lh_is_admin") {
            return Promise.resolve({ data: false, error: null });
          }
          if (name === "lh_list_embed_tokens") {
            return Promise.resolve({ data: [], error: null });
          }
          if (name === "lh_list_agent_tokens") {
            return Promise.resolve({ data: window.LH_AGENT_TOKENS || [], error: null });
          }
          if (name === "lh_create_agent_token") {
            var tok = {
              id: "tok1",
              name: (args && args.name) || "Agent",
              token: "lh_testtoken_abcdefghijklmnopqrstuvwxyz012345",
              created_at: "2026-09-28T00:00:00Z",
              created_by: "Chris"
            };
            window.LH_AGENT_TOKENS = [{
              id: tok.id,
              name: tok.name,
              created_at: tok.created_at,
              created_by: tok.created_by,
              last_used_at: null,
              revoked_at: null
            }];
            return Promise.resolve({ data: tok, error: null });
          }
          if (name === "lh_revoke_agent_token") {
            window.LH_AGENT_TOKENS = (window.LH_AGENT_TOKENS || []).filter(function (row) {
              return row.id !== (args && args.id);
            });
            return Promise.resolve({ data: { ok: true, id: args && args.id }, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
        from: function () { return q(); }
      };
    }
  };
})();
</script>`;

index = index
  .replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js[\s\S]*?<\/script>\s*/, "")
  .replace("</head>", mock + "\n</head>");
if (/cdn\.jsdelivr\.net\/npm\/@supabase/.test(index)) throw new Error("failed to strip real supabase CDN from boot-test.html");
writeFileSync(join(dist, "boot-test.html"), index);

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith("/listhub/")) url = url.slice("/listhub".length) || "/";
  if (url === "/") url = "/boot-test.html";
  const file = join(dist, url.replace(/^\/+/, ""));
  if (!existsSync(file)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(4174, resolve));

const outDir = "/opt/cursor/artifacts/screenshots";
mkdirSync(outDir, { recursive: true });
const errors = [];

async function run(browserType, name) {
  const browser = await browserType.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const t = msg.text();
      if (/Failed to preconnect to https:\/\/example\.supabase\.co/i.test(t)) return;
      consoleErrors.push(t);
    }
  });
  await page.addInitScript(function () {
    try {
      localStorage.setItem("sb-example-auth-token", "1");
      localStorage.setItem("sb-127-auth-token", "1");
    } catch (e) {}
  });
  await page.goto("http://127.0.0.1:4174/listhub/boot-test.html", { waitUntil: "domcontentloaded" });
  try {
    await page.waitForFunction(function () {
      var app = document.getElementById("app");
      return app && !app.classList.contains("hidden") && document.querySelector("#items .group");
    }, null, { timeout: 15000 });
  } catch (err) {
    const dump = await page.evaluate(function () {
      var app = document.getElementById("app");
      var gate = document.getElementById("gate");
      var splash = document.getElementById("splash");
      var items = document.getElementById("items");
      return {
        href: location.href,
        boot: window.__lhBoot,
        bootCalls: window.LH_BOOT_CALLS,
        hasLHCats: typeof window.LHCats,
        hasSupabase: !!(window.supabase && window.supabase.createClient),
        lh: window.__lh && { version: window.__lh.version, view: window.__lh.S && window.__lh.S.view, events: window.__lh.events, T: window.__lh.T, err: window.__lh.S && window.__lh.S },
        appHidden: !app || app.classList.contains("hidden"),
        gateHidden: !gate || gate.classList.contains("hidden"),
        splashHidden: !splash || splash.classList.contains("hidden"),
        gateError: (document.getElementById("gate-error") || {}).textContent,
        status: (document.getElementById("status") || {}).textContent,
        itemsHtml: items ? items.innerHTML.slice(0, 400) : null,
        htmlClass: document.documentElement.className
      };
    });
    console.error(name, "dump", JSON.stringify(dump, null, 2));
    throw err;
  }
  const info = await page.evaluate(function () {
    var err = document.getElementById("gate-error");
    var status = document.getElementById("status");
    return {
      bootCalls: window.LH_BOOT_CALLS || 0,
      view: window.__lh && window.__lh.S && window.__lh.S.view,
      who: (document.getElementById("who-line") || {}).textContent || "",
      gateError: err ? err.textContent : "",
      gateHidden: !err || err.classList.contains("hidden"),
      status: status ? status.textContent : "",
      groups: Array.from(document.querySelectorAll("#items .group")).map(function (g) {
        return {
          section: g.getAttribute("data-section"),
          title: (g.querySelector(".group-title") && g.querySelector(".group-title").textContent.trim()) || "",
          subs: Array.from(g.querySelectorAll(".subhead")).map(function (s) { return s.textContent.trim(); }),
          items: Array.from(g.querySelectorAll(".item-name")).map(function (s) { return s.textContent.trim(); })
        };
      }),
      pageErrors: window.__previewErrors || []
    };
  });
  const fail = function (msg) { errors.push(name + ": " + msg); };
  if (consoleErrors.length) fail("console/page errors: " + JSON.stringify(consoleErrors));
  if (info.bootCalls < 1) fail("lh_bootstrap was not called");
  if (info.view !== "app") fail("view is " + info.view + ", expected app");
  if (!/Chris/i.test(info.who)) fail("who-line missing Chris: " + info.who);
  if (info.gateError && !info.gateHidden) fail("gate error visible: " + info.gateError);
  if (/couldn.t load your list|C is not a function/i.test(info.status + info.gateError)) {
    fail("bootstrap error shown: " + info.status + " " + info.gateError);
  }
  const food = info.groups.find(function (g) { return g.section === "Food"; });
  if (!food) fail("Food section missing after bootstrap");
  else {
    if (!food.subs.some(function (s) { return /Produce/i.test(s); })) fail("Produce subhead missing");
    if (!food.items.includes("Eggs") || !food.items.includes("Chicken")) fail("bootstrap items missing");
  }

  const switcher = await page.evaluate(function () {
    var tabs = Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map(function (t) {
      var label = t.querySelector(".tab-name");
      return { name: label ? label.textContent.trim() : (t.childNodes[0] && t.childNodes[0].textContent ? t.childNodes[0].textContent.trim() : t.textContent.trim()), kind: t.getAttribute("data-kind"), id: t.getAttribute("data-list"), active: t.classList.contains("active"), count: (t.querySelector(".n") || {}).textContent || "" };
    });
    return {
      tabs: tabs,
      discreet: !!document.getElementById("item-discreet"),
      more: (document.getElementById("more-toggle") || {}).textContent || "",
      add: !!document.getElementById("list-add-btn"),
      moreBtn: !!document.getElementById("list-more-btn"),
      listId: window.__lh && window.__lh.S && window.__lh.S.listId
    };
  });
  if (switcher.discreet) fail("discreet checkbox still in the add form");
  if (/discreet/i.test(switcher.more)) fail("more-toggle still mentions discreet: " + switcher.more);
  if (!switcher.add || !switcher.moreBtn) fail("list add/more buttons missing");
  const names = switcher.tabs.map(function (t) { return t.name.replace(/\d+$/, "").trim(); });
  if (!names.includes("List") || !names.includes("Wishlist") || !names.includes("Gifts")) fail("switcher missing List/Wishlist/Gifts: " + JSON.stringify(switcher.tabs));
  if (switcher.tabs.length !== 3) fail("expected 3 lists, got " + switcher.tabs.length);
  if (switcher.listId !== "l-needs") fail("default list should be List, got " + switcher.listId);

  await page.click('.tab[data-list="l-gifts"]');
  await page.waitForFunction(function () {
    return window.__lh && window.__lh.S && window.__lh.S.listId === "l-gifts";
  }, null, { timeout: 4000 });
  const giftsView = await page.evaluate(function () {
    return {
      listId: window.__lh.S.listId,
      kind: window.__lh.S.kind,
      names: Array.from(document.querySelectorAll("#items .item-name")).map(function (s) { return s.textContent.trim(); }),
      placeholder: (document.getElementById("item-name") || {}).placeholder || "",
      planHidden: !document.getElementById("plan-bar") || document.getElementById("plan-bar").classList.contains("hidden"),
      wishItem: !!document.querySelector("#items .wish-item")
    };
  });
  if (giftsView.listId !== "l-gifts") fail("Gifts tab did not select Gifts");
  if (giftsView.kind !== "wish") fail("Gifts should use wish behavior, kind=" + giftsView.kind);
  if (!giftsView.names.includes("Lego set")) fail("Gifts items missing: " + JSON.stringify(giftsView.names));
  if (giftsView.names.includes("Eggs") || giftsView.names.includes("New PC")) fail("Gifts view leaked other lists: " + JSON.stringify(giftsView.names));
  if (!giftsView.planHidden) fail("trip bar should hide on a wish list");
  if (!giftsView.wishItem) fail("Gifts items should use wishlist item UI");

  await page.click('.tab[data-list="l-needs"]');
  await page.waitForFunction(function () {
    return window.__lh && window.__lh.S && window.__lh.S.listId === "l-needs";
  }, null, { timeout: 4000 });

  const chrome = await page.evaluate(function () {
    var menu = document.getElementById("menu-btn");
    var exp = document.getElementById("export-ai-btn");
    var plan = document.getElementById("plan-bar");
    var md = window.__lh && window.__lh.api && window.__lh.api.formatOpenListMarkdown
      ? window.__lh.api.formatOpenListMarkdown("needs")
      : "";
    return {
      hasMenu: !!(menu && menu.offsetWidth),
      hasExport: !!(exp && exp.offsetWidth),
      planHidden: !plan || plan.classList.contains("hidden"),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
      markdown: md,
      hasFormat: !!(window.__lh && window.__lh.api && window.__lh.api.formatOpenListMarkdown)
    };
  });
  if (!chrome.hasMenu) fail("Menu button missing or not visible");
  if (chrome.hasExport) fail("Export for AI button should be gone");
  if (chrome.planHidden) fail("plan bar hidden on List tab");
  if (chrome.overflow) fail("horizontal overflow at 390px on list");
  if (!chrome.hasFormat) fail("formatOpenListMarkdown not exported");
  if (!/# List Hub - List/.test(chrome.markdown)) fail("list markdown missing title");
  if (/—|–/.test(chrome.markdown)) fail("list markdown still uses em or en dashes");
  if (!/## Publix/.test(chrome.markdown) || !/## Any store/.test(chrome.markdown)) fail("list markdown not grouped by store: " + chrome.markdown);
  if (!/### Food/.test(chrome.markdown) || !/#### Produce/.test(chrome.markdown)) fail("list markdown not grouped by section: " + chrome.markdown);
  if (!/- \[ \] Chicken - 2 lb/.test(chrome.markdown)) fail("list markdown missing qty line: " + chrome.markdown);

  await page.click("#menu-btn");
  await page.waitForSelector("#agent-token-name", { timeout: 5000 });
  const menu = await page.evaluate(function () {
    var sheet = document.getElementById("sheet");
    var card = document.getElementById("sheet-card");
    return {
      hidden: !sheet || sheet.classList.contains("hidden"),
      text: card ? card.innerText : "",
      overflow: card && card.scrollWidth > card.clientWidth + 8,
      url: (document.getElementById("agent-url") || {}).value || ""
    };
  });
  if (menu.hidden) fail("Menu sheet did not open");
  if (!/AI agents/i.test(menu.text)) fail("Menu missing AI agents section");
  if (!/Instructions for your AI/i.test(menu.text)) fail("Menu missing instructions snippet");
  if (!/Set a password/i.test(menu.text)) fail("narrow menu missing Set a password");
  if (!/lh-agent-api/.test(menu.url)) fail("API base URL missing: " + menu.url);
  if (menu.overflow) fail("AI agents sheet overflows horizontally at 390px");

  const instructions = await page.locator("#agent-instructions").inputValue().catch(() => "");
  if (!instructions) fail("Copy-instructions textarea is empty");
  if (!/GET \/me/.test(instructions)) fail("instructions missing GET /me");
  if (!/GET \/lists/.test(instructions)) fail("instructions missing GET /lists");
  if (!/^How to be a great List Hub helper/.test(instructions)) fail("instructions missing helper section");
  if (!/First connect/.test(instructions)) fail("instructions missing First connect near the top");
  if (!/Add things the moment you mention them/.test(instructions) || !/Invite family so everyone shares the same lists/.test(instructions)) fail("instructions missing first-run bullets");
  if (!/first_run_brief/.test(instructions)) fail("instructions missing first_run_brief");
  if (!/Read before you write/.test(instructions)) fail("instructions missing read-before-write");
  if (!/Never use clear-done to empty a list/.test(instructions)) fail("instructions missing clear-done rule");
  if (!/lhi_ token/.test(instructions)) fail("instructions missing lhi_ token");
  if (!/add milk and eggs/.test(instructions) || !/plan my Costco run/.test(instructions)) fail("instructions missing example phrases");
  if ((instructions.match(/https?:\/\/\S+\/lh-agent-api/g) || []).length !== 1) fail("instructions should write the base URL once");
  if (!/oldest needs list/i.test(instructions)) fail("instructions missing oldest needs list default");
  if (!/"list_id"/.test(instructions)) fail("instructions missing list_id");
  if (!/in_cart/.test(instructions) || !/bought/.test(instructions) || !/unavailable/.test(instructions)) {
    fail("instructions missing status meanings");
  }
  if (!/401/.test(instructions) || !/403/.test(instructions) || !/404/.test(instructions) || !/429/.test(instructions)) {
    fail("instructions missing error codes");
  }
  if (/\bvoice\b|speech-to-text|transcri/i.test(instructions)) fail("instructions still mention voice/transcription");
  if (/\u2014|\u2013/.test(instructions)) fail("instructions contain em or en dashes");
  await page.locator("#agent-instructions").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(outDir, "copy-instructions-" + name + ".png") });

  const addList = await page.evaluate(function () {
    var wrap = document.querySelector("#list-create-btn") && document.querySelector("#list-create-btn").closest(".agent-create");
    var name = document.getElementById("new-list-name");
    var kind = document.getElementById("new-list-kind");
    var area = document.getElementById("new-list-area");
    if (!wrap || !name) return { ok: false, why: "add-list row missing" };
    var wrapRect = wrap.getBoundingClientRect();
    var nameRect = name.getBoundingClientRect();
    var kindWhite = kind && getComputedStyle(kind).backgroundColor.replace(/\s/g, "") === "rgb(255,255,255)";
    var areaWhite = area && getComputedStyle(area).backgroundColor.replace(/\s/g, "") === "rgb(255,255,255)";
    var clipped = nameRect.right > wrapRect.right + 2 || nameRect.width < 80;
    var wrapOverflow = wrap.scrollWidth > wrap.clientWidth + 8;
    return { ok: !clipped && !wrapOverflow && !kindWhite && !areaWhite, clipped: clipped, wrapOverflow: wrapOverflow, kindWhite: kindWhite, areaWhite: areaWhite, nameWidth: nameRect.width };
  });
  if (!addList.ok) fail("390px Add list wrap failed: " + JSON.stringify(addList));

  await page.fill("#agent-token-name", "Grok Bot");
  await page.click("#agent-create-btn");
  await page.waitForSelector("#agent-fresh", { timeout: 5000 });
  const fresh = await page.evaluate(function () {
    var el = document.querySelector(".agent-token-value");
    return el ? el.textContent : "";
  });
  if (!/^lh_/.test(fresh)) fail("created token not shown once: " + fresh);

  await page.screenshot({ path: join(outDir, "signed-in-bootstrap-" + name + ".png"), fullPage: true });
  await page.screenshot({ path: join(outDir, "agent-menu-" + name + ".png"), fullPage: true });
  await browser.close();
  console.log(name, JSON.stringify({ info: info, chrome: chrome, menu: { url: menu.url, overflow: menu.overflow }, fresh: fresh }, null, 2));
}

try {
  await run(chromium, "chromium");
  await run(webkit, "webkit");
} finally {
  server.close();
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("bootstrap ui ok");
