import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const A = require("../auth-url.js");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(repo, "app.js"), "utf8");
const index = readFileSync(join(repo, "index.html"), "utf8");
const build = readFileSync(join(repo, "scripts/build.mjs"), "utf8");

const NOW = 1_700_000_000;

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}
function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.sig`;
}
function expiredJwt() {
  return jwt({ sub: "u-stale", email: "old@example.test", exp: NOW - 3600, role: "authenticated" });
}
function freshJwt(exp) {
  return jwt({ sub: "u-fresh", email: "new@example.test", exp: exp == null ? NOW + 3600 : exp, role: "authenticated" });
}
function hashFor(accessToken, extra) {
  const p = new URLSearchParams({
    access_token: accessToken,
    expires_in: "3600",
    refresh_token: "hash-refresh",
    token_type: "bearer",
    type: "magiclink",
    ...(extra || {})
  });
  return "#" + p.toString();
}
function loc(hash, search) {
  return { pathname: "/listhub/", search: search || "", hash: hash || "" };
}
function hist(location) {
  return {
    replaceState(_a, _b, url) {
      const u = String(url || "");
      const hashAt = u.indexOf("#");
      const pathAndSearch = hashAt >= 0 ? u.slice(0, hashAt) : u;
      location.hash = hashAt >= 0 ? u.slice(hashAt) : "";
      const q = pathAndSearch.indexOf("?");
      if (q >= 0) {
        location.pathname = pathAndSearch.slice(0, q) || "/";
        location.search = pathAndSearch.slice(q);
      } else {
        location.pathname = pathAndSearch || "/";
        location.search = "";
      }
    }
  };
}
function storage(map) {
  const data = Object.assign({}, map || {});
  return {
    get length() { return Object.keys(data).length; },
    key(i) { return Object.keys(data)[i] || null; },
    getItem(k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
    setItem(k, v) { data[k] = String(v); },
    removeItem(k) { delete data[k]; }
  };
}
function savedSession(accessToken, extra) {
  return JSON.stringify({
    access_token: accessToken,
    refresh_token: "live-refresh",
    expires_at: NOW + 7200,
    expires_in: 7200,
    token_type: "bearer",
    user: { id: "u-live", email: "live@example.test" },
    ...(extra || {})
  });
}

assert.match(index, /src="auth-url\.js"/);
assert.match(index, /id="login-otp"/);
assert.match(index, /id="otp-verify-btn"/);
assert.match(index, /autocomplete="one-time-code"/);
assert.match(build, /auth-url\.js/);
assert.match(app, /prepareFromWindow/);
assert.match(app, /scrubHashFromWindow|scrubAuthUrl/);
assert.match(app, /detectSessionInUrl:\s*!0/);
assert.match(app, /verifyOtp\s*\(/);
assert.match(app, /type:\s*"email"/);
assert.match(app, /lock:\s*function\(e,\s*t,\s*n\)\s*\{\s*return n\(\)/);
assert.match(app, /var magicBusy = !1, otpBusy = !1/);
assert.match(app, /if \(otpBusy\) return/);
assert.match(app, /if \(magicBusy\) return/);
assert.match(app, /history\.pushState\(\{ lhOtp: 1 \}/);
assert.match(app, /addEventListener\("popstate"/);
assert.match(app, /function resetMagicForm\(/);
assert.match(app, /resetMagicForm\(\)/);

// Expired hash, no saved session: strip so supabase-js never sees it.
{
  const token = expiredJwt();
  const location = loc(hashFor(token, { expires_at: String(NOW - 3600) }));
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "expired");
  assert.equal(r.stripped, true);
  assert.equal(r.kept, false);
  assert.match(r.error, /expired/i);
  assert.equal(location.hash, "");
}

// Expired hash + live saved session: strip and do not report an error (keep the session).
{
  const stale = expiredJwt();
  const live = freshJwt(NOW + 7200);
  const location = loc(hashFor(stale, { expires_at: String(NOW - 120) }));
  const store = storage({ "sb-example-auth-token": savedSession(live) });
  const r = A.prepare({ location, history: hist(location), storage: store, nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "expired");
  assert.equal(r.error, "");
  assert.equal(location.hash, "");
  assert.ok(A.readStoredSession(store).refresh_token);
  assert.equal(JSON.parse(store.getItem("sb-example-auth-token")).refresh_token, "live-refresh");
}

// Fresh unexpired hash is preserved for supabase-js, then scrubbed after consumption.
{
  const token = freshJwt(NOW + 1800);
  const location = loc(hashFor(token, { expires_at: String(NOW + 1800) }));
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "keep");
  assert.equal(r.kept, true);
  assert.equal(r.stripped, false);
  assert.match(location.hash, /access_token=/);
  const scrubbed = A.scrubAuthHash(location, hist(location));
  assert.equal(scrubbed, true);
  assert.equal(location.hash, "");
}

// Fresh hash that matches the already-saved session is stripped (no re-process).
{
  const token = freshJwt(NOW + 1800);
  const location = loc(hashFor(token, { expires_at: String(NOW + 1800) }));
  const store = storage({ "sb-example-auth-token": savedSession(token, { expires_at: NOW + 1800 }) });
  const r = A.prepare({ location, history: hist(location), storage: store, nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "matches");
  assert.equal(location.hash, "");
}

// Hash token older than the saved session is stripped.
{
  const older = freshJwt(NOW + 600);
  const newer = freshJwt(NOW + 5000);
  const location = loc(hashFor(older, { expires_at: String(NOW + 600) }));
  const store = storage({ "sb-example-auth-token": savedSession(newer, { expires_at: NOW + 5000 }) });
  const r = A.prepare({ location, history: hist(location), storage: store, nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "older");
  assert.equal(location.hash, "");
}

// A newer unexpired hash with a saved session is kept (real new magic link).
{
  const older = freshJwt(NOW + 600);
  const newer = freshJwt(NOW + 5000);
  const location = loc(hashFor(newer, { expires_at: String(NOW + 5000) }));
  const store = storage({ "sb-example-auth-token": savedSession(older, { expires_at: NOW + 600 }) });
  const r = A.prepare({ location, history: hist(location), storage: store, nowSec: NOW });
  assert.equal(r.action, "keep");
  assert.match(location.hash, /access_token=/);
}

// Token within the 30s skew is treated as expired.
{
  const token = jwt({ sub: "u", exp: NOW + 30, email: "a@b.c" });
  const location = loc(hashFor(token, { expires_at: String(NOW + 30) }));
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "expired");
}

// Malformed access_token does not throw. With a saved session, strip to protect it.
{
  const location = loc("#access_token=not-a-jwt&type=magiclink");
  const store = storage({ "sb-x-auth-token": savedSession(freshJwt()) });
  let r;
  assert.doesNotThrow(() => {
    r = A.prepare({ location, history: hist(location), storage: store, nowSec: NOW });
  });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "unparseable");
  assert.equal(location.hash, "");
}

// Malformed access_token, no saved session: do not throw; leave it for supabase-js.
{
  const location = loc("#access_token=%%%&type=magiclink");
  let r;
  assert.doesNotThrow(() => {
    r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  });
  assert.equal(r.action, "keep");
  assert.match(location.hash, /access_token=/);
}

// #error=... is stripped and surfaced, without throwing (including bad percent-encoding).
{
  const location = loc("#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired");
  let r;
  assert.doesNotThrow(() => {
    r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  });
  assert.equal(r.action, "error");
  assert.equal(r.stripped, true);
  assert.match(r.error, /invalid or has expired/i);
  assert.equal(location.hash, "");
}
{
  const location = loc("#error=access_denied&error_description=%E0%A4%A");
  let r;
  assert.doesNotThrow(() => {
    r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  });
  assert.equal(r.stripped, true);
  assert.ok(r.error);
  assert.equal(location.hash, "");
}

// Query-string error is also stripped; invite query param is kept.
{
  const location = loc("", "?invite=lhi_abc&error=access_denied&error_description=Already+used");
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "error");
  assert.match(r.error, /Already used/);
  assert.equal(location.hash, "");
  assert.match(location.search, /invite=lhi_abc/);
  assert.doesNotMatch(location.search, /error=/);
}

// expires_at in the hash is enough even if the JWT payload is missing exp.
{
  const token = jwt({ sub: "u", email: "a@b.c" });
  const location = loc(hashFor(token, { expires_at: String(NOW - 10) }));
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "strip");
  assert.equal(r.reason, "expired");
}

// Empty / missing hash is a no-op.
{
  const location = loc("");
  const r = A.prepare({ location, history: hist(location), storage: storage(), nowSec: NOW });
  assert.equal(r.action, "none");
}

// decodeJwtPayload never throws on junk.
assert.equal(A.decodeJwtPayload("x"), null);
assert.equal(A.decodeJwtPayload(""), null);
assert.equal(A.decodeJwtPayload(null), null);
assert.doesNotThrow(() => A.prepare({ location: {}, history: {}, storage: null, nowSec: NOW }));
assert.doesNotThrow(() => A.scrubAuthHash(null, null));

console.log("ok auth-url: expired hashes stripped, fresh hashes kept then scrubbed, errors handled");
