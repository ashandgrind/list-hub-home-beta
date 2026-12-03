// Stale boot shell (Magic/Password auth, old scan-btn / voice-chips, no barcode nodes)
// must self-upgrade instead of crashing on null.onclick.
// Run: node scripts/build.mjs && node scripts/verify-stale-shell.mjs   (OUT=dir for screenshots)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const dist = "dist";
const OUT = process.env.OUT || "tests/agent-local/out";
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(dist, "index.html"))) throw new Error("run node scripts/build.mjs first");

const REQUIRED_IDS = [
  "login-email", "magic-btn", "barcode-btn", "scan-modal", "scan-close",
  "scan-file-btn", "scan-video", "scan-hint", "toast", "voice-confirm"
];

const appSrc = readFileSync("app.js", "utf8");
const indexSrc = readFileSync("index.html", "utf8");
const distIndex = readFileSync(join(dist, "index.html"), "utf8");

const results = [];
const record = (name, ok, why = "") => results.push([name, ok ? "PASS" : "FAIL", ok ? "" : why]);

record("app.js lists REQUIRED_IDS and upgrades a missing-id shell",
  /var REQUIRED_IDS = \[/.test(appSrc) && /function missingRequiredId\(/.test(appSrc) && /fetch\("index\.html/.test(appSrc) && /document\.write\(html\)/.test(appSrc),
  "upgrade helpers missing from app.js");
record("index.html is tagged data-lh-shell=voice-barcode-v1",
  /data-lh-shell="voice-barcode-v1"/.test(indexSrc), "missing data-lh-shell on index.html");
for (const id of REQUIRED_IDS) {
  record(`index.html includes id="${id}"`, new RegExp(`id="${id}"`).test(indexSrc), `id ${id} not in index.html`);
}

function makeStale(html) {
  // Live-shaped boot shell from Sept 2026: auth present, barcode/voice nodes not.
  return html
    .replace(/\sdata-lh-shell="voice-barcode-v1"/, "")
    .replace(/id="barcode-btn"/, 'id="scan-btn"')
    .replace(/id="voice-confirm"/, 'id="voice-chips"')
    .replace(/<div id="scan-modal"[\s\S]*?<\/div>\s*<\/div>\s*<\/body>/, "</body>");
}

const staleHtml = makeStale(distIndex);
record("stale fixture still has Magic/Password auth ids",
  /id="login-email"/.test(staleHtml) && /id="magic-btn"/.test(staleHtml) && /id="pw-signin-btn"/.test(staleHtml),
  "stale html lost auth");
record("stale fixture is missing barcode-btn and scan-modal (the live crash shape)",
  !/id="barcode-btn"/.test(staleHtml) && /id="scan-btn"/.test(staleHtml) && !/id="scan-modal"/.test(staleHtml) && !/data-lh-shell/.test(staleHtml),
  "stale html still has current ids");

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const site = createServer((req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith("/listhub/")) url = url.slice("/listhub".length) || "/";
  if (url === "/") url = "/index.html";
  if (url === "/stale.html") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(staleHtml);
    return;
  }
  const file = join(dist, url.replace(/^\/+/, ""));
  if (!existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => site.listen(4192, "127.0.0.1", r));
const GOOD = "http://127.0.0.1:4192/listhub/";
const STALE = "http://127.0.0.1:4192/listhub/stale.html";

function isCrash(err) {
  return /Cannot set properties of null|setting 'onclick'|null is not an object/i.test(String(err || ""));
}

async function run(tag, url, expectUpgrade) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  await context.route("https://dphkvcdohqsvefbdhsfx.supabase.co/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" } });
    }
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const email = document.getElementById("login-email");
      const magic = document.getElementById("magic-btn");
      const barcode = document.getElementById("barcode-btn");
      const err = document.getElementById("gate-error");
      return (email && magic && barcode) || (err && !err.classList.contains("hidden") && /Failed to load app/.test(err.textContent || ""));
    }, null, { timeout: 15000 }).catch(() => {});

    const info = await page.evaluate(() => ({
      shell: document.documentElement.getAttribute("data-lh-shell"),
      login: !!document.getElementById("login-email"),
      magic: !!document.getElementById("magic-btn"),
      barcode: !!document.getElementById("barcode-btn"),
      scanBtn: !!document.getElementById("scan-btn"),
      scanModal: !!document.getElementById("scan-modal"),
      loadError: (document.getElementById("gate-error") || {}).textContent || "",
      loginVisible: !!(document.getElementById("login-email") && document.getElementById("login-email").offsetParent)
    }));

    const crash = errors.filter(isCrash);
    record(`${tag}: no null.onclick / Cannot set properties of null crash`, crash.length === 0, errors.join(" | "));
    record(`${tag}: Magic/Password login form is present`, info.login && info.magic, JSON.stringify(info));
    if (expectUpgrade) {
      record(`${tag}: stale scan-btn shell upgraded to voice-barcode-v1 with barcode-btn`,
        info.shell === "voice-barcode-v1" && info.barcode && info.scanModal && !info.scanBtn,
        JSON.stringify(info));
    } else {
      record(`${tag}: current index.html already has voice-barcode-v1`,
        info.shell === "voice-barcode-v1" && info.barcode, JSON.stringify(info));
    }

    if (info.login && info.magic) {
      await page.locator("#login-email").waitFor({ state: "visible", timeout: 8000 });
      const pwTab = page.locator('.auth-tab[data-auth="password"]');
      await pwTab.click();
      await page.waitForTimeout(200);
      const pwVisible = await page.locator("#pw-email").isVisible().catch(() => false);
      const magicHidden = await page.locator("#login-email").isVisible().catch(() => true);
      record(`${tag}: Password tab still works after boot`, pwVisible && !magicHidden, `pw ${pwVisible} magic still ${magicHidden}`);
      await page.locator('.auth-tab[data-auth="magic"]').click();
      await page.waitForTimeout(200);
      record(`${tag}: Email link tab comes back`, await page.locator("#login-email").isVisible().catch(() => false), "magic form hidden");
    }
    record(`${tag}: no Failed to load app error`, !/Failed to load app/.test(info.loadError), info.loadError);
    await page.screenshot({ path: join(OUT, `stale-shell-${tag}.png`) });
    record(`${tag}: no unexpected page errors`, errors.length === 0, errors.join(" | "));
  } catch (e) {
    record(`${tag}: run completed`, false, String(e.message || e).split("\n")[0]);
  } finally {
    await browser.close();
  }
}

await run("current-index", GOOD, false);
await run("stale-scan-btn-shell", STALE, true);
site.close();
for (const [n, s, w] of results) console.log(`${s}  ${n}${w ? `  (${w})` : ""}`);
const failed = results.filter((r) => r[1] === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed; screenshots in ${OUT}`);
process.exit(failed ? 1 : 0);
