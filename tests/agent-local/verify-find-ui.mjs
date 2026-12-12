// Find options + webhook settings screenshots against the local stack.
// Phone 390x844 and desktop. Writes to $OUT (default /opt/cursor/artifacts).
// Run: SUPABASE_URL=https://example.supabase.co SUPABASE_ANON_KEY=local node scripts/build.mjs
//      && node tests/agent-local/verify-find-ui.mjs
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startStack, IDS, memberJwt } from "./stack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "..");
const DIST = join(dist, "dist");
const OUT = process.env.OUT || (existsSync("/opt/cursor/artifacts") ? "/opt/cursor/artifacts" : join(here, "out"));
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(DIST, "index.html"))) throw new Error("run node scripts/build.mjs first");

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const site = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith("/listhub/")) url = url.slice("/listhub".length) || "/";
  if (url === "/") url = "/index.html";
  const file = join(DIST, url.replace(/^\/+/, ""));
  if (!existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => site.listen(4196, "127.0.0.1", r));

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

async function boot(page, s) {
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto("http://127.0.0.1:4196/listhub/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const app = document.getElementById("app");
    return app && !app.classList.contains("hidden") && document.querySelector("#items .item");
  }, null, { timeout: 25000 });
  return pageErrors;
}

async function reloadApp(page) {
  await page.evaluate(async () => {
    if (window.__lh && window.__lh.api && window.__lh.api.reload) await window.__lh.api.reload();
  });
  await page.waitForTimeout(400);
}

async function openWishlist(page, touch) {
  const tab = page.locator('#list-switcher-scroller [data-kind="wish"]').first();
  await tab.waitFor({ timeout: 8000 });
  await tapOrClick(page, tab, touch);
  await page.waitForFunction((id) => !!document.querySelector(`#items .item[data-id="${id}"]`), IDS.wishItem, { timeout: 8000 });
}

async function openFindSheet(page, touch) {
  const btn = page.locator(`#items .item[data-id="${IDS.wishItem}"] [data-act="findopts"]`);
  if (await btn.count()) {
    await tapOrClick(page, btn, touch);
  } else {
    await page.evaluate((id) => {
      const item = window.__lh.S.items.find((i) => i.id === id);
      window.__lh.api.openFindOptions(item);
    }, IDS.wishItem);
  }
  await page.locator("#sheet-card").waitFor({ timeout: 5000 });
  await page.locator("#find-sheet-intro, #find-opts, #find-goto-agents").first().waitFor({ timeout: 5000 });
}

async function openItemDetail(page) {
  await page.evaluate((id) => {
    const item = window.__lh.S.items.find((i) => i.id === id);
    if (!item) throw new Error("wish item not in client state");
    window.__lh.api.openWish(item);
  }, IDS.wishItem);
  await page.locator("#sheet .req-status").waitFor({ timeout: 8000 });
}

async function closeSheet(page, touch) {
  const close = page.locator("#sheet [data-close]").first();
  if (await close.count()) await tapOrClick(page, close, touch);
  await page.waitForTimeout(250);
}

async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name), fullPage: false });
}

let nextPort = 54780;

async function run(tag, viewport, touch) {
  const s = await startStack({ port: nextPort++ });
  const browser = await chromium.launch();
  try {
    s.sql(`update list_hub.agent_tokens set label='Grok Bot' where id='${IDS.token}'`);
    const claudeId = "f0000000-0000-4000-8000-0000000000c2";
    s.sql(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by)
           values ('${claudeId}', '${IDS.group}', 'claude', 'Claude', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Chris')`);

    const context = await browser.newContext({
      viewport,
      hasTouch: touch,
      isMobile: touch,
      deviceScaleFactor: touch ? 3 : 2,
    });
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
        console.error("route error", req.method(), u.pathname, String(err));
        await route.abort();
      }
    });
    const page = await context.newPage();
    try {
    const pageErrors = await boot(page, s);

    s.sql(`update list_hub.agent_tokens set revoked_at = now() where id='${claudeId}'`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openFindSheet(page, touch);
    const oneIntro = await page.locator("#find-sheet-intro").textContent();
    record(`${tag}: one agent names Grok Bot`, /Grok Bot/.test(oneIntro || ""), `intro="${oneIntro}"`);
    record(`${tag}: one agent has no Shopping Buddy`, !/Shopping Buddy/i.test(oneIntro || ""), oneIntro);
    await shot(page, `${tag}-find-options-one-agent.png`);
    await closeSheet(page, touch);

    s.sql(`update list_hub.agent_tokens set revoked_at = null where id='${claudeId}'`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openFindSheet(page, touch);
    const twoIntro = await page.locator("#find-sheet-intro").textContent();
    const twoChips = await page.locator("#find-agent [data-agent]").count();
    record(`${tag}: two agents named`, /Grok Bot/.test(twoIntro || "") && /Claude/.test(twoIntro || ""), `intro="${twoIntro}"`);
    record(`${tag}: two-agent picker`, twoChips >= 3, `chips=${twoChips}`);
    await shot(page, `${tag}-find-options-two-agents.png`);
    await closeSheet(page, touch);

    s.sql(`update list_hub.agent_tokens set revoked_at = now()`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openFindSheet(page, touch);
    const noneIntro = await page.locator("#find-sheet-intro").textContent();
    const connect = await page.locator("#find-goto-agents").count();
    record(`${tag}: no-agent state`, /No AI agent is connected/.test(noneIntro || "") && connect > 0, `intro="${noneIntro}" connect=${connect}`);
    await shot(page, `${tag}-find-options-no-agent.png`);
    await closeSheet(page, touch);

    s.sql(`update list_hub.agent_tokens set revoked_at = null where id='${IDS.token}'`);
    s.sql(`insert into list_hub.find_requests (item_id, frequency, status, notes, max_price, condition_pref)
           values ('${IDS.wishItem}', 'once', 'pending', 'folding, under $40', 40, 'used')`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openItemDetail(page);
    const waiting = await page.locator("#sheet .req-status").textContent();
    record(`${tag}: Waiting for Grok Bot`, /Waiting for Grok Bot/.test(waiting || ""), `status="${waiting}"`);
    await shot(page, `${tag}-item-waiting.png`);
    await closeSheet(page, touch);

    s.sql(`update list_hub.find_requests set webhook_last_ok = true, webhook_last_status_code = 204, webhook_last_attempt_at = now()
           where item_id='${IDS.wishItem}' and status='pending'`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openItemDetail(page);
    const sent = await page.locator("#sheet .req-status").textContent();
    record(`${tag}: Sent to Grok Bot`, /Sent to Grok Bot/.test(sent || ""), `status="${sent}"`);
    await shot(page, `${tag}-item-sent.png`);
    await closeSheet(page, touch);

    s.sql(`update list_hub.find_requests
              set frequency='daily', status='active',
                  last_run_at = now() - interval '2 hours',
                  next_run_at = now() + interval '22 hours',
                  last_summary = 'Logged a folding chair on eBay under $40.',
                  webhook_last_ok = true
            where item_id='${IDS.wishItem}' and status in ('pending','active')`);
    s.sql(`insert into list_hub.finds (item_id, title, price, source, url, condition, notes, found_by, found_by_kind)
           values ('${IDS.wishItem}', 'Folding camp chair', 34.99, 'eBay', 'https://ebay.example/chair', 'used', 'Ships in 2 days', 'Grok Bot', 'assistant')`);
    await reloadApp(page);
    await openWishlist(page, touch);
    await openItemDetail(page);
    const last = await page.locator("#sheet .req-status").textContent();
    const findCard = await page.locator("#sheet .find-card").count();
    record(`${tag}: Last checked with finds`, /Last checked/.test(last || "") && findCard > 0, `status="${last}" finds=${findCard}`);
    await shot(page, `${tag}-item-last-checked.png`);
    await closeSheet(page, touch);

    await tapOrClick(page, page.locator("#menu-btn"), touch);
    await page.locator("#sheet [data-webhook-set]").first().waitFor({ timeout: 8000 });
    await page.locator(`#sheet [data-webhook-url="${IDS.token}"]`).fill("https://hooks.example.test/wake");
    await tapOrClick(page, page.locator(`#sheet [data-webhook-set="${IDS.token}"]`), touch);
    await page.locator("#webhook-secret-value").waitFor({ timeout: 8000 });
    const secret = await page.locator("#webhook-secret-value").textContent();
    record(`${tag}: webhook secret shown once`, /^whsec_/.test((secret || "").trim()), `secret="${secret}"`);
    await page.evaluate(() => {
      const el = document.querySelector("#webhook-secret-value");
      if (el) el.textContent = "whsec_test-secret-not-real_XXXXXXXX";
      document.querySelectorAll(".toast").forEach((n) => n.remove());
    });
    await page.locator("#webhook-fresh").scrollIntoViewIfNeeded();
    await shot(page, `${tag}-webhook-secret-once.png`);

    s.sql(`update list_hub.agent_webhooks set last_ok = false, last_status_code = 502, last_error = 'http_502', last_attempt_at = now()
           where token_id='${IDS.token}'`);
    await closeSheet(page, touch);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const app = document.getElementById("app");
      return app && !app.classList.contains("hidden") && document.querySelector("#items .item");
    }, null, { timeout: 25000 });
    await tapOrClick(page, page.locator("#menu-btn"), touch);
    await page.locator("#sheet .webhook-status").first().waitFor({ timeout: 8000 });
    const fail = await page.locator("#sheet .webhook-status").first().textContent();
    const failRow = await page.locator("#sheet .agent-row.webhook-fail").count();
    const onceBox = await page.locator("#webhook-fresh").count();
    record(`${tag}: webhook failure state`, /failed|HTTP 502/i.test(fail || "") && failRow > 0, `line="${fail}" failRow=${failRow}`);
    record(`${tag}: failure shot has no once-secret`, onceBox === 0, `onceBox=${onceBox}`);
    await page.evaluate(() => {
      document.querySelectorAll(".toast").forEach((n) => n.remove());
      const once = document.querySelector("#webhook-fresh");
      if (once) once.remove();
    });
    await page.locator("#sheet .webhook-block").first().scrollIntoViewIfNeeded();
    await shot(page, `${tag}-webhook-failure.png`);

    record(`${tag}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ").slice(0, 200));
    await context.close();
    } catch (err) {
      try { await page.screenshot({ path: join(OUT, `${tag}-ERROR.png`), fullPage: false }); } catch {}
      throw err;
    }
  } finally {
    await browser.close();
    await s.stop();
  }
}

try {
  await run("phone-390", { width: 390, height: 844 }, true);
  await run("desktop", { width: 1440, height: 900 }, false);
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
