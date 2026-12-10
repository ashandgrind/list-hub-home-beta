// Headless Chromium + WebKit check of Recents, Trip list, and aisle reorder
// (phone viewports 375x667 and 390x844). Against the local stack. Writes
// screenshots to $OUT (default /opt/cursor/artifacts/screenshots or tests/agent-local/out).
// Run: node scripts/build.mjs && node tests/agent-local/verify-recents-ui.mjs
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { startStack, TOKEN, IDS, memberJwt } from "./stack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "..", "dist");
const OUT = process.env.OUT || (existsSync("/opt/cursor/artifacts") ? "/opt/cursor/artifacts/screenshots" : join(here, "out"));
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(dist, "index.html"))) throw new Error("run node scripts/build.mjs first");

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const site = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith("/listhub/")) url = url.slice("/listhub".length) || "/";
  if (url === "/") url = "/index.html";
  const file = join(dist, url.replace(/^\/+/, ""));
  if (!existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => site.listen(4192, "127.0.0.1", r));

const results = [];
const record = (name, ok, why = "") => results.push([name, ok ? "PASS" : "FAIL", ok ? "" : why]);

async function tapOrClick(page, locator, touch) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error("element has no box");
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

let nextPort = 54510;

async function run(engine, tag, viewport, touch) {
  const s = await startStack({ port: nextPort++ });
  const browser = await engine.launch();
  try {
    const add = await fetch(`${s.apiBase}/items`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "recents milk", quantity: "1", store: "Publix" }),
    }).then((r) => r.json());
    const itemId = add.item && add.item.id;
    await fetch(`${s.apiBase}/items/${itemId}/check`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await fetch(`${s.apiBase}/trips`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ store: "Publix" }),
    });

    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 3 : 1 });
    const jwt = memberJwt("chris");
    const now = Math.floor(Date.now() / 1000);
    const session = {
      access_token: jwt, token_type: "bearer", expires_in: 86400, expires_at: now + 86400, refresh_token: "local-refresh",
      user: { id: IDS.chris, email: "chris@example.test", aud: "authenticated", role: "authenticated", user_metadata: { has_password: true }, app_metadata: {} },
    };
    await context.addInitScript((value) => {
      try { localStorage.setItem("sb-127-auth-token", value); localStorage.setItem("sb-example-auth-token", value); } catch (e) {}
    }, JSON.stringify(session));
    await context.route("http://127.0.0.1:*/**", async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname.endsWith("/config.js") || /\/assets\/config\./.test(u.pathname)) {
        await route.fulfill({ status: 200, contentType: "text/javascript", body: `window.LH_CONFIG={supabaseUrl:${JSON.stringify(s.base)},supabaseAnonKey:"local"};` });
        return;
      }
      await route.continue();
    });
    await context.route("https://example.supabase.co/**", async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      try {
        const headers = { ...req.headers() };
        delete headers.host;
        const r = await fetch(`${s.base}${u.pathname}${u.search}`, { method: req.method(), headers, body: req.postDataBuffer() || undefined });
        const body = Buffer.from(await r.arrayBuffer());
        const h = Object.fromEntries([...r.headers].filter(([k]) => !["content-encoding", "content-length", "transfer-encoding"].includes(k)));
        await route.fulfill({ status: r.status, headers: h, body });
      } catch (err) {
        await route.abort();
      }
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.goto("http://127.0.0.1:4192/listhub/", { waitUntil: "domcontentloaded" });
    try {
      await page.waitForFunction(() => {
        const app = document.getElementById("app");
        return app && !app.classList.contains("hidden");
      }, null, { timeout: 20000 });
    } catch (err) {
      record(`${tag}: app loaded`, false, String(err).slice(0, 160));
      throw err;
    }

    await page.waitForSelector("#recents .item, #items .item", { timeout: 12000 }).catch(() => {});
    const recents = await page.locator("#recents").count();
    const recentsText = recents ? await page.locator("#recents .group-title span").textContent() : "";
    record(`${tag}: Recents section is on the list`, recents > 0 && /Recents/.test(recentsText || ""), `recents="${recentsText}"`);
    const plan = await page.locator("#plan-btn").textContent();
    record(`${tag}: bottom bar says Trip list`, /Trip list/.test(plan || ""), `plan="${plan}"`);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(250);
    const overlap = await page.evaluate(() => {
      const item = document.querySelector("#recents .item:last-of-type") || document.querySelector("#recents");
      const bar = document.getElementById("plan-bar");
      const app = document.getElementById("app");
      if (!item || !bar || bar.classList.contains("hidden")) return { ok: false, why: "missing recents or bar" };
      const ir = item.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const gap = br.top - ir.bottom;
      return {
        ok: gap >= -1 && ir.height > 8,
        gap,
        itemBottom: Math.round(ir.bottom),
        barTop: Math.round(br.top),
        pad: app ? getComputedStyle(app).paddingBottom : "",
        barH: getComputedStyle(document.documentElement).getPropertyValue("--plan-bar-h").trim(),
        has: app && app.classList.contains("has-plan-bar"),
      };
    });
    record(
      `${tag}: last Recents row sits above the Trip list bar`,
      !!overlap.ok,
      `gap=${overlap.gap} itemBottom=${overlap.itemBottom} barTop=${overlap.barTop} pad=${overlap.pad} --plan-bar-h=${overlap.barH} has=${overlap.has} ${overlap.why || ""}`.trim(),
    );
    await page.screenshot({ path: join(OUT, `${tag}-01-recents.png`) });

    await tapOrClick(page, page.locator("#plan-btn"), touch);
    const tripTitle = await page.locator("#sheet .modal-top strong").textContent().catch(() => "");
    record(`${tag}: Trip list sheet opens`, /Trip list/i.test(tripTitle || ""), `title="${tripTitle}"`);
    await page.screenshot({ path: join(OUT, `${tag}-02-trip-list.png`) });
    const close = page.locator("#sheet [data-close]").first();
    if (await close.count()) await tapOrClick(page, close, touch);
    await page.waitForTimeout(300);

    await tapOrClick(page, page.locator("#menu-btn"), touch);
    await page.waitForSelector("#agent-instructions, #aisle-list, #aisle-sec", { timeout: 8000 }).catch(() => {});
    const instr = await page.locator("#agent-instructions").inputValue().catch(() => "");
    const rulesOk = [
      "1. Read before you write",
      "2. Never say you added",
      "3. Make only the calls",
      "4. Use ids from your latest GET",
      "5. Confirm before removing",
      "6. You cannot delete or rename lists or groups",
      "7. Do not invent items",
    ].every((r) => instr.includes(r));
    record(
      `${tag}: Copy AI instructions name GET /recents, one-off, and 7 rules`,
      /GET \/recents/.test(instr) && /one-off snag/.test(instr) && /POST \/trips\/\{id\}\/items/.test(instr) && rulesOk,
      instr ? instr.slice(0, 160) : "no instructions textarea",
    );
    const aisleRows = await page.locator("#aisle-list .aisle-row").count();
    record(`${tag}: aisle editor is a drag list`, aisleRows >= 3, `rows=${aisleRows}`);
    await page.locator("#aisle-sec").scrollIntoViewIfNeeded().catch(() => {});
    await page.screenshot({ path: join(OUT, `${tag}-03-aisle-reorder.png`) });
    record(`${tag}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ").slice(0, 200));
    await context.close();
  } finally {
    await browser.close();
    await s.stop();
  }
}

const jobs = [
  [chromium, "chromium-375x667", { width: 375, height: 667 }],
  [chromium, "chromium-390x844", { width: 390, height: 844 }],
  [webkit, "webkit-375x667", { width: 375, height: 667 }],
  [webkit, "webkit-390x844", { width: 390, height: 844 }],
];

try {
  for (const [engine, tag, viewport] of jobs) {
    await run(engine, tag, viewport, true);
  }
} finally {
  site.close();
}
let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed; screenshots in ${OUT}`);
process.exit(failed ? 1 : 0);
