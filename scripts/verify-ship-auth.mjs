// Ship-test standard for iPhone re-login (PR #34).
// Viewports, auth paths, interaction, layout. Real Playwright.
// Supabase HTTP is intercepted — no live emails.
//
// Local:  SUPABASE_URL=https://example.supabase.co SUPABASE_ANON_KEY=test-anon \
//         node scripts/build.mjs && node scripts/verify-ship-auth.mjs
// Preview: PREVIEW_URL='https://….vercel.app/?_vercel_share=…' node scripts/verify-ship-auth.mjs
// Mutation: MUTATE=stale-hash node scripts/verify-ship-auth.mjs   (must exit 1)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium, webkit } from "playwright";

const OUT = process.env.OUT || "/opt/cursor/artifacts/ship-auth";
mkdirSync(OUT, { recursive: true });
mkdirSync(join(OUT, "screens"), { recursive: true });
mkdirSync(join(OUT, "video"), { recursive: true });

const PREVIEW = (process.env.PREVIEW_URL || "").trim();
const MUTATE = (process.env.MUTATE || "").trim();
const EMAIL = "member@example.test";
const NOW = Math.floor(Date.now() / 1000);

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36";

const VIEWPORTS = [
  { id: "1440x900", engine: "chromium", width: 1440, height: 900, touch: false, mobile: false, dpr: 1 },
  { id: "1024x768", engine: "chromium", width: 1024, height: 768, touch: false, mobile: false, dpr: 1 },
  { id: "820x1180", engine: "webkit", width: 820, height: 1180, touch: true, mobile: true, dpr: 2 },
  { id: "1180x820", engine: "webkit", width: 1180, height: 820, touch: true, mobile: true, dpr: 2 },
  { id: "390x844-webkit-iphone", engine: "webkit", width: 390, height: 844, touch: true, mobile: true, dpr: 3, ua: IPHONE_UA },
  { id: "390x844-chromium-android", engine: "chromium", width: 390, height: 844, touch: true, mobile: true, dpr: 2.75, ua: ANDROID_UA },
  { id: "360x640", engine: "chromium", width: 360, height: 640, touch: true, mobile: true, dpr: 2 }
];

const SCENARIOS = [
  "layout_signin",
  "layout_otp",
  "magic_link_signin",
  "otp_signin",
  "sign_out",
  "expired_session",
  "stale_hash_relogin",
  "wrong_code",
  "expired_code",
  "resend_code",
  "double_submit",
  "back_midflow",
  "refresh_midflow",
  "second_tab",
  "slow_fast_taps",
  "repeat_signin_5x",
  "rotate_resize",
  "keyboard_focus"
];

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
const LIVE_JWT = jwt({ iss: "https://example.supabase.co/auth/v1", sub: "u-live", email: EMAIL, exp: NOW + 7200, role: "authenticated", aud: "authenticated" });
const STALE_JWT = jwt({ iss: "https://example.supabase.co/auth/v1", sub: "u-stale", email: EMAIL, exp: NOW - 7200, role: "authenticated", aud: "authenticated" });
const OTP_JWT = jwt({ iss: "https://example.supabase.co/auth/v1", sub: "u-otp", email: EMAIL, exp: NOW + 3600, role: "authenticated", aud: "authenticated" });
const EXPIRED_JWT = jwt({ iss: "https://example.supabase.co/auth/v1", sub: "u-live", email: EMAIL, exp: NOW - 120, role: "authenticated", aud: "authenticated" });
const REFRESHED_JWT = jwt({ iss: "https://example.supabase.co/auth/v1", sub: "u-live", email: EMAIL, exp: NOW + 7200, role: "authenticated", aud: "authenticated" });

function session(access, refresh, exp, userId) {
  return {
    access_token: access,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    refresh_token: refresh,
    user: userBlob(userId, EMAIL)
  };
}
const LIVE_SESSION = session(LIVE_JWT, "live-refresh", NOW + 7200, "u-live");
const OTP_SESSION = session(OTP_JWT, "otp-refresh", NOW + 3600, "u-otp");
const REFRESHED_SESSION = session(REFRESHED_JWT, "live-refresh", NOW + 7200, "u-live");
const EXPIRED_SESSION = session(EXPIRED_JWT, "live-refresh", NOW - 120, "u-live");

const BOOT = {
  member: { group_id: "hh1", household_id: "hh1", email: EMAIL, display_name: "Chris", role: "owner", user_id: "u-live" },
  group: { id: "hh1", name: "Test Home" },
  household: { id: "hh1", name: "Test Home" },
  groups: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
  households: [{ id: "hh1", name: "Test Home", role: "owner", active: true }],
  areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0 }],
  stores: [],
  lists: [
    { id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z" },
    { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z" }
  ],
  items: [{ id: "i1", list_id: "l-needs", name: "Milk", qty: null, status: "needed", created_by: "Chris", category: "Food", category_source: "local" }],
  history: [], prefs: [], cats: {}, trips: []
};

function storageKeyFromUrl(supabaseUrl) {
  try {
    const host = new URL(supabaseUrl).hostname;
    const ref = host.split(".")[0];
    return `sb-${ref}-auth-token`;
  } catch (e) {
    return "sb-example-auth-token";
  }
}

let APP = PREVIEW;
let SUPA_HOST = "example.supabase.co";
let STORAGE_KEY = "sb-example-auth-token";
let localServer = null;

async function startLocal() {
  const dist = "dist";
  if (!existsSync(join(dist, "index.html"))) throw new Error("run node scripts/build.mjs first");
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  localServer = createServer((req, res) => {
    let url = decodeURIComponent((req.url || "/").split("?")[0]);
    if (url.startsWith("/listhub/")) url = url.slice("/listhub".length) || "/";
    if (url === "/") url = "/index.html";
    const file = join(dist, url.replace(/^\/+/, ""));
    if (!existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => localServer.listen(4197, "127.0.0.1", r));
  APP = "http://127.0.0.1:4197/listhub/";
  STORAGE_KEY = "sb-example-auth-token";
  SUPA_HOST = "example.supabase.co";
}

function corsJson(route, status, body) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" },
    body: JSON.stringify(body)
  });
}

function freshState() {
  return {
    staleUserHits: 0,
    otpCalls: 0,
    verifyCalls: [],
    refreshCalls: 0,
    logoutCalls: 0,
    bootCalls: 0,
    verifyOk: false,
    verifyExpireNext: false,
    refreshOk: true
  };
}

async function installRoutes(context, state) {
  const pattern = PREVIEW ? "**://*.supabase.co/**" : `https://${SUPA_HOST}/**`;
  await context.route(pattern, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === "OPTIONS") {
      return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" } });
    }
    const auth = String(req.headers()["authorization"] || "");
    if (u.pathname.endsWith("/auth/v1/user")) {
      if (auth.includes(STALE_JWT) || auth.includes(EXPIRED_JWT)) {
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
      if (state.verifyExpireNext) {
        state.verifyExpireNext = false;
        return corsJson(route, 401, { error: "otp_expired", msg: "Token has expired or is invalid" });
      }
      if (state.verifyOk && body.token === "123456" && body.type === "email") {
        return corsJson(route, 200, OTP_SESSION);
      }
      return corsJson(route, 401, { error: "otp_expired", msg: "Token has expired or is invalid" });
    }
    if (u.pathname.includes("/auth/v1/token")) {
      state.refreshCalls++;
      if (state.refreshOk) return corsJson(route, 200, REFRESHED_SESSION);
      return corsJson(route, 401, { error: "invalid_grant", msg: "Invalid Refresh Token" });
    }
    if (u.pathname.endsWith("/auth/v1/logout")) {
      state.logoutCalls++;
      return corsJson(route, 204, {});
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

const results = []; // { vp, scenario, status, why }
function rec(vp, scenario, ok, why) {
  results.push({ vp, scenario, status: ok ? "PASS" : "FAIL", why: ok ? "" : (why || "") });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`${tag}  [${vp}] ${scenario}${why && !ok ? `  (${why})` : ""}`);
}

async function tapOrClick(page, sel, touch) {
  const loc = page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded({ timeout: 5000 });
  const box = await loc.boundingBox({ timeout: 5000 });
  if (!box) throw new Error(`${sel} has no box`);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

function realErrors(list) {
  return (list || []).filter((s) => {
    if (/Failed to preconnect/i.test(s)) return false;
    if (/Failed to load resource: the server responded with a status of 401/i.test(s)) return false;
    if (/net::ERR_/i.test(s)) return false;
    return true;
  });
}
async function waitGate(page) {
  await page.locator("#login-email").waitFor({ state: "visible", timeout: 15000 });
}
async function waitAppOrGate(page) {
  await page.waitForFunction(() => {
    const app = document.getElementById("app");
    const email = document.getElementById("login-email");
    const appOn = app && !app.classList.contains("hidden");
    const emailOn = email && !!(email.offsetParent || (email.getClientRects && email.getClientRects().length));
    return appOn || emailOn;
  }, null, { timeout: 15000 });
}
async function waitApp(page) {
  await page.waitForFunction(() => {
    const app = document.getElementById("app");
    return app && !app.classList.contains("hidden");
  }, null, { timeout: 15000 });
}
async function waitOtp(page) {
  await page.waitForFunction(() => {
    const s = document.getElementById("magic-sent");
    return s && !s.classList.contains("hidden");
  }, null, { timeout: 8000 });
}

async function layout(page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    const card = document.querySelector(".gate-card") || document.getElementById("app");
    const r = card ? card.getBoundingClientRect() : null;
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      sw: de.scrollWidth,
      bodySw: document.body.scrollWidth,
      cardRight: r ? r.right : 0,
      clipped: r ? (r.right > window.innerWidth + 1 || r.left < -1) : false
    };
  });
}
function layoutOk(lay) {
  return lay.sw <= lay.vw + 1 && lay.bodySw <= lay.vw + 1 && !lay.clipped;
}

async function sendMagic(page, touch) {
  await waitGate(page);
  await page.locator("#login-email").fill(EMAIL);
  await tapOrClick(page, "#magic-btn", touch);
  await waitOtp(page);
}

async function signedIn(page) {
  return page.evaluate(() => {
    const app = document.getElementById("app");
    const gate = document.getElementById("gate");
    return !!(app && !app.classList.contains("hidden") && gate && gate.classList.contains("hidden"));
  });
}

async function shot(page, name) {
  const path = join(OUT, "screens", name + ".png");
  await page.screenshot({ path, fullPage: false });
  return path;
}

async function openPage(context, hash) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push("console.error " + msg.text());
  });
  page._lhErrors = errors;
  await page.goto((APP || "/") + (hash || ""), { waitUntil: "domcontentloaded", timeout: 30000 });
  return page;
}

function engineLaunch(vp) {
  return vp.engine === "webkit" ? webkit : chromium;
}

async function withContext(vp, fn, extra) {
  extra = extra || {};
  const browser = await engineLaunch(vp).launch();
  const state = freshState();
  if (extra.state) Object.assign(state, extra.state);
  const opts = {
    viewport: { width: vp.width, height: vp.height },
    hasTouch: vp.touch,
    isMobile: !!vp.mobile,
    deviceScaleFactor: vp.dpr || 1,
    userAgent: vp.ua
  };
  if (extra.recordVideo) {
    opts.recordVideo = { dir: join(OUT, "video"), size: { width: vp.width, height: vp.height } };
  }
  const context = await browser.newContext(opts);
  await installRoutes(context, state);
  if (MUTATE === "stale-hash") {
    await context.addInitScript(() => {
      let inner = null;
      Object.defineProperty(window, "LHAuthUrl", {
        configurable: true,
        set: function (v) {
          inner = v;
          if (inner && typeof inner.prepareFromWindow === "function") {
            inner.prepareFromWindow = function () {
              return { action: "none", kept: false, stripped: false, recovery: false, error: "", reason: "mutated" };
            };
          }
        },
        get: function () { return inner; }
      });
    });
  }
  if (extra.session) {
    await context.addInitScript(({ key, session }) => {
      try { localStorage.setItem(key, session); } catch (e) {}
    }, { key: STORAGE_KEY, session: JSON.stringify(extra.session) });
  }
  try {
    return await fn(context, state);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function runScenario(vp, scenario) {
  const touch = vp.touch;
  const phoneShot = vp.id === "390x844-webkit-iphone";

  if (scenario === "layout_signin") {
    await withContext(vp, async (context) => {
      const page = await openPage(context);
      await waitGate(page);
      const lay = await layout(page);
      rec(vp.id, scenario, layoutOk(lay) && !realErrors(page._lhErrors).length, JSON.stringify({ lay, errors: page._lhErrors }));
      if (phoneShot) await shot(page, "phone-code-flow-before");
      await page.close();
    });
    return;
  }

  if (scenario === "layout_otp") {
    await withContext(vp, async (context, state) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      const lay = await layout(page);
      const otp = await page.locator("#login-otp").isVisible();
      rec(vp.id, scenario, layoutOk(lay) && otp && !realErrors(page._lhErrors).length, JSON.stringify({ lay, otp, errors: page._lhErrors, otpCalls: state.otpCalls }));
      if (phoneShot) await shot(page, "phone-code-flow-otp");
      await page.close();
    });
    return;
  }

  if (scenario === "magic_link_signin") {
    await withContext(vp, async (context) => {
      const hash = `#access_token=${encodeURIComponent(LIVE_JWT)}&expires_at=${NOW + 3600}&expires_in=3600&refresh_token=hash-refresh&token_type=bearer&type=magiclink`;
      const page = await openPage(context, hash);
      await waitApp(page).catch(() => {});
      const info = await page.evaluate(() => ({
        hash: location.hash,
        in: !!(document.getElementById("app") && !document.getElementById("app").classList.contains("hidden"))
      }));
      rec(vp.id, scenario, info.in && (!info.hash || !/access_token=/.test(info.hash)) && !realErrors(page._lhErrors).length,
        JSON.stringify({ info, errors: page._lhErrors }));
      if (phoneShot) await shot(page, "phone-magic-link-signed-in");
      await page.close();
    });
    return;
  }

  if (scenario === "otp_signin") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.locator("#login-otp").fill("123456");
      await tapOrClick(page, "#otp-verify-btn", touch);
      await waitApp(page).catch(() => {});
      const ok = await signedIn(page);
      const called = state.verifyCalls.some((c) => c && c.token === "123456" && c.type === "email");
      rec(vp.id, scenario, ok && called && !realErrors(page._lhErrors).length,
        JSON.stringify({ ok, called, calls: state.verifyCalls, errors: page._lhErrors }));
      if (phoneShot) await shot(page, "phone-code-flow-after");
      await page.close();
    });
    return;
  }

  if (scenario === "sign_out") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.locator("#login-otp").fill("123456");
      await tapOrClick(page, "#otp-verify-btn", touch);
      await waitApp(page);
      await tapOrClick(page, "#signout-btn", touch);
      await waitGate(page).catch(() => {});
      const gate = await page.locator("#login-email").isVisible().catch(() => false);
      rec(vp.id, scenario, gate && !realErrors(page._lhErrors).length, JSON.stringify({ gate, logout: state.logoutCalls, errors: page._lhErrors }));
      await page.close();
    }, { session: null });
    return;
  }

  if (scenario === "expired_session") {
    await withContext(vp, async (context, state) => {
      const page = await openPage(context);
      await waitApp(page).catch(() => waitGate(page));
      const ok = await signedIn(page);
      rec(vp.id, scenario, ok && state.refreshCalls >= 1 && state.staleUserHits === 0 && !realErrors(page._lhErrors).length,
        JSON.stringify({ ok, refresh: state.refreshCalls, staleHits: state.staleUserHits, errors: page._lhErrors }));
      await page.close();
    }, { session: EXPIRED_SESSION, state: { refreshOk: true } });
    return;
  }

  if (scenario === "stale_hash_relogin") {
    await withContext(vp, async (context, state) => {
      const hash = `#access_token=${encodeURIComponent(STALE_JWT)}&expires_at=${NOW - 7200}&expires_in=3600&refresh_token=stale-refresh&token_type=bearer&type=magiclink`;
      const page = await openPage(context, hash);
      await waitApp(page).catch(() => {});
      const info = await page.evaluate((key) => {
        let stored = "";
        try { stored = localStorage.getItem(key) || ""; } catch (e) {}
        return {
          hash: location.hash,
          stored,
          in: !!(document.getElementById("app") && !document.getElementById("app").classList.contains("hidden"))
        };
      }, STORAGE_KEY);
      let storedOk = false;
      try {
        const sess = JSON.parse(info.stored);
        storedOk = sess && sess.refresh_token === "live-refresh";
      } catch (e) {}
      rec(vp.id, scenario,
        info.in && storedOk && (!info.hash || !/access_token=/.test(info.hash)) && state.staleUserHits === 0 && !realErrors(page._lhErrors).length,
        JSON.stringify({ info: { hash: info.hash, in: info.in, storedOk }, staleHits: state.staleUserHits, errors: page._lhErrors }));
      if (phoneShot) await shot(page, "phone-stale-hash-signed-in");
      await page.close();
    }, { session: LIVE_SESSION });
    return;
  }

  if (scenario === "wrong_code") {
    await withContext(vp, async (context, state) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.locator("#login-otp").fill("000000");
      await tapOrClick(page, "#otp-verify-btn", touch);
      await page.waitForFunction(() => {
        const e = document.getElementById("gate-error");
        return e && !e.classList.contains("hidden") && (e.textContent || "").length > 0;
      }, null, { timeout: 8000 }).catch(() => {});
      const err = await page.locator("#gate-error").innerText().catch(() => "");
      const still = await page.locator("#login-otp").isVisible();
      rec(vp.id, scenario, /wrong or has expired/i.test(err) && still && !realErrors(page._lhErrors).length,
        JSON.stringify({ err, still, errors: page._lhErrors, calls: state.verifyCalls }));
      await page.close();
    });
    return;
  }

  if (scenario === "expired_code") {
    await withContext(vp, async (context, state) => {
      state.verifyExpireNext = true;
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.locator("#login-otp").fill("123456");
      await tapOrClick(page, "#otp-verify-btn", touch);
      await page.waitForFunction(() => {
        const e = document.getElementById("gate-error");
        return e && !e.classList.contains("hidden") && (e.textContent || "").length > 0;
      }, null, { timeout: 8000 }).catch(() => {});
      const err = await page.locator("#gate-error").innerText().catch(() => "");
      const still = await page.locator("#login-otp").isVisible();
      rec(vp.id, scenario, /wrong or has expired/i.test(err) && still && !realErrors(page._lhErrors).length,
        JSON.stringify({ err, still, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "resend_code") {
    await withContext(vp, async (context, state) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      const first = state.otpCalls;
      await tapOrClick(page, "#magic-resend", touch);
      await page.waitForFunction((n) => window.__lh && true, first, { timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
      const info = await page.locator("#gate-info").innerText().catch(() => "");
      const otp = await page.locator("#login-otp").isVisible();
      rec(vp.id, scenario, state.otpCalls >= first + 1 && otp && !realErrors(page._lhErrors).length,
        JSON.stringify({ otpCalls: state.otpCalls, first, info, otp, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "double_submit") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.locator("#login-otp").fill("123456");
      await Promise.all([
        page.locator("#otp-verify-btn").click({ timeout: 5000 }),
        page.locator("#login-otp").press("Enter")
      ]).catch(() => {});
      await waitApp(page).catch(() => {});
      const ok = await signedIn(page);
      const n = state.verifyCalls.length;
      rec(vp.id, scenario, ok && n === 1 && !realErrors(page._lhErrors).length,
        JSON.stringify({ ok, verifyCalls: n, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "back_midflow") {
    await withContext(vp, async (context) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.goBack().catch(() => {});
      await page.waitForTimeout(300);
      const emailVisible = await page.locator("#login-email").isVisible().catch(() => false);
      const otpHidden = !(await page.locator("#magic-sent").isVisible().catch(() => true));
      rec(vp.id, scenario, emailVisible && otpHidden && !realErrors(page._lhErrors).length,
        JSON.stringify({ emailVisible, otpHidden, errors: page._lhErrors, url: page.url() }));
      await page.close();
    });
    return;
  }

  if (scenario === "refresh_midflow") {
    await withContext(vp, async (context) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitGate(page).catch(() => {});
      const emailVisible = await page.locator("#login-email").isVisible().catch(() => false);
      rec(vp.id, scenario, emailVisible && !realErrors(page._lhErrors).length,
        JSON.stringify({ emailVisible, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "second_tab") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const a = await openPage(context);
      await sendMagic(a, touch);
      await a.locator("#login-otp").fill("123456");
      await tapOrClick(a, "#otp-verify-btn", touch);
      await waitApp(a);
      const b = await openPage(context);
      await waitAppOrGate(b);
      const bIn = await signedIn(b);
      await tapOrClick(a, "#signout-btn", touch);
      await waitGate(a);
      await b.reload({ waitUntil: "domcontentloaded" });
      await waitAppOrGate(b);
      const bGate = await b.locator("#login-email").isVisible().catch(() => false);
      rec(vp.id, scenario, bIn && bGate && !realErrors(a._lhErrors).length && !realErrors(b._lhErrors).length,
        JSON.stringify({ bIn, bGate, errors: [...realErrors(a._lhErrors), ...realErrors(b._lhErrors)] }));
      await a.close();
      await b.close();
    });
    return;
  }

  if (scenario === "slow_fast_taps") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const page = await openPage(context);
      await waitGate(page);
      if (touch) {
        const box = await page.locator("#login-email").boundingBox();
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      } else {
        await page.locator("#login-email").click();
      }
      await page.keyboard.type(EMAIL, { delay: 80 });
      await page.waitForTimeout(350);
      await tapOrClick(page, "#magic-btn", touch);
      await waitOtp(page);
      await page.locator("#login-otp").fill("123456");
      await tapOrClick(page, "#otp-verify-btn", touch);
      await waitApp(page).catch(() => {});
      rec(vp.id, scenario, (await signedIn(page)) && !realErrors(page._lhErrors).length, JSON.stringify({ errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "repeat_signin_5x") {
    await withContext(vp, async (context, state) => {
      state.verifyOk = true;
      const page = await openPage(context);
      let rounds = 0;
      for (let i = 0; i < 5; i++) {
        await waitGate(page);
        await page.locator("#login-email").fill(EMAIL);
        await tapOrClick(page, "#magic-btn", touch);
        await waitOtp(page);
        await page.locator("#login-otp").fill("123456");
        await tapOrClick(page, "#otp-verify-btn", touch);
        await waitApp(page);
        await tapOrClick(page, "#signout-btn", touch);
        await waitGate(page);
        rounds++;
      }
      rec(vp.id, scenario, rounds === 5 && !realErrors(page._lhErrors).length, JSON.stringify({ rounds, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "rotate_resize") {
    await withContext(vp, async (context) => {
      const page = await openPage(context);
      await sendMagic(page, touch);
      const swapped = { width: vp.height, height: vp.width };
      await page.setViewportSize(swapped);
      await page.waitForTimeout(200);
      const lay = await layout(page);
      const otp = await page.locator("#login-otp").isVisible();
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(200);
      const lay2 = await layout(page);
      rec(vp.id, scenario, layoutOk(lay) && layoutOk(lay2) && otp && !realErrors(page._lhErrors).length,
        JSON.stringify({ lay, lay2, otp, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  if (scenario === "keyboard_focus") {
    await withContext(vp, async (context) => {
      const page = await openPage(context);
      await waitGate(page);
      await page.locator("#login-email").focus();
      const order = [];
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        const info = await page.evaluate(() => {
          const el = document.activeElement;
          if (!el) return null;
          const cs = getComputedStyle(el);
          const outline = cs.outlineStyle !== "none" && cs.outlineWidth !== "0px";
          const ring = cs.boxShadow.includes("0px") ? cs.boxShadow : cs.boxShadow;
          const border = cs.borderColor;
          return {
            id: el.id || el.getAttribute("data-auth") || el.tagName,
            tag: el.tagName,
            outline,
            boxShadow: ring,
            border
          };
        });
        if (info) order.push(info);
      }
      const ids = order.map((o) => o.id);
      const emailThenBtn = ids.includes("login-email") || ids.includes("magic-btn") || ids.includes("magic");
      const anyFocus = order.some((o) => o.outline || (o.boxShadow && o.boxShadow !== "none") || /91,\s*140,\s*255|59,\s*130,\s*246|91, 140, 255/.test(o.border || ""));
      rec(vp.id, scenario, emailThenBtn && anyFocus && !realErrors(page._lhErrors).length,
        JSON.stringify({ ids, anyFocus, errors: page._lhErrors }));
      await page.close();
    });
    return;
  }

  rec(vp.id, scenario, false, "unknown scenario");
}

function writeMatrix() {
  const vps = VIEWPORTS.map((v) => v.id);
  const lines = [];
  lines.push("# Ship-test matrix — PR #34 auth re-login");
  lines.push("");
  lines.push(`Target: \`${PREVIEW || "local dist"}\``);
  lines.push(`Mutation: \`${MUTATE || "none"}\``);
  lines.push("");
  const header = ["scenario", ...vps].join(" | ");
  const sep = ["---", ...vps.map(() => "---")].join(" | ");
  lines.push("| " + header.split(" | ").join(" | ") + " |");
  lines.push("| " + sep.split(" | ").join(" | ") + " |");
  for (const sc of SCENARIOS) {
    const cells = [sc];
    for (const vp of vps) {
      const hit = results.find((r) => r.vp === vp && r.scenario === sc);
      cells.push(hit ? hit.status : "—");
    }
    lines.push("| " + cells.join(" | ") + " |");
  }
  const fail = results.filter((r) => r.status === "FAIL");
  lines.push("");
  lines.push(`**${results.filter((r) => r.status === "PASS").length}/${results.length} passed**`);
  if (fail.length) {
    lines.push("");
    lines.push("## Failures");
    for (const f of fail) lines.push(`- \`${f.vp}\` / \`${f.scenario}\`: ${f.why}`);
  }
  const md = lines.join("\n") + "\n";
  writeFileSync(join(OUT, "matrix.md"), md);
  writeFileSync("/opt/cursor/artifacts/ship-auth-matrix.md", md);
  return md;
}

async function recordReloginVideo() {
  const vp = VIEWPORTS.find((v) => v.id === "390x844-webkit-iphone");
  const browser = await webkit.launch();
  const state = freshState();
  state.verifyOk = true;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 3,
    userAgent: IPHONE_UA,
    recordVideo: { dir: join(OUT, "video"), size: { width: 390, height: 844 } }
  });
  await installRoutes(context, state);
  await context.addInitScript(({ key, session }) => {
    try { localStorage.setItem(key, session); } catch (e) {}
  }, { key: STORAGE_KEY, session: JSON.stringify(LIVE_SESSION) });
  const page = await context.newPage();
  const stale = `#access_token=${encodeURIComponent(STALE_JWT)}&expires_at=${NOW - 7200}&expires_in=3600&refresh_token=stale-refresh&token_type=bearer&type=magiclink`;
  await page.goto(APP + stale, { waitUntil: "domcontentloaded" });
  await waitApp(page).catch(() => {});
  await page.waitForTimeout(700);
  await tapOrClick(page, "#signout-btn", true);
  await waitGate(page);
  await page.waitForTimeout(400);
  await page.locator("#login-email").fill(EMAIL);
  await tapOrClick(page, "#magic-btn", true);
  await waitOtp(page);
  await page.waitForTimeout(400);
  await page.locator("#login-otp").fill("123456");
  await tapOrClick(page, "#otp-verify-btn", true);
  await waitApp(page);
  await page.waitForTimeout(800);
  const v = page.video();
  await context.close();
  await browser.close();
  if (v) {
    const src = await v.path();
    const dest = "/opt/cursor/artifacts/phone_relogin.webm";
    copyFileSync(src, dest);
    copyFileSync(src, join(OUT, "phone_relogin.webm"));
    console.log("video", dest);
  }
}

if (!PREVIEW) await startLocal();
else {
  const hostMatch = PREVIEW.match(/https:\/\/[^/?#]+/);
  APP = PREVIEW.includes("?") ? PREVIEW : PREVIEW;
  STORAGE_KEY = "sb-mysuljzsvmnkqpwzdyqs-auth-token";
  SUPA_HOST = "mysuljzsvmnkqpwzdyqs.supabase.co";
  void hostMatch;
}

const ONLY_VP = (process.env.ONLY_VP || "").trim();
const ONLY_SC = (process.env.ONLY_SC || "").trim();
console.log("ship-auth target", APP, "mutate", MUTATE || "none");

for (const vp of VIEWPORTS) {
  if (ONLY_VP && vp.id !== ONLY_VP) continue;
  for (const sc of SCENARIOS) {
    if (ONLY_SC && sc !== ONLY_SC) continue;
    try {
      await runScenario(vp, sc);
    } catch (e) {
      rec(vp.id, sc, false, String(e.message || e).split("\n")[0]);
    }
  }
}

if (!MUTATE) {
  try { await recordReloginVideo(); }
  catch (e) { console.log("video failed", String(e.message || e).split("\n")[0]); }
}

const md = writeMatrix();
console.log("\n" + md);
if (localServer) localServer.close();
const failed = results.filter((r) => r.status === "FAIL").length;
process.exit(failed ? 1 : 0);
