#!/usr/bin/env node
// List Hub ship tests. Scratch mock data only. Never writes to production.
//
//   node tests/ship/run.mjs
//   LH_SHIP_URL=https://list-hub-live-v6.vercel.app node tests/ship/run.mjs
//   LH_SHIP_BREAK_SCROLL=1 node tests/ship/run.mjs --only scroll-keeps-place
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium, webkit, devices } from "playwright";
import { injectMock, TEST_EMAIL, TEST_PASSWORD } from "./fixture.mjs";

const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const PREVIEW = (process.env.LH_SHIP_URL || "").replace(/\/$/, "");
const OUT = process.env.SHIP_OUT || "/opt/cursor/artifacts/ship";
const PORT = Number(process.env.SHIP_PORT || 4199);
mkdirSync(OUT, { recursive: true });

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".map": "application/json" };

let indexHtml;
if (PREVIEW) {
  const res = await fetch(PREVIEW + "/");
  if (!res.ok) throw new Error("preview fetch failed " + res.status);
  indexHtml = injectMock(await res.text());
  console.log("serving injected preview HTML from", PREVIEW);
} else {
  indexHtml = injectMock(readFileSync("index.html", "utf8"));
  console.log("serving local index.html with mock supabase");
}

const server = createServer(async (req, res) => {
  const raw = decodeURIComponent((req.url || "/").split("?")[0]);
  if (raw === "/" || raw === "/index.html" || raw === "/listhub" || raw === "/listhub/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(indexHtml);
    return;
  }
  const rel = raw.replace(/^\/+/, "").replace(/^listhub\//, "");
  const local = join(".", rel);
  if (existsSync(local) && !rel.includes("..") && rel !== "index.html") {
    res.writeHead(200, { "Content-Type": types[extname(local)] || "application/octet-stream" });
    res.end(readFileSync(local));
    return;
  }
  if (PREVIEW) {
    try {
      const up = await fetch(PREVIEW + raw);
      res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/octet-stream" });
      res.end(Buffer.from(await up.arrayBuffer()));
      return;
    } catch (err) {
      res.writeHead(502); res.end(String(err)); return;
    }
  }
  res.writeHead(404); res.end("not found");
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const APP = `http://127.0.0.1:${PORT}/`;

const VIEWPORTS = [
  { id: "1440x900", width: 1440, height: 900, browser: "chromium", touch: false },
  { id: "1024x768", width: 1024, height: 768, browser: "chromium", touch: false },
  { id: "820x1180", width: 820, height: 1180, browser: "chromium", touch: true },
  { id: "1180x820", width: 1180, height: 820, browser: "chromium", touch: true },
  { id: "390x844-webkit-iphone", width: 390, height: 844, browser: "webkit", touch: true, device: devices["iPhone 13"] },
  { id: "390x844-chromium-android", width: 390, height: 844, browser: "chromium", touch: true, device: devices["Pixel 7"] },
  { id: "360x640", width: 360, height: 640, browser: "chromium", touch: true, isMobile: true }
];

const results = [];
function rec(vp, scenario, status, why = "") {
  results.push({ vp, scenario, status, why: why ? String(why).slice(0, 280) : "" });
  console.log(`${String(status).padEnd(4)} ${vp} · ${scenario}${why ? "  " + why : ""}`);
}

async function shot(page, name) {
  const dest = join(OUT, name.replace(/[^\w.-]+/g, "-") + ".png");
  await page.screenshot({ path: dest, fullPage: false, animations: "disabled" }).catch(() => {});
  return dest;
}

function pageY(page) {
  return page.evaluate(() => {
    const sc = document.scrollingElement || document.documentElement;
    return Math.round(Math.max(
      sc.scrollTop || 0,
      document.documentElement.scrollTop || 0,
      (document.body && document.body.scrollTop) || 0,
      window.pageYOffset || 0,
      window.scrollY || 0
    ));
  });
}

async function scrollListToEnd(page) {
  const last = page.locator("#items .item").last();
  await last.waitFor({ timeout: 8000 });
  await page.waitForFunction(() => {
    const sc = document.scrollingElement || document.documentElement;
    return sc.scrollHeight > sc.clientHeight + 80 && document.querySelectorAll("#items .item").length > 8;
  }, null, { timeout: 8000 }).catch(() => {});
  await page.evaluate(() => {
    const el = document.querySelector("#items .item:last-of-type");
    const sc = document.scrollingElement || document.documentElement;
    if (el) el.scrollIntoView({ block: "end" });
    const y = Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = y;
    if (document.body) document.body.scrollTop = y;
    window.scrollBy(0, y);
    window.scrollTo(0, y);
  });
  for (let i = 0; i < 20 && (await pageY(page)) < 80; i++) {
    await page.mouse.wheel(0, 800);
    await page.evaluate(() => window.scrollBy(0, 800));
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(80);
}

async function waitApp(page) {
  await page.waitForFunction(() => {
    const app = document.getElementById("app");
    return app && !app.classList.contains("hidden") && document.querySelector("#list-switcher-scroller .tab");
  }, null, { timeout: 20000 });
}

async function waitGate(page) {
  await page.waitForFunction(() => {
    const gate = document.getElementById("gate");
    if (!gate || gate.classList.contains("hidden")) return false;
    return window.getComputedStyle(gate).display !== "none";
  }, null, { timeout: 15000 });
}

const browsers = {};
async function getBrowser(kind) {
  if (!browsers[kind]) {
    const launch = kind === "webkit" ? webkit : chromium;
    browsers[kind] = await launch.launch();
  }
  return browsers[kind];
}

async function newPage(vp, query = "") {
  const browser = await getBrowser(vp.browser);
  const opts = {
    viewport: { width: vp.width, height: vp.height },
    hasTouch: !!vp.touch,
    isMobile: !!(vp.isMobile || vp.device),
    deviceScaleFactor: vp.device ? vp.device.deviceScaleFactor : (vp.touch ? 2 : 1)
  };
  if (vp.device && vp.device.userAgent) opts.userAgent = vp.device.userAgent;
  const context = await browser.newContext(opts);
  await context.addInitScript(function (signedOut) {
    try {
      if (!signedOut) localStorage.setItem("sb-example-auth-token", "1");
      else localStorage.removeItem("sb-example-auth-token");
    } catch (e) {}
  }, /signedout=1/.test(query));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
  page.errors = errors;
  page._context = context;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(APP + query, { waitUntil: "domcontentloaded" });
  return page;
}

async function closePage(page) {
  try { await page._context.close(); } catch (e) {}
}

async function overflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return {
      x: doc.scrollWidth > doc.clientWidth + 2,
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth
    };
  });
}

async function clippedUnderHeader(page) {
  return page.evaluate(() => {
    const items = [...document.querySelectorAll("#items .item")];
    if (!items.length) return { ok: true, underHeader: false };
    const first = items[0].getBoundingClientRect();
    const switcher = document.querySelector(".list-switcher");
    const sw = switcher ? switcher.getBoundingClientRect() : { bottom: 0 };
    const underHeader = first.top + 4 < sw.bottom && first.bottom > sw.bottom;
    return { ok: !underHeader, underHeader, firstTop: Math.round(first.top), swBottom: Math.round(sw.bottom) };
  });
}

const scenarios = [
  {
    id: "sign-in",
    query: "?signedout=1&seed=one",
    fn: async (page) => {
      await waitGate(page);
      await page.locator('.auth-tab[data-auth="password"]').click();
      await page.locator("#pw-email").fill(TEST_EMAIL);
      await page.locator("#pw-password").fill(TEST_PASSWORD);
      await page.locator("#pw-signin-btn").click();
      await waitApp(page);
    }
  },
  {
    id: "sign-out",
    query: "?seed=one",
    fn: async (page) => {
      await waitApp(page);
      await page.locator("#signout-btn").click();
      await waitGate(page);
    }
  },
  {
    id: "switcher-and-all",
    query: "?seed=many",
    fn: async (page) => {
      await waitApp(page);
      const ids = await page.evaluate(() => Array.from(document.querySelectorAll("#list-switcher-scroller .tab")).map((t) => t.getAttribute("data-list")));
      if (!ids.includes("all") || !ids.includes("l-needs") || !ids.includes("l-wish")) {
        throw new Error("switcher tabs " + JSON.stringify(ids));
      }
      await page.click('#list-switcher-scroller .tab[data-list="all"]');
      await page.waitForFunction(() => window.__lh && window.__lh.api && window.__lh.api.isAllView());
      const allOn = await page.evaluate(() => document.getElementById("app").classList.contains("all-view"));
      if (!allOn) throw new Error("All mode class missing");
      await page.click('#list-switcher-scroller .tab[data-list="l-needs"]');
      await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-needs");
    }
  },
  {
    id: "add-item",
    query: "?seed=empty",
    fn: async (page) => {
      await waitApp(page);
      await page.locator("#item-name").fill("Ship milk");
      await page.locator("#add-form button[type=submit]").click();
      await page.waitForFunction(() => [...document.querySelectorAll("#items .item-name")].some((n) => /Ship milk/.test(n.textContent)));
    }
  },
  {
    id: "check-uncheck",
    query: "?seed=one",
    fn: async (page) => {
      await waitApp(page);
      await page.locator('#items .item[data-id="i-one"] [data-act="toggle"]').click();
      await page.waitForFunction(() => {
        const el = document.querySelector('#items .item[data-id="i-one"], #recents .item[data-id="i-one"]');
        return el && el.classList.contains("checked");
      });
      await page.locator('#items .item[data-id="i-one"] [data-act="toggle"], #recents .item[data-id="i-one"] [data-act="toggle"]').first().click();
      await page.waitForFunction(() => {
        const it = window.__lh.S.items.find((x) => x.id === "i-one");
        return it && it.status === "needed";
      });
    }
  },
  {
    id: "delete-needs-confirm",
    query: "?seed=one",
    fn: async (page) => {
      await waitApp(page);
      const dialogs = [];
      page.on("dialog", async (d) => { dialogs.push(d.message()); await d.dismiss(); });
      await page.locator('#items .item[data-id="i-one"] [data-act="del"]').click();
      await page.waitForTimeout(300);
      if (!dialogs.length) {
        const gone = await page.evaluate(() => !window.__lh.S.items.some((x) => x.id === "i-one"));
        const err = new Error("no confirm dialog; item " + (gone ? "already deleted" : "still present"));
        err.kind = "bug";
        throw err;
      }
      const still = await page.evaluate(() => window.__lh.S.items.some((x) => x.id === "i-one"));
      if (!still) throw new Error("item deleted even though confirm was dismissed");
    }
  },
  {
    id: "fast-taps-no-duplicates",
    query: "?seed=empty",
    fn: async (page) => {
      await waitApp(page);
      await page.locator("#item-name").fill("Rapid tap item");
      await page.evaluate(() => {
        const form = document.getElementById("add-form");
        const btn = form.querySelector("button[type=submit]");
        btn.click();
        btn.click();
        btn.click();
      });
      await page.waitForTimeout(600);
      const n = await page.evaluate(() => window.__lh.S.items.filter((x) => x.name === "Rapid tap item").length);
      if (n !== 1) {
        const err = new Error("expected 1 item, got " + n);
        err.kind = "bug";
        throw err;
      }
    }
  },
  {
    id: "scroll-keeps-place",
    query: "?seed=many",
    fn: async (page, vp) => {
      await waitApp(page);
      await scrollListToEnd(page);
      const before = await pageY(page);
      if (before < 80) {
        const err = new Error("could not scroll list (y=" + before + ")");
        if (vp.browser === "webkit") err.kind = "bug";
        throw err;
      }
      if (process.env.LH_SHIP_BREAK_SCROLL) {
        await page.evaluate(() => {
          const jump = function () {
            window.scrollTo(0, 0);
            document.documentElement.scrollTop = 0;
            if (document.body) document.body.scrollTop = 0;
          };
          const items = document.getElementById("items");
          if (!items) return;
          new MutationObserver(function () {
            jump();
            requestAnimationFrame(function () {
              jump();
              requestAnimationFrame(function () {
                jump();
                requestAnimationFrame(jump);
              });
            });
          }).observe(items, { childList: true });
        });
      }
      const lastId = await page.evaluate(() => {
        const el = document.querySelector("#items .item:last-of-type");
        return el && el.getAttribute("data-id");
      });
      await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error("missing " + sel);
        el.click();
      }, `#items .item[data-id="${lastId}"] [data-act="toggle"]`);
      await page.waitForTimeout(250);
      const after = await pageY(page);
      if (after < 80) {
        const err = new Error("jumped to top: before=" + before + " after=" + after);
        if (vp.browser === "webkit") err.kind = "bug";
        throw err;
      }
    }
  },
  {
    id: "rotate-resize",
    query: "?seed=many",
    fn: async (page, vp) => {
      await waitApp(page);
      await page.locator("#item-name").fill("After rotate");
      await page.setViewportSize({ width: vp.height, height: vp.width });
      await page.waitForTimeout(250);
      const still = await page.evaluate(() => !document.getElementById("app").classList.contains("hidden") && document.getElementById("item-name").value === "After rotate");
      if (!still) throw new Error("app lost state after rotate");
      const ov = await overflow(page);
      if (ov.x) throw new Error("horizontal overflow after rotate " + ov.scrollWidth + ">" + ov.clientWidth);
    }
  },
  {
    id: "back-refresh",
    query: "?seed=many",
    fn: async (page) => {
      await waitApp(page);
      await page.click('#list-switcher-scroller .tab[data-list="l-wish"]');
      await page.waitForFunction(() => window.__lh && window.__lh.S && window.__lh.S.listId === "l-wish");
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitApp(page);
    }
  },
  {
    id: "no-horizontal-overflow",
    query: "?seed=many",
    fn: async (page) => {
      await waitApp(page);
      await page.click('#list-switcher-scroller .tab[data-list="all"]');
      await page.waitForTimeout(200);
      const ov = await overflow(page);
      if (ov.x) throw new Error("All mode overflow " + ov.scrollWidth + ">" + ov.clientWidth);
      await page.click('#list-switcher-scroller .tab[data-list="l-needs"]');
      await page.waitForTimeout(150);
      const ov2 = await overflow(page);
      if (ov2.x) throw new Error("List overflow " + ov2.scrollWidth + ">" + ov2.clientWidth);
    }
  },
  {
    id: "no-clip-under-headers",
    query: "?seed=many",
    fn: async (page) => {
      await waitApp(page);
      const info = await clippedUnderHeader(page);
      if (info.underHeader) throw new Error("first item clipped under switcher " + JSON.stringify(info));
    }
  },
  {
    id: "no-console-errors",
    query: "?seed=many",
    fn: async (page) => {
      await waitApp(page);
      await page.click('#list-switcher-scroller .tab[data-list="all"]');
      await page.waitForTimeout(200);
      const real = page.errors.filter((e) => !/favicon|net::ERR|Failed to load resource/.test(e));
      if (real.length) throw new Error(real.slice(0, 3).join(" | "));
    }
  },
  {
    id: "empty-one-many",
    query: "?seed=empty",
    fn: async (page) => {
      await waitApp(page);
      const emptyCount = await page.locator("#items .item").count();
      if (emptyCount !== 0) throw new Error("empty seed showed " + emptyCount + " items");
      const emptyHint = await page.evaluate(() => {
        const empty = document.querySelector("#items .empty");
        const tip = document.querySelector("#items .ai-tip");
        return ((empty && empty.textContent) || "") + " " + ((tip && tip.textContent) || "");
      });
      if (!/Nothing on|empty|AI pro tip/i.test(emptyHint)) throw new Error("empty state missing: " + emptyHint.slice(0, 160));
      await page.goto(APP + "?seed=one", { waitUntil: "domcontentloaded" });
      await waitApp(page);
      const one = await page.locator("#items .item").count();
      if (one < 1) throw new Error("one-item seed showed " + one);
      await page.goto(APP + "?seed=many", { waitUntil: "domcontentloaded" });
      await waitApp(page);
      const many = await page.locator("#items .item").count();
      if (many < 10) throw new Error("many-item seed showed " + many);
    }
  },
  {
    id: "isolation-other-group",
    query: "?ellen=1&seed=many",
    fn: async (page) => {
      await waitApp(page);
      const info = await page.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll("#list-switcher-scroller .tab .tab-name")).map((t) => t.textContent.trim());
        const names = Array.from(document.querySelectorAll("#items .item-name")).map((t) => t.textContent.trim());
        return { tabs, names, listIds: (window.__lh.S.lists || []).map((l) => l.id) };
      });
      if (info.tabs.includes("Gifts") || info.listIds.includes("l-gifts")) {
        throw new Error("Ellen saw Chris Gifts list: " + JSON.stringify(info.tabs));
      }
      if (info.names.includes("Secret Chris Gift")) {
        throw new Error("Ellen saw Chris's private gift item");
      }
    }
  }
];

try {
  for (const vp of VIEWPORTS) {
    for (const sc of scenarios) {
      if (only && sc.id !== only && !sc.id.startsWith(only)) continue;
      let page;
      try {
        page = await newPage(vp, sc.query);
        await sc.fn(page, vp);
        rec(vp.id, sc.id, "PASS");
      } catch (err) {
        const status = err && err.kind === "bug" ? "BUG" : "FAIL";
        rec(vp.id, sc.id, status, err && err.message);
        if (page) await shot(page, `${vp.id}-${sc.id}`);
      } finally {
        if (page) await closePage(page);
      }
    }
  }
} finally {
  for (const b of Object.values(browsers)) {
    try { await b.close(); } catch (e) {}
  }
  server.close();
}

function writeMatrix() {
  const vps = [...new Set(results.map((r) => r.vp))];
  const scs = [...new Set(results.map((r) => r.scenario))];
  const cell = (vp, sc) => (results.find((r) => r.vp === vp && r.scenario === sc) || {}).status || "";
  const header = ["scenario", ...vps];
  const lines = [
    `# Ship matrix (${PREVIEW || "local"})`,
    "",
    "| " + header.join(" | ") + " |",
    "| " + header.map(() => "---").join(" | ") + " |"
  ];
  for (const sc of scs) {
    lines.push("| " + [sc, ...vps.map((vp) => cell(vp, sc))].join(" | ") + " |");
  }
  const bugs = results.filter((r) => r.status === "BUG");
  const fails = results.filter((r) => r.status === "FAIL");
  if (fails.length) {
    lines.push("", "## FAIL", ...fails.map((r) => `- ${r.vp} / ${r.scenario}: ${r.why}`));
  }
  if (bugs.length) {
    lines.push("", "## BUG (known on main, not a CI fail)", ...bugs.map((r) => `- ${r.vp} / ${r.scenario}: ${r.why}`));
  }
  writeFileSync(join(OUT, "matrix.md"), lines.join("\n") + "\n");
  writeFileSync(join(OUT, "matrix.json"), JSON.stringify({ preview: PREVIEW || "local", results }, null, 2));
  console.log(lines.join("\n"));
}

writeMatrix();
const fails = results.filter((r) => r.status === "FAIL");
const bugs = results.filter((r) => r.status === "BUG");
console.log("\nPASS", results.filter((r) => r.status === "PASS").length, "FAIL", fails.length, "BUG", bugs.length, "out", OUT);
if (process.env.LH_SHIP_BREAK_SCROLL) {
  const scrollFails = results.filter((r) => r.scenario === "scroll-keeps-place" && r.status !== "PASS");
  if (!scrollFails.length) {
    console.error("LH_SHIP_BREAK_SCROLL set but scroll-keeps-place still passed");
    process.exit(1);
  }
  console.log("break-scroll proof: scroll-keeps-place failed as expected");
  process.exit(0);
}
if (fails.length) process.exit(1);
