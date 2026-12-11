// Shared webhook helpers for List Hub. Deno (lh-agent-api) and Node tests import this.
// No secrets, emails, or private IPs in payloads. HTTPS only.

export const WEBHOOK_MAX_AGE_SEC = 5 * 60;
export const WEBHOOK_TIMEOUT_MS = 4000;
export const WEBHOOK_MAX_ATTEMPTS = 3;
export const WEBHOOK_BACKOFF_MS = [0, 400, 1600];
export const SIGNATURE_HEADER = "x-list-hub-signature";
export const TIMESTAMP_HEADER = "x-list-hub-timestamp";
export const EVENT_HEADER = "x-list-hub-event";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "internal",
]);

export function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isIpv4(host) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
}

export function isIpv6(host) {
  return host.includes(":");
}

export function ipv4ToInt(ip) {
  const p = ip.split(".").map((n) => Number(n));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function inIpv4Range(ip, cidr, bits) {
  const n = ipv4ToInt(ip);
  const base = ipv4ToInt(cidr);
  if (n == null || base == null) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (n & mask) === (base & mask);
}

export function isPrivateIpv4(ip) {
  if (ip === "0.0.0.0" || ip === "255.255.255.255") return true;
  return (
    inIpv4Range(ip, "10.0.0.0", 8) ||
    inIpv4Range(ip, "127.0.0.0", 8) ||
    inIpv4Range(ip, "169.254.0.0", 16) ||
    inIpv4Range(ip, "172.16.0.0", 12) ||
    inIpv4Range(ip, "192.168.0.0", 16) ||
    inIpv4Range(ip, "100.64.0.0", 10) ||
    inIpv4Range(ip, "192.0.2.0", 24) ||
    inIpv4Range(ip, "198.51.100.0", 24) ||
    inIpv4Range(ip, "203.0.113.0", 24)
  );
}

export function isPrivateIpv6(ip) {
  const s = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (s === "::" || s === "::1" || s === "0:0:0:0:0:0:0:0" || s === "0:0:0:0:0:0:0:1") return true;
  if (s.startsWith("fe80:") || s.startsWith("fec0:") || s.startsWith("fc") || s.startsWith("fd")) return true;
  if (s.startsWith("::ffff:")) {
    const v4 = s.slice("::ffff:".length);
    if (isIpv4(v4)) return isPrivateIpv4(v4);
  }
  return false;
}

export function isPrivateIp(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!s) return true;
  if (isIpv4(s)) return isPrivateIpv4(s);
  if (isIpv6(s)) return isPrivateIpv6(s);
  return false;
}

export function hostLooksUnsafe(host) {
  const h = String(host || "").trim().toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home")) return true;
  if (h.endsWith(".localdomain")) return true;
  if (isIpv4(h) && isPrivateIpv4(h)) return true;
  if (isIpv6(h) && isPrivateIpv6(h)) return true;
  return false;
}

export function parseWebhookUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return { ok: false, error: "url is required." };
  if (value.length > 500) return { ok: false, error: "url is too long." };
  let u;
  try {
    u = new URL(value);
  } catch {
    return { ok: false, error: "url must be a valid https URL." };
  }
  if (u.protocol !== "https:") return { ok: false, error: "url must be https." };
  if (u.username || u.password) return { ok: false, error: "url must not include a username or password." };
  const host = (u.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return { ok: false, error: "url host is missing." };
  if (hostLooksUnsafe(host)) return { ok: false, error: "url must not point at a private, loopback, or metadata address." };
  return { ok: true, url: u.href, host, port: u.port || "443" };
}

export async function defaultLookup(host) {
  const h = String(host || "").replace(/^\[|\]$/g, "");
  if (isIpv4(h) || isIpv6(h)) return [h];
  try {
    if (typeof Deno !== "undefined" && Deno.resolveDns) {
      const a = await Deno.resolveDns(h, "A").catch(() => []);
      const aaaa = await Deno.resolveDns(h, "AAAA").catch(() => []);
      return [...a, ...aaaa];
    }
  } catch {
    /* fall through */
  }
  try {
    const dns = await import("node:dns/promises");
    const all = await dns.lookup(h, { all: true, verbatim: true });
    return all.map((x) => x.address);
  } catch {
    return [];
  }
}

export async function assertSafeWebhookUrl(raw, lookupFn) {
  const parsed = parseWebhookUrl(raw);
  if (!parsed.ok) return parsed;
  const lookup = lookupFn || defaultLookup;
  let ips;
  try {
    ips = await lookup(parsed.host);
  } catch {
    return { ok: false, error: "could not resolve webhook host." };
  }
  if (!ips || !ips.length) return { ok: false, error: "could not resolve webhook host." };
  for (const ip of ips) {
    if (isPrivateIp(ip) || hostLooksUnsafe(ip)) {
      return { ok: false, error: "url must not resolve to a private, loopback, or metadata address." };
    }
  }
  return { ok: true, url: parsed.url, host: parsed.host, ips };
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(message)));
  return bytesToHex(sig);
}

export function signingPayload(timestamp, body) {
  return `${String(timestamp)}.${String(body)}`;
}

export async function signatureHeaderValue(secret, timestamp, body) {
  const hex = await hmacSha256Hex(secret, signingPayload(timestamp, body));
  return `sha256=${hex}`;
}

export async function signedHeaders(secret, timestamp, body, eventType) {
  return {
    "content-type": "application/json; charset=utf-8",
    [TIMESTAMP_HEADER]: String(timestamp),
    [SIGNATURE_HEADER]: await signatureHeaderValue(secret, timestamp, body),
    [EVENT_HEADER]: String(eventType || ""),
    "user-agent": "List-Hub-Webhook/1.0",
  };
}

function parseSignatureHeader(header) {
  const raw = String(header || "").trim();
  const m = /^sha256=([0-9a-f]{64})$/i.exec(raw);
  return m ? m[1].toLowerCase() : "";
}

export async function verifySignature(secret, timestamp, body, header, nowSec, maxAgeSec) {
  const ts = Number(timestamp);
  const now = nowSec == null ? Math.floor(Date.now() / 1000) : Number(nowSec);
  const maxAge = maxAgeSec == null ? WEBHOOK_MAX_AGE_SEC : Number(maxAgeSec);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, error: "missing timestamp" };
  if (!Number.isFinite(now) || Math.abs(now - ts) > maxAge) return { ok: false, error: "timestamp outside replay window" };
  const got = parseSignatureHeader(header);
  if (!got) return { ok: false, error: "missing signature" };
  const expected = await hmacSha256Hex(secret, signingPayload(ts, body));
  if (got.length !== expected.length) return { ok: false, error: "bad signature" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return { ok: false, error: "bad signature" };
  return { ok: true };
}

export function findRequestEventPayload({ event, deliveryId, groupId, request, itemName, createdAt }) {
  const req = request || {};
  return {
    event: event,
    id: deliveryId || null,
    created_at: createdAt || new Date().toISOString(),
    group_id: groupId || req.group_id || null,
    find_request: {
      id: req.id || null,
      item_id: req.item_id || null,
      item_name: itemName || req.item_name || null,
      frequency: req.frequency || null,
      max_price: req.max_price == null ? null : Number(req.max_price),
      condition: req.condition_pref || req.condition || null,
      notes: req.notes || null,
      status: req.status || null,
    },
  };
}

export async function deliverOnce({ url, secret, eventType, payload, fetchImpl, lookupFn, timeoutMs }) {
  const safe = await assertSafeWebhookUrl(url, lookupFn);
  if (!safe.ok) return { ok: false, status: 0, error: safe.error, skipped: true };
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const headers = await signedHeaders(secret, ts, body, eventType);
  const ac = new AbortController();
  const ms = timeoutMs == null ? WEBHOOK_TIMEOUT_MS : timeoutMs;
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await (fetchImpl || fetch)(safe.url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: ac.signal,
    });
    const ok = res.status >= 200 && res.status < 300;
    return { ok, status: res.status, error: ok ? null : `http ${res.status}` };
  } catch (err) {
    const msg = err && err.name === "AbortError" ? "timeout" : String(err && err.message || err);
    return { ok: false, status: 0, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function deliverWithRetries(opts) {
  let last = { ok: false, status: 0, error: "not attempted" };
  const attempts = opts.maxAttempts == null ? WEBHOOK_MAX_ATTEMPTS : opts.maxAttempts;
  const backoff = opts.backoffMs || WEBHOOK_BACKOFF_MS;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(backoff[i] || backoff[backoff.length - 1] || 400);
    last = await deliverOnce(opts);
    last.attempt = i + 1;
    if (last.ok || last.skipped) return last;
  }
  return last;
}
