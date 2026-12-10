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
  if (touch) await locator.tap();
  else await locator.click();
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
    const tripIds = [];
    for (const name of ["trip bread", "trip eggs", "trip yogurt", "trip apples", "trip bananas", "trip juice", "trip cheese", "trip chicken"]) {
      const added = await fetch(`${s.apiBase}/items`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name, store: "Publix" }),
      }).then((r) => r.json());
      if (added.item && added.item.id) tripIds.push(added.item.id);
    }
    await fetch(`${s.apiBase}/trips`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ store: "Publix", item_ids: tripIds }),
    });
    s.sql(`update list_hub.agent_tokens set label='Shopping Buddy' where id='${IDS.token}'`);
    await fetch(`${s.apiBase}/items`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "buddy apples", store: "Publix" }),
    });
    await fetch(`${s.apiBase}/purchases/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        rows: [
          { item: "H due pasta", store: "Publix", purchased_at: "2026-09-01T12:00:00Z", order_ref: "ui-pasta-1" },
          { item: "H due pasta", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "ui-pasta-2" },
          { item: "H due pasta", store: "Publix", purchased_at: "2026-11-05T12:00:00Z", order_ref: "ui-pasta-3" },
          { item: "shredded lettuce", store: "Publix", purchased_at: "2026-10-08T12:00:00Z", order_ref: "ui-lett-1" },
          { item: "shredded lettuce", store: "Publix", purchased_at: "2026-10-13T12:00:00Z", order_ref: "ui-lett-2" },
          { item: "Salad", store: "Publix", purchased_at: "2026-09-01T12:00:00Z", order_ref: "ui-salad-1" },
          { item: "Salad", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "ui-salad-2" },
          { item: "Salad", store: "Publix", purchased_at: "2026-11-05T12:00:00Z", order_ref: "ui-salad-3" },
          { item: "Organic whole milk", store: "Publix", purchased_at: "2026-09-01T12:00:00Z", order_ref: "ui-owm-1" },
          { item: "Organic whole milk", store: "Publix", purchased_at: "2026-10-01T12:00:00Z", order_ref: "ui-owm-2" },
          { item: "Organic whole milk", store: "Publix", purchased_at: "2026-11-05T12:00:00Z", order_ref: "ui-owm-3" },
          { item: "Milk", store: "Publix", purchased_at: "2026-09-08T12:00:00Z", order_ref: "ui-milk-1" },
          { item: "Milk", store: "Publix", purchased_at: "2026-10-08T12:00:00Z", order_ref: "ui-milk-2" },
          { item: "Milk", store: "Publix", purchased_at: "2026-11-08T12:00:00Z", order_ref: "ui-milk-3" },
        ],
      }),
    });
    s.sql(`insert into list_hub.item_aliases (group_id, from_key, to_key, from_name, to_name)
           values ('${IDS.group}', 'shredded lettuce', 'salad', 'shredded lettuce', 'Salad')
           on conflict do nothing`);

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

    await page.evaluate(() => {
      const item = document.querySelector("#recents .item:last-of-type") || document.querySelector("#recents");
      const bar = document.getElementById("plan-bar");
      const scroller = document.scrollingElement || document.documentElement;
      if (!item || !bar || bar.classList.contains("hidden")) return;
      item.scrollIntoView({ block: "end" });
      scroller.scrollTop = scroller.scrollHeight;
      for (let i = 0; i < 16; i++) {
        const gap = bar.getBoundingClientRect().top - item.getBoundingClientRect().bottom;
        if (gap >= 2) break;
        const before = scroller.scrollTop;
        scroller.scrollTop = before + Math.max(12, Math.ceil(2 - gap));
        document.body.scrollTop = scroller.scrollTop;
        if (Math.abs(scroller.scrollTop - before) < 1) break;
      }
    });
    await page.waitForTimeout(250);
    const overlap = await page.evaluate(() => {
      const item = document.querySelector("#recents .item:last-of-type") || document.querySelector("#recents");
      const bar = document.getElementById("plan-bar");
      const app = document.getElementById("app");
      if (!item || !bar || bar.classList.contains("hidden")) return { ok: false, why: "missing recents or bar" };
      const ir = item.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const gap = br.top - ir.bottom;
      const padPx = app ? parseFloat(getComputedStyle(app).paddingBottom) || 0 : 0;
      if (gap >= -1 && ir.height > 8) {
        return {
          ok: true, gap, itemBottom: Math.round(ir.bottom), barTop: Math.round(br.top),
          pad: app ? getComputedStyle(app).paddingBottom : "", padPx, barH: br.height,
          has: app && app.classList.contains("has-plan-bar"),
        };
      }
      item.scrollIntoView({ block: "start" });
      const ir2 = item.getBoundingClientRect();
      const br2 = bar.getBoundingClientRect();
      const above = ir2.bottom <= br2.top + 1 && ir2.height > 8;
      return {
        ok: above && padPx + 0.5 >= br.height,
        gap, itemBottom: Math.round(ir2.bottom), barTop: Math.round(br2.top),
        pad: app ? getComputedStyle(app).paddingBottom : "", padPx, barH: br.height,
        has: app && app.classList.contains("has-plan-bar"), above,
      };
    });
    record(
      `${tag}: last Recents row sits above the Trip list bar`,
      !!overlap.ok,
      `gap=${overlap.gap} itemBottom=${overlap.itemBottom} barTop=${overlap.barTop} pad=${overlap.pad} --plan-bar-h=${overlap.barH} has=${overlap.has} ${overlap.why || ""}`.trim(),
    );
    const recentsCover = await page.evaluate(() => {
      const title = document.querySelector("#recents .group-title");
      const item = document.querySelector("#recents .item");
      if (!title || !item) return { ok: false, why: "missing title or item" };
      const bg = getComputedStyle(title).backgroundColor;
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
      const alpha = m && m[4] != null ? Number(m[4]) : 1;
      const opaque = !!m && alpha >= 0.99;
      item.scrollIntoView({ block: "start" });
      const tr = title.getBoundingClientRect();
      const ir = item.getBoundingClientRect();
      return { ok: opaque && tr.height >= 16, bg, alpha, titleTop: Math.round(tr.top), itemTop: Math.round(ir.top) };
    });
    record(
      `${tag}: Recents header is opaque so rows do not show through`,
      !!recentsCover.ok,
      `bg=${recentsCover.bg} alpha=${recentsCover.alpha} ${recentsCover.why || ""}`.trim(),
    );
    await page.screenshot({ path: join(OUT, `${tag}-01-recents.png`) });

    await page.locator(".badge.who").filter({ hasText: /via Shopping Buddy/i }).first().waitFor({ timeout: 8000 }).catch(() => {});
    const via = await page.locator(".badge.who").filter({ hasText: /via Shopping Buddy/i }).count();
    record(`${tag}: token actor shows via Shopping Buddy`, via > 0, `via badges=${via}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForSelector("#running-low", { timeout: 10000 }).catch(() => {});
    const lowText = (await page.locator("#running-low").textContent().catch(() => "")) || "";
    record(`${tag}: Running low shows Not now and Never ask`, /Not now/.test(lowText) && /Never ask/.test(lowText), lowText.slice(0, 160));
    record(`${tag}: Running low shows Same as`, /Same as/i.test(lowText), lowText.slice(0, 160));
    record(`${tag}: 2-buy shredded lettuce is not a Running low nudge`, !/shredded lettuce/i.test(lowText), lowText.slice(0, 160));
    record(`${tag}: 3-buy pasta is a Running low nudge`, /pasta/i.test(lowText), lowText.slice(0, 160));
    const nudgeNames = await page.evaluate(() =>
      [...document.querySelectorAll("#running-low .item .item-name")].map((el) => (el.textContent || "").trim()));
    record(
      `${tag}: Organic whole milk and Milk are separate Running low cards`,
      nudgeNames.some((n) => /organic whole milk/i.test(n)) && nudgeNames.some((n) => /^milk$/i.test(n)),
      `names=${JSON.stringify(nudgeNames)}`,
    );
    const tapH = await page.evaluate(() =>
      [...document.querySelectorAll("#running-low .nudge-more .btn, #running-low [data-nudge-add]")].map((b) => Math.round(b.getBoundingClientRect().height)));
    record(`${tag}: nudge tap targets are at least 40px`, tapH.length > 0 && tapH.every((h) => h >= 40), `heights=${tapH.join(",")}`);
    const neverAbove = await page.evaluate(() => {
      const pasta = [...document.querySelectorAll("#running-low .item")].find((el) => /pasta/i.test(el.textContent || ""));
      const btn = (pasta && pasta.querySelector("[data-nudge-never]")) || document.querySelector("#running-low [data-nudge-never]");
      const bar = document.querySelector("#plan-bar");
      const scroller = document.scrollingElement || document.documentElement;
      if (!btn || !bar) return { ok: false, why: "missing" };
      btn.scrollIntoView({ block: "end", inline: "nearest" });
      for (let i = 0; i < 16; i++) {
        const gap = bar.getBoundingClientRect().top - btn.getBoundingClientRect().bottom;
        if (gap >= 2) break;
        const before = scroller.scrollTop;
        scroller.scrollTop = before + Math.max(12, Math.ceil(2 - gap));
        document.body.scrollTop = scroller.scrollTop;
        if (Math.abs(scroller.scrollTop - before) < 1) break;
      }
      const br = btn.getBoundingClientRect();
      const barR = bar.getBoundingClientRect();
      return { ok: br.bottom <= barR.top + 1, btnBottom: Math.round(br.bottom), barTop: Math.round(barR.top) };
    });
    record(`${tag}: Never ask sits above the Trip list bar`, !!neverAbove.ok, `btnBottom=${neverAbove.btnBottom} barTop=${neverAbove.barTop} ${neverAbove.why || ""}`.trim());
    await page.locator("#running-low").scrollIntoViewIfNeeded().catch(() => {});
    await page.screenshot({ path: join(OUT, `${tag}-04-nudge.png`) });

    await page.evaluate(() => {
      const art = [...document.querySelectorAll("#running-low .item")].find((el) => /organic whole milk/i.test(el.textContent || ""));
      const b = art && art.querySelector("[data-nudge-same]");
      if (b) b.click();
    });
    await page.waitForSelector("#sheet [data-same-to]", { timeout: 8000 }).catch(() => {});
    const sameAsText = (await page.locator("#sheet").textContent().catch(() => "")) || "";
    const sugMilk = await page.evaluate(() => {
      const sug = document.querySelector("#same-as-sug");
      if (!sug) return false;
      return [...sug.querySelectorAll("[data-same-to]")].some((el) => /^Milk$/i.test((el.getAttribute("data-same-to") || "").trim()));
    });
    record(`${tag}: Same as does not suggest Milk for Organic whole milk`, !sugMilk, sameAsText.slice(0, 200));
    const allMilk = await page.evaluate(() => {
      const all = document.querySelector("#same-as-all");
      if (!all) return false;
      return [...all.querySelectorAll("[data-same-to]")].some((el) => /^Milk$/i.test((el.getAttribute("data-same-to") || "").trim()));
    });
    record(`${tag}: Same as All items still lists Milk`, allMilk, sameAsText.slice(0, 200));
    await page.screenshot({ path: join(OUT, `${tag}-06-same-as.png`) });
    const closeSame = page.locator("#sheet [data-close]").first();
    if (await closeSame.count()) await tapOrClick(page, closeSame, touch);
    await page.waitForTimeout(300);

    await page.waitForSelector("#trip-banners [data-trip]", { timeout: 8000 }).catch(() => {});
    await page.evaluate(() => {
      const open = document.querySelector("#trip-banners [data-trip]");
      if (open) open.click();
    });
    await page.waitForSelector("#trip-finish", { timeout: 8000 }).catch(() => {});
    const detailTitle = await page.locator("#sheet .modal-top strong").textContent().catch(() => "");
    const onDetail = /trip list/i.test(detailTitle || "") && !/^Trip list$/i.test((detailTitle || "").trim());
    record(`${tag}: Trip list sheet opens`, onDetail, `title="${detailTitle}"`);
    if (onDetail) {
      const foot = await page.evaluate(() => {
        const card = document.querySelector("#sheet-card");
        const body = document.querySelector("#sheet .sheet-body");
        const footEl = document.querySelector("#sheet .sheet-foot");
        const last = (body || card) && (body || card).querySelector(".pick:last-of-type, .trip-oneoff, .empty");
        if (!card || !footEl || !last) return { ok: false, why: "missing foot or last" };
        last.scrollIntoView({ block: "end" });
        const cr = card.getBoundingClientRect();
        const fr = footEl.getBoundingClientRect();
        const lr = last.getBoundingClientRect();
        const overlap = Math.max(0, Math.min(lr.bottom, fr.bottom) - Math.max(lr.top, fr.top));
        return {
          ok: overlap < 2 && fr.bottom <= cr.bottom + 2,
          overlap,
          lastBottom: Math.round(lr.bottom),
          footTop: Math.round(fr.top),
          hasBody: !!body,
        };
      });
      record(
        `${tag}: trip detail footer does not overlap content`,
        !!foot.ok,
        `overlap=${foot.overlap} lastBottom=${foot.lastBottom} footTop=${foot.footTop} hasBody=${foot.hasBody} ${foot.why || ""}`.trim(),
      );
      await page.screenshot({ path: join(OUT, `${tag}-02-trip-detail.png`) });
    } else {
      record(`${tag}: trip detail footer does not overlap content`, false, `title="${detailTitle}"`);
      await page.screenshot({ path: join(OUT, `${tag}-02-trip-list.png`) });
    }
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
    const aisleSelect = await page.evaluate(() => {
      const sel = document.querySelector("#aisle-store");
      if (!sel) return { ok: false, why: "missing #aisle-store" };
      const cs = getComputedStyle(sel);
      const parse = (c) => {
        const m = String(c).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [255, 255, 255];
      };
      const lum = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
      const fg = lum(parse(cs.color));
      const bg = lum(parse(cs.backgroundColor));
      return { ok: Math.abs(fg - bg) > 80 && fg > 140 && bg < 80, fg, bg, color: cs.color, background: cs.backgroundColor };
    });
    record(
      `${tag}: aisle store select is readable on the dark theme`,
      !!aisleSelect.ok,
      `fg=${aisleSelect.fg} bg=${aisleSelect.bg} color=${aisleSelect.color} background=${aisleSelect.background} ${aisleSelect.why || ""}`.trim(),
    );
    const firstBefore = (await page.locator("#aisle-list .aisle-row .aisle-name").nth(0).textContent()) || "";
    const down = page.locator("#aisle-list .aisle-row").nth(0).locator(".aisle-move[data-dir='1']");
    record(`${tag}: aisle rows have up/down buttons`, (await down.count()) > 0, "missing Move down");
    if (await down.count()) await tapOrClick(page, down, touch);
    await page.waitForTimeout(200);
    const firstAfter = (await page.locator("#aisle-list .aisle-row .aisle-name").nth(0).textContent()) || "";
    record(
      `${tag}: aisle down button actually reorders`,
      firstAfter && firstBefore && firstAfter !== firstBefore,
      `before="${firstBefore}" after="${firstAfter}"`,
    );
    await page.screenshot({ path: join(OUT, `${tag}-03-aisle-reorder.png`) });
    const closeMenu = page.locator("#sheet [data-close]").first();
    if (await closeMenu.count()) await tapOrClick(page, closeMenu, touch);
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const art = [...document.querySelectorAll("#running-low .item")].find((el) => /pasta/i.test(el.textContent || ""));
      const b = art && art.querySelector("[data-nudge-never]");
      if (b) {
        b.scrollIntoView({ block: "center" });
        b.click();
      }
    });
    await page.waitForFunction(() => {
      const el = document.getElementById("running-low");
      return !el || !/pasta/i.test(el.textContent || "");
    }, { timeout: 8000 }).catch(() => {});
    await tapOrClick(page, page.locator("#menu-btn"), touch);
    await page.waitForSelector("#nudge-sec", { timeout: 8000 }).catch(() => {});
    await page.locator("#nudge-sec").scrollIntoViewIfNeeded().catch(() => {});
    const muted = (await page.locator("#nudge-sec").textContent().catch(() => "")) || "";
    record(`${tag}: Menu lists never-ask items to undo`, /Ask again/.test(muted) && /pasta|Restock nudges/i.test(muted), muted.slice(0, 160));
    record(`${tag}: Menu lists item aliases to undo`, /Undo/.test(muted) && /shredded lettuce|Same as/i.test(muted), muted.slice(0, 200));
    await page.screenshot({ path: join(OUT, `${tag}-05-nudge-menu.png`) });
    await page.waitForFunction(() => {
      const t = document.getElementById("toast");
      return !t || t.classList.contains("hidden");
    }, { timeout: 6000 }).catch(() => {});
    const undoBtn = page.locator("#nudge-sec [data-alias-undo]").first();
    if (await undoBtn.count()) await tapOrClick(page, undoBtn, touch);
    await page.waitForFunction(() => {
      const t = document.getElementById("toast");
      return t && !t.classList.contains("hidden") && /undid/i.test(t.textContent || "");
    }, { timeout: 8000 }).catch(() => {});
    const toastOver = await page.evaluate(() => {
      const t = document.getElementById("toast");
      const sheet = document.getElementById("sheet");
      if (!t || t.classList.contains("hidden")) return { ok: false, why: "hidden" };
      const tr = t.getBoundingClientRect();
      const z = parseFloat(getComputedStyle(t).zIndex) || 0;
      const sz = sheet && !sheet.classList.contains("hidden") ? parseFloat(getComputedStyle(sheet).zIndex) || 0 : 0;
      return { ok: z > sz && tr.height > 8 && /undid/i.test(t.textContent || ""), z, sz, text: (t.textContent || "").slice(0, 80) };
    });
    record(`${tag}: Undid alias toast is visible over Menu`, !!toastOver.ok, `z=${toastOver.z} sheetZ=${toastOver.sz} text="${toastOver.text || ""}" ${toastOver.why || ""}`.trim());
    await page.screenshot({ path: join(OUT, `${tag}-07-alias-undo.png`) });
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
