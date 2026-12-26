// Shared webhook helpers for List Hub. Deno (lh-agent-api) and Node tests import this.
// No secrets, emails, or private IPs in payloads. HTTPS, port 443, public unicast only.
// supabase functions deploy bundles this folder as supabase/functions/_shared.

export const WEBHOOK_MAX_AGE_SEC = 5 * 60;
export const WEBHOOK_TIMEOUT_MS = 4000;
export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_IN_PROCESS_ATTEMPTS = 1;
export const WEBHOOK_BACKOFF_MS = [0];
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

export function looksLikeNonStandardIpv4(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (/^\d+$/.test(h)) return true;
  if (/(^|\.)0x[0-9a-f]+(\.|$)/i.test(h)) return true;
  if (/^(?:\d+\.){1,2}\d+$/.test(h)) return true;
  if (/^(?:\d+\.){3}\d+$/.test(h) && /(^|\.)0[0-9]/.test(h)) return true;
  return false;
}

export function isIpv6(host) {
  const s = String(host || "").replace(/^\[|\]$/g, "");
  return s.includes(":");
}

export function ipv4ToInt(ip) {
  const p = String(ip || "").split(".").map((n) => Number(n));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function ipv4FromInt(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

export function inIpv4Range(ip, cidr, bits) {
  const n = ipv4ToInt(ip);
  const base = ipv4ToInt(cidr);
  if (n == null || base == null) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (n & mask) === (base & mask);
}

export function isPublicUnicastIpv4(ip) {
  const n = typeof ip === "number" ? ip : ipv4ToInt(ip);
  if (n == null) return false;
  const a = (n >>> 24) & 255;
  const b = (n >>> 16) & 255;
  const c = (n >>> 8) & 255;
  if (a === 0) return false;
  if (a === 10) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

export function parseIpv6Hextets(host) {
  let s = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!s) return null;
  const dotted = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (dotted) {
    const n = ipv4ToInt(dotted[1]);
    if (n == null) return null;
    s = s.slice(0, dotted.index + 1) + ((n >>> 16) & 0xffff).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  if ((s.match(/::/g) || []).length > 1) return null;
  let head;
  let tail;
  if (s.includes("::")) {
    const parts = s.split("::");
    head = parts[0] ? parts[0].split(":") : [];
    tail = parts[1] ? parts[1].split(":") : [];
  } else {
    head = s.split(":");
    tail = [];
  }
  head = head.filter((x) => x !== "");
  tail = tail.filter((x) => x !== "");
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  if (!s.includes("::") && fill !== 0) return null;
  const toks = [...head, ...Array(fill).fill("0"), ...tail];
  if (toks.length !== 8) return null;
  const hextets = toks.map((t) => parseInt(t, 16));
  if (hextets.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return hextets;
}

export function ipv6EmbeddedIpv4(hextets) {
  if (!hextets || hextets.length !== 8) return null;
  const last = ((hextets[6] << 16) + hextets[7]) >>> 0;
  const mapped = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff;
  const compatible = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0;
  const nat64 = hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0;
  if (mapped || compatible || nat64) return last;
  if (hextets[0] === 0x2002) return ((hextets[1] << 16) + hextets[2]) >>> 0;
  return null;
}

export function isPublicUnicastIpv6(ip) {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return false;
  const embedded = ipv6EmbeddedIpv4(hextets);
  if (embedded != null) return isPublicUnicastIpv4(embedded);
  if ((hextets[0] & 0xff00) === 0xff00) return false;
  if ((hextets[0] & 0xffc0) === 0xfe80) return false;
  if ((hextets[0] & 0xfe00) === 0xfc00) return false;
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) return false;
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) return false;
  if ((hextets[0] & 0xe000) !== 0x2000) return false;
  return true;
}

export function isPublicUnicastIp(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!s) return false;
  if (isIpv4(s)) return isPublicUnicastIpv4(s);
  if (s.includes(":")) return isPublicUnicastIpv6(s);
  return false;
}

export function isPrivateIpv4(ip) {
  return !isPublicUnicastIpv4(ip);
}

export function isPrivateIpv6(ip) {
  return !isPublicUnicastIpv6(ip);
}

export function isPrivateIp(ip) {
  return !isPublicUnicastIp(ip);
}

export function isLoopbackIp(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isIpv4(s)) return inIpv4Range(s, "127.0.0.0", 8);
  const hextets = parseIpv6Hextets(s);
  if (!hextets) return false;
  const embedded = ipv6EmbeddedIpv4(hextets);
  if (embedded != null) return inIpv4Range(ipv4FromInt(embedded), "127.0.0.0", 8);
  return hextets.every((n, i) => (i === 7 ? n === 1 : n === 0));
}

export function hostLooksUnsafe(host) {
  const h = String(host || "").trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home")) return true;
  if (h.endsWith(".localdomain")) return true;
  if (looksLikeNonStandardIpv4(h)) return true;
  if (isIpv4(h) || h.includes(":")) return !isPublicUnicastIp(h);
  return false;
}

export function parseWebhookUrl(raw, opts = {}) {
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
  const port = u.port || "443";
  const loopbackOk = !!(opts.testAllowLoopback && (hostLooksLoopbackHost(host)));
  if (port !== "443" && !loopbackOk) return { ok: false, error: "url must use port 443." };
  if (loopbackOk) {
    /* test receiver on loopback only */
  } else if (hostLooksUnsafe(host)) {
    return { ok: false, error: "url must not point at a private, loopback, or metadata address." };
  }
  return { ok: true, url: u.href, host, port: Number(port) || 443, pathname: u.pathname || "/", search: u.search || "" };
}

function hostLooksLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isIpv4(h) && inIpv4Range(h, "127.0.0.0", 8)) return true;
  return isLoopbackIp(h);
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

export async function assertSafeWebhookUrl(raw, lookupFn, opts = {}) {
  const parsed = parseWebhookUrl(raw, opts);
  if (!parsed.ok) return parsed;
  const lookup = lookupFn || defaultLookup;
  let ips;
  try {
    ips = await lookup(parsed.host);
  } catch {
    return { ok: false, error: "could not resolve webhook host.", category: "dns" };
  }
  if (!ips || !ips.length) return { ok: false, error: "could not resolve webhook host.", category: "dns" };
  const allowLoopback = !!opts.testAllowLoopback;
  for (const ip of ips) {
    if (allowLoopback && isLoopbackIp(ip)) continue;
    if (!isPublicUnicastIp(ip) || hostLooksUnsafe(ip)) {
      return { ok: false, error: "url must not resolve to a private, loopback, or metadata address.", category: "blocked" };
    }
  }
  return { ok: true, url: parsed.url, host: parsed.host, port: parsed.port, pathname: parsed.pathname, search: parsed.search, ips };
}

export function classifyWebhookError(err, status, skipped) {
  if (status >= 100 && status <= 999) return `http_${status}`;
  const m = String(err || "").toLowerCase();
  if (skipped || /private|loopback|metadata|must be https|must use port|must not point|must not resolve|must not include/.test(m)) return "blocked";
  if (/timeout|abort/.test(m)) return "timeout";
  if (/enotfound|resolve|dns|getaddrinfo|nxdomain/.test(m)) return "dns";
  if (/cert|tls|ssl|unable to verify|unauthoriz|alert/.test(m)) return "tls";
  return "network";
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

function parseHttpStatus(buf) {
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(String(buf || ""));
  return m ? Number(m[1]) : 0;
}

async function denoPinnedPost({ ip, host, port, path, search, body, headers, timeoutMs }) {
  const conn = await Deno.connect({ hostname: ip, port: Number(port) || 443 });
  let tls;
  try {
    tls = await Deno.startTls(conn, { hostname: host });
  } catch (err) {
    try { conn.close(); } catch { /* */ }
    throw err;
  }
  const headLines = [
    `POST ${path || "/"}${search || ""} HTTP/1.1`,
    `Host: ${host}`,
    `Content-Length: ${new TextEncoder().encode(body).length}`,
    "Connection: close",
  ];
  for (const [k, v] of Object.entries(headers || {})) headLines.push(`${k}: ${v}`);
  const reqBytes = new TextEncoder().encode(headLines.join("\r\n") + "\r\n\r\n" + body);
  if (tls.write) await tls.write(reqBytes);
  else {
    const writer = tls.writable.getWriter();
    await writer.write(reqBytes);
    await writer.close();
  }
  const chunks = [];
  const deadline = Date.now() + (timeoutMs || WEBHOOK_TIMEOUT_MS);
  try {
    if (tls.read) {
      while (Date.now() < deadline) {
        const buf = new Uint8Array(4096);
        const n = await tls.read(buf);
        if (n == null || n === 0) break;
        chunks.push(buf.slice(0, n));
      }
    } else {
      const reader = tls.readable.getReader();
      try {
        while (Date.now() < deadline) {
          const remain = Math.max(1, deadline - Date.now());
          const got = await Promise.race([
            reader.read(),
            new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), remain)),
          ]);
          if (got.done) break;
          chunks.push(got.value);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* */ }
      }
    }
  } finally {
    try { tls.close(); } catch { /* */ }
  }
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return parseHttpStatus(new TextDecoder().decode(out));
}

async function nodePinnedPost({ ip, host, port, path, search, body, headers, timeoutMs, allowInsecureTls }) {
  const tls = await import("node:tls");
  const payload = String(body || "");
  return new Promise((resolve, reject) => {
    const sock = tls.connect({
      host: ip,
      port: Number(port) || 443,
      servername: host,
      rejectUnauthorized: !allowInsecureTls,
      ALPNProtocols: ["http/1.1"],
    }, () => {
      const lines = [
        `POST ${path || "/"}${search || ""} HTTP/1.1`,
        `Host: ${host}`,
        `Content-Length: ${Buffer.byteLength(payload)}`,
        "Connection: close",
      ];
      for (const [k, v] of Object.entries(headers || {})) lines.push(`${k}: ${v}`);
      sock.write(lines.join("\r\n") + "\r\n\r\n" + payload);
    });
    let buf = "";
    sock.setEncoding("utf8");
    sock.setTimeout(timeoutMs || WEBHOOK_TIMEOUT_MS, () => {
      sock.destroy();
      reject(new Error("timeout"));
    });
    sock.on("data", (d) => { buf += d; });
    sock.on("end", () => resolve(parseHttpStatus(buf)));
    sock.on("error", reject);
  });
}

export async function pinnedHttpsPost(opts) {
  if (typeof Deno !== "undefined" && Deno.connect && Deno.startTls) {
    return denoPinnedPost(opts);
  }
  return nodePinnedPost(opts);
}

export async function deliverOnce({ url, secret, eventType, payload, fetchImpl, lookupFn, timeoutMs, testAllowLoopback, testAllowInsecureTls }) {
  const opts = { testAllowLoopback: !!testAllowLoopback };
  const safe = await assertSafeWebhookUrl(url, lookupFn, opts);
  if (!safe.ok) {
    const category = safe.category || classifyWebhookError(safe.error, 0, true);
    return { ok: false, status: 0, error: category, skipped: true, category };
  }
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const headers = await signedHeaders(secret, ts, body, eventType);
  const ms = timeoutMs == null ? WEBHOOK_TIMEOUT_MS : timeoutMs;
  try {
    let status;
    if (fetchImpl) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ms);
      try {
        const res = await fetchImpl(safe.url, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: ac.signal,
        });
        status = res.status;
      } finally {
        clearTimeout(timer);
      }
    } else {
      let lastErr = new Error("no address");
      status = 0;
      for (const ip of safe.ips) {
        try {
          status = await pinnedHttpsPost({
            ip,
            host: safe.host,
            port: safe.port,
            path: safe.pathname,
            search: safe.search,
            body,
            headers,
            timeoutMs: ms,
            allowInsecureTls: !!testAllowInsecureTls,
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
    }
    const ok = status >= 200 && status < 300;
    const category = ok ? null : classifyWebhookError(null, status, false);
    return { ok, status, error: category, category };
  } catch (err) {
    const msg = err && err.name === "AbortError" ? "timeout" : String(err && err.message || err);
    const category = classifyWebhookError(msg, 0, false);
    return { ok: false, status: 0, error: category, category };
  }
}

export async function deliverWithRetries(opts) {
  let last = { ok: false, status: 0, error: "not attempted" };
  const attempts = opts.maxAttempts == null ? WEBHOOK_IN_PROCESS_ATTEMPTS : opts.maxAttempts;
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
