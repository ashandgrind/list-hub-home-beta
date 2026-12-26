// Mobile re-login: stale #access_token must not wipe a saved session, and the
// Email-link tab offers a 6-digit verifyOtp code in the same browser.
// Real Chromium. Supabase HTTP is mocked; the page uses real supabase-js.
// Run: SUPABASE_URL=https://example.supabase.co SUPABASE_ANON_KEY=test-anon \
//      node scripts/build.mjs && node scripts/verify-auth-otp-ui.mjs
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const dist = "dist";
const OUT = process.env.OUT || "tests/agent-local/out";
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(dist, "index.html"))) throw new Error("run node scripts/build.mjs first");

const distIndex = readFileSync(join(dist, "index.html"), "utf8");
const cfgName = (distIndex.match(/assets\/config\.[^"]+\.js/) || [])[0];
if (!cfgName) throw new Error("dist/index.html is missing hashed config.js");
const cfgSrc = readFileSync(join(dist, cfgName), "utf8");
if (!/https:\/\/example\.supabase\.co/.test(cfgSrc)) {
  throw new Error("rebuild with SUPABASE_URL=https://example.supabase.co SUPABASE_ANON_KEY=test-anon");
}

const NOW = Math.floor(Date.now() / 1000);
function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}
function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.sig`;
}
function userBlob(id, email) {
  return {
    id, aud: "authenticated", role: "authenticated", email,
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { provider: "email" },
    user_metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z"
  };
}
const LIVE_JWT = jwt({
  iss: "https://example.supabase.co/auth/v1",
  sub: "u-live", email: "member@example.test",
  exp: NOW + 7200, role: "authenticated", aud: "authenticated"
});
const STALE_JWT = jwt({
  iss: "https://example.supabase.co/auth/v1",
  sub: "u-stale", email: "member@example.test",
  exp: NOW - 7200, role: "authenticated", aud: "authenticated"
});
const OTP_JWT = jwt({
  iss: "https://example.supabase.co/auth/v1",
  sub: "u-otp", email: "member@example.test",
  exp: NOW + 3600, role: "authenticated", aud: "authenticated"
});
const LIVE_SESSION = {
  access_token: LIVE_JWT,
  token_type: "bearer",
  expires_in: 7200,
  expires_at: NOW + 7200,
  refresh_token: "live-refresh",
  user: userBlob("u-live", "member@example.test")
};
const OTP_SESSION = {
  access_token: OTP_JWT,
  token_type: "bearer",
  expires_in: 3600,
  expires_at: NOW + 3600,
  refresh_token: "otp-refresh",
  user: userBlob("u-otp", "member@example.test")
};
const BOOT = {
  member: { group_id: "hh1", household_id: "hh1", email: "member@example.test", display_name: "Chris", role: "owner", user_id: "u-live" },
  group: { id: "hh1", name: "Test Home" },
  household: { id: "hh1", name: "Test Home" },
  groups: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
  households: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
  areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0 }],
  stores: [],
  lists: [{ id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z" }],
  items: [{ id: "i1", list_id: "l-needs", name: "Milk", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local" }],
  history: [],
  prefs: [],
  cats: {},
  trips: []
};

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
await new Promise((r) => site.listen(4193, "127.0.0.1", r));
const APP = "http://127.0.0.1:4193/listhub/";
const EMAIL = "member@example.test";

const results = [];
const record = (name, ok, why = "") => results.push([name, ok ? "PASS" : "FAIL", ok ? "" : why]);

async function tapOrClick(page, sel, touch) {
  const loc = page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded({ timeout: 5000 });
  const box = await loc.boundingBox({ timeout: 5000 });
  if (!box) throw new Error(`${sel} has no box`);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
}

function corsJson(route, status, body) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" },
    body: JSON.stringify(body)
  });
}

async function installRoutes(context, state) {
  await context.route("https://example.supabase.co/**", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === "OPTIONS") {
      return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" } });
    }
    const auth = String(req.headers()["authorization"] || "");
    if (u.pathname.endsWith("/auth/v1/user")) {
      if (auth.includes(STALE_JWT)) {
        state.staleUserHits++;
        return corsJson(route, 403, { error: "invalid_jwt", message: "bad_jwt" });
      }
      const user = auth.includes(OTP_JWT) ? OTP_SESSION.user : LIVE_SESSION.user;
      return corsJson(route, 200, user);
    }
    if (u.pathname.endsWith("/auth/v1/otp")) {
      state.otpCalls++;
      return corsJson(route, 200, {});
    }
    if (u.pathname.endsWith("/auth/v1/verify")) {
      let body = {};
      try { body = req.postDataJSON() || {}; } catch (e) { body = {}; }
      state.verifyCalls.push(body);
      if (state.verifyOk && body.token === "123456" && body.type === "email") {
        return corsJson(route, 200, OTP_SESSION);
      }
      return corsJson(route, 401, { error: "otp_expired", msg: "Token has expired or is invalid" });
    }
    if (u.pathname.includes("/auth/v1/token")) {
      return corsJson(route, 200, LIVE_SESSION);
    }
    if (u.pathname.endsWith("/rpc/lh_auth_hint")) {
      return corsJson(route, 200, { member: true, invited: false, account: true, password_set: false });
    }
    if (u.pathname.endsWith("/rpc/lh_bootstrap")) {
      state.bootCalls++;
      const boot = Object.assign({}, BOOT);
      if (auth.includes(OTP_JWT)) boot.member = Object.assign({}, BOOT.member, { user_id: "u-otp" });
      return corsJson(route, 200, boot);
    }
    if (u.pathname.endsWith("/rpc/lh_self_serve_signup")) return corsJson(route, 200, false);
    return corsJson(route, 200, {});
  });
}

async function layoutCheck(page, label) {
  const lay = await page.evaluate(() => {
    const de = document.documentElement;
    const card = document.querySelector(".gate-card");
    const r = card ? card.getBoundingClientRect() : null;
    return {
      vw: window.innerWidth,
      sw: de.scrollWidth,
      bodySw: document.body.scrollWidth,
      cardRight: r ? r.right : 0,
      cardWidth: r ? r.width : 0
    };
  });
  record(`${label}: no horizontal overflow at 390px`,
    lay.sw <= lay.vw + 1 && lay.bodySw <= lay.vw + 1 && lay.cardRight <= lay.vw + 1,
    JSON.stringify(lay));
}

async function runExpiredHash() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  const state = { staleUserHits: 0, otpCalls: 0, verifyCalls: [], bootCalls: 0, verifyOk: false };
  await installRoutes(context, state);
  await context.addInitScript(({ key, session }) => {
    try { localStorage.setItem(key, session); } catch (e) {}
  }, { key: "sb-example-auth-token", session: JSON.stringify(LIVE_SESSION) });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const hash = `#access_token=${encodeURIComponent(STALE_JWT)}&expires_at=${NOW - 7200}&expires_in=3600&refresh_token=stale-refresh&token_type=bearer&type=magiclink`;
  try {
    await page.goto(APP + hash, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const app = document.getElementById("app");
      return app && !app.classList.contains("hidden");
    }, null, { timeout: 15000 }).catch(() => {});
    const info = await page.evaluate(() => ({
      hash: location.hash,
      stored: localStorage.getItem("sb-example-auth-token") || "",
      appHidden: !document.getElementById("app") || document.getElementById("app").classList.contains("hidden"),
      gateHidden: !document.getElementById("gate") || document.getElementById("gate").classList.contains("hidden"),
      who: (document.getElementById("who-line") || {}).textContent || ""
    }));
    let storedOk = false;
    try {
      const sess = JSON.parse(info.stored);
      storedOk = sess && sess.refresh_token === "live-refresh" && sess.access_token === LIVE_JWT;
    } catch (e) {}
    record("expired hash while signed in: fragment stripped from location.hash", info.hash === "" || !/access_token=/.test(info.hash), `hash "${info.hash}"`);
    record("expired hash while signed in: saved session is not wiped", storedOk, `stored ${info.stored.slice(0, 80)}`);
    record("expired hash while signed in: user stays signed in", !info.appHidden && info.gateHidden, JSON.stringify({ appHidden: info.appHidden, gateHidden: info.gateHidden, who: info.who }));
    record("expired hash while signed in: supabase-js did not GET /user with the stale JWT", state.staleUserHits === 0, `stale hits ${state.staleUserHits}`);
    record("expired hash while signed in: no page errors", errors.length === 0, errors.join(" | "));
    await page.screenshot({ path: join(OUT, "auth-otp-expired-hash.png") });
  } catch (e) {
    record("expired hash while signed in: run completed", false, String(e.message || e).split("\n")[0]);
  } finally {
    await browser.close();
  }
}

async function runOtpUi() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  const state = { staleUserHits: 0, otpCalls: 0, verifyCalls: [], bootCalls: 0, verifyOk: false };
  await installRoutes(context, state);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(APP, { waitUntil: "domcontentloaded" });
    await page.locator("#login-email").waitFor({ state: "visible", timeout: 15000 });
    await layoutCheck(page, "sign-in card");

    await tapOrClick(page, "#login-email", true);
    await page.keyboard.type(EMAIL);
    await tapOrClick(page, "#magic-btn", true);
    await page.waitForFunction(() => {
      const s = document.getElementById("magic-sent");
      return s && !s.classList.contains("hidden");
    }, null, { timeout: 8000 }).catch(() => {});
    const sentVisible = await page.locator("#magic-sent").isVisible().catch(() => false);
    const otpVisible = await page.locator("#login-otp").isVisible().catch(() => false);
    const verifyVisible = await page.locator("#otp-verify-btn").isVisible().catch(() => false);
    record("requesting an email sign-in link shows the 6-digit code input", sentVisible && otpVisible && verifyVisible, `sent ${sentVisible} otp ${otpVisible} verify ${verifyVisible}`);
    const attrs = await page.locator("#login-otp").evaluate((el) => ({
      inputmode: el.getAttribute("inputmode"),
      autocomplete: el.getAttribute("autocomplete"),
      maxlength: el.getAttribute("maxlength"),
      pattern: el.getAttribute("pattern")
    }));
    record("code input is numeric one-time-code maxlength 6",
      attrs.inputmode === "numeric" && attrs.autocomplete === "one-time-code" && attrs.maxlength === "6" && attrs.pattern === "[0-9]*",
      JSON.stringify(attrs));
    await layoutCheck(page, "code-entry card");
    await page.screenshot({ path: join(OUT, "auth-otp-code-entry.png") });

    state.verifyOk = false;
    await tapOrClick(page, "#login-otp", true);
    await page.keyboard.type("000000");
    await tapOrClick(page, "#otp-verify-btn", true);
    await page.waitForFunction(() => {
      const e = document.getElementById("gate-error");
      return e && !e.classList.contains("hidden");
    }, null, { timeout: 8000 }).catch(() => {});
    const err = await page.locator("#gate-error").innerText().catch(() => "");
    const stillOtp = await page.locator("#login-otp").isVisible().catch(() => false);
    const stillVerify = await page.locator("#otp-verify-btn").isEnabled().catch(() => false);
    record("invalid code shows an inline error", /wrong or has expired|invalid/i.test(err), `error "${err}"`);
    record("invalid code keeps the code form usable", stillOtp && stillVerify, `otp ${stillOtp} enabled ${stillVerify}`);
    record("invalid verifyOtp used type=email",
      state.verifyCalls.some((c) => c && c.email === EMAIL && c.token === "000000" && c.type === "email"),
      JSON.stringify(state.verifyCalls));

    state.verifyOk = true;
    await page.locator("#login-otp").fill("");
    await tapOrClick(page, "#login-otp", true);
    await page.keyboard.type("123456");
    await tapOrClick(page, "#otp-verify-btn", true);
    await page.waitForFunction(() => {
      const app = document.getElementById("app");
      return app && !app.classList.contains("hidden");
    }, null, { timeout: 15000 }).catch(() => {});
    const signedIn = await page.evaluate(() => {
      const app = document.getElementById("app");
      return !!(app && !app.classList.contains("hidden"));
    });
    record("valid 6-digit code calls verifyOtp({ email, token, type: \"email\" }) and signs in",
      signedIn && state.verifyCalls.some((c) => c && c.email === EMAIL && c.token === "123456" && c.type === "email"),
      `signedIn ${signedIn} calls ${JSON.stringify(state.verifyCalls)} boot ${state.bootCalls}`);
    record("otp ui: no page errors", errors.length === 0, errors.join(" | "));
    await page.screenshot({ path: join(OUT, "auth-otp-signed-in.png") });
  } catch (e) {
    record("otp ui: run completed", false, String(e.message || e).split("\n")[0]);
  } finally {
    await browser.close();
  }
}

await runExpiredHash();
await runOtpUi();
site.close();
for (const [n, s, w] of results) console.log(`${s}  ${n}${w ? `  (${w})` : ""}`);
const failed = results.filter((r) => r[1] === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed; screenshots in ${OUT}`);
process.exit(failed ? 1 : 0);
