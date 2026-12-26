// Webhook signing, SSRF rejection, find-request listing, and delivery queue.
// Local stack only (set LH_SKIP_STACK=1 for unit + https e2e without Postgres).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStack, TOKEN, IDS, memberJwt, SERVICE_JWT } from "./stack.mjs";
import {
  parseWebhookUrl,
  isPrivateIp,
  hostLooksUnsafe,
  assertSafeWebhookUrl,
  hmacSha256Hex,
  signatureHeaderValue,
  verifySignature,
  deliverOnce,
  findRequestEventPayload,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
} from "../../supabase/functions/_shared/webhooks.js";

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([name, "PASS", ""]);
  } catch (err) {
    results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function sqlErr(s, q) {
  try {
    return s.sql(q);
  } catch (err) {
    const extra = String(err && (err.stderr || err.stdout || err.message) || err);
    throw new Error(extra.replace(/\s+/g, " ").slice(0, 480));
  }
}

const blockedForms = [
  ["http://example.com/hook", "http"],
  ["https://localhost/hook", "localhost"],
  ["https://127.0.0.1/hook", "loopback v4"],
  ["https://10.0.0.5/wake", "rfc1918"],
  ["https://169.254.169.254/latest", "link-local"],
  ["https://metadata.google.internal/", "gcp metadata"],
  ["https://user:pass@example.com/h", "userinfo"],
  ["https://example.com:8443/h", "non-443"],
  ["https://[::ffff:127.0.0.1]/h", "ipv4-mapped dotted"],
  ["https://[::ffff:7f00:1]/h", "ipv4-mapped hex"],
  ["https://[::ffff:a9fe:a9fe]/h", "mapped 169.254"],
  ["https://[fe80::1]/h", "link-local fe80"],
  ["https://[fe90::1]/h", "link-local fe90"],
  ["https://[64:ff9b::7f00:1]/h", "nat64"],
  ["https://[2002:7f00:1::]/h", "6to4"],
  ["https://198.18.0.1/h", "benchmark 198.18/15"],
  ["https://224.0.0.1/h", "multicast"],
  ["https://240.0.0.1/h", "reserved 240/4"],
  ["https://192.0.0.1/h", "192.0.0.0/24"],
  ["https://100.64.0.1/h", "cgnat"],
  ["https://0.0.0.1/h", "0/8"],
  ["https://[fc00::1]/h", "ula fc00"],
  ["https://[::]/h", "unspecified"],
  ["https://[::1]/h", "ipv6 loopback"],
];

await check("SSRF: deny-by-default, IPv6 mapped/NAT64/6to4, special ranges, port 443", async () => {
  for (const [url, label] of blockedForms) {
    const got = parseWebhookUrl(url);
    assert(got.ok === false, `${label} should fail parse (${url}) -> ${JSON.stringify(got)}`);
  }
  assert(parseWebhookUrl("https://example.com/wake").ok === true, "public https should pass parse");
  assert(parseWebhookUrl("https://8.8.8.8/wake").ok === true, "public ipv4 literal should pass parse");
  assert(isPrivateIp("192.168.1.1"), "192.168");
  assert(isPrivateIp("::1"), "ipv6 loopback");
  assert(isPrivateIp("::ffff:127.0.0.1"), "mapped 127");
  assert(isPrivateIp("::ffff:7f00:1"), "mapped hex 127");
  assert(isPrivateIp("::ffff:a9fe:a9fe"), "mapped 169.254");
  assert(isPrivateIp("fe90::1"), "fe90");
  assert(isPrivateIp("64:ff9b::7f00:1"), "nat64 loopback");
  assert(isPrivateIp("2002:7f00:1::"), "6to4 loopback");
  assert(isPrivateIp("198.18.0.1"), "198.18");
  assert(isPrivateIp("224.0.0.1"), "multicast");
  assert(isPrivateIp("240.0.0.1"), "240/4");
  assert(isPrivateIp("192.0.0.1"), "192.0.0.0/24");
  assert(isPrivateIp("100.64.0.1"), "cgnat");
  assert(isPrivateIp("0.0.0.1"), "0/8");
  assert(isPrivateIp("fc00::1"), "ula");
  assert(isPrivateIp("::"), "unspecified");
  assert(hostLooksUnsafe("foo.internal"), ".internal");
  assert(hostLooksUnsafe("0x7f.1"), "hex ipv4 0x7f.1");
  assert(hostLooksUnsafe("2130706433"), "integer ipv4");
  assert(hostLooksUnsafe("127.1"), "short ipv4 127.1");
  assert(parseWebhookUrl("https://0x7f.1/h").ok === false, "hex host url");
  assert(parseWebhookUrl("https://2130706433/h").ok === false, "integer host url");
  assert(parseWebhookUrl("https://127.1/h").ok === false, "short host url");
  assert(hostLooksUnsafe("10x.example.com") === false, "10x.example.com is a hostname");
  assert(parseWebhookUrl("https://10x.example.com/h").ok === true, "10x.example.com url");
  const resolved = await assertSafeWebhookUrl("https://example.com/wake", async () => ["10.0.0.1"]);
  assert(resolved.ok === false, "resolved private IP should fail");
  const mapped = await assertSafeWebhookUrl("https://example.com/wake", async () => ["::ffff:127.0.0.1"]);
  assert(mapped.ok === false, "resolved mapped loopback should fail");
  const ok = await assertSafeWebhookUrl("https://example.com/wake", async () => ["93.184.216.34"]);
  assert(ok.ok === true, `public resolve ${JSON.stringify(ok)}`);
});

await check("HMAC signing and replay window", async () => {
  const secret = "whsec_testsecret_0123456789abcdef";
  const body = JSON.stringify({ event: "find_request.created", id: "d1" });
  const ts = 1733900000;
  const header = await signatureHeaderValue(secret, ts, body);
  assert(/^sha256=[0-9a-f]{64}$/.test(header), header);
  const good = await verifySignature(secret, ts, body, header, ts, 300);
  assert(good.ok, JSON.stringify(good));
  const stale = await verifySignature(secret, ts, body, header, ts + 400, 300);
  assert(!stale.ok && /replay/.test(stale.error), JSON.stringify(stale));
  const bad = await verifySignature(secret, ts, body, "sha256=" + "ab".repeat(32), ts, 300);
  assert(!bad.ok, JSON.stringify(bad));
  const hex = await hmacSha256Hex(secret, `${ts}.${body}`);
  assert(header === `sha256=${hex}`);
});

await check("deliverOnce signs, refuses private, does not follow redirects", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 204 };
  };
  const payload = findRequestEventPayload({
    event: "find_request.created",
    deliveryId: "11111111-1111-4111-8111-111111111111",
    groupId: IDS.group,
    request: { id: "r1", item_id: IDS.wishItem, frequency: "once", max_price: 40, condition_pref: "used", notes: "folding", status: "pending" },
    itemName: "Camping chair",
  });
  assert(!JSON.stringify(payload).includes("whsec_"), "payload leaked a secret");
  assert(!/email/i.test(JSON.stringify(payload)), "payload has email");
  const blocked = await deliverOnce({
    url: "https://127.0.0.1/wake",
    secret: "whsec_x",
    eventType: "find_request.created",
    payload,
    fetchImpl,
    lookupFn: async () => ["127.0.0.1"],
  });
  assert(blocked.ok === false && blocked.skipped, JSON.stringify(blocked));
  assert(calls.length === 0, "must not fetch a private URL");
  const sent = await deliverOnce({
    url: "https://hooks.example.test/wake",
    secret: "whsec_x",
    eventType: "find_request.created",
    payload,
    fetchImpl,
      lookupFn: async () => ["8.8.8.8"],
  });
  assert(sent.ok && sent.status === 204, JSON.stringify(sent));
  assert(calls.length === 1, "one POST");
  const hdrs = calls[0].opts.headers;
  assert(hdrs[TIMESTAMP_HEADER], "timestamp header");
  assert(/^sha256=/.test(hdrs[SIGNATURE_HEADER]), "signature header");
  const verified = await verifySignature("whsec_x", hdrs[TIMESTAMP_HEADER], calls[0].opts.body, hdrs[SIGNATURE_HEADER], Number(hdrs[TIMESTAMP_HEADER]), 300);
  assert(verified.ok, JSON.stringify(verified));
  const parsed = JSON.parse(calls[0].opts.body);
  assert(parsed.event === "find_request.created" && parsed.find_request.item_name === "Camping chair", JSON.stringify(parsed));
});

await check("E2E: pinned https to loopback test receiver verifies HMAC (test allowlist only)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lh-wh-"));
  const keyFile = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyFile, "-out", certFile, "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1"]);
  let received = null;
  const server = createHttpsServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received = { headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const payload = findRequestEventPayload({
      event: "find_request.created",
      deliveryId: "22222222-2222-4222-8222-222222222222",
      groupId: IDS.group,
      request: { id: "r2", item_id: IDS.wishItem, frequency: "once", status: "pending" },
      itemName: "Camping chair",
    });
    const sent = await deliverOnce({
      url: `https://127.0.0.1:${port}/wake`,
      secret: "whsec_e2e_test_secret",
      eventType: "find_request.created",
      payload,
      testAllowLoopback: true,
      testAllowInsecureTls: true,
      lookupFn: async () => ["127.0.0.1"],
    });
    assert(sent.ok && sent.status === 204, JSON.stringify(sent));
    assert(received && received.body, "receiver got no body");
    const verified = await verifySignature(
      "whsec_e2e_test_secret",
      received.headers[TIMESTAMP_HEADER],
      received.body,
      received.headers[SIGNATURE_HEADER],
      Number(received.headers[TIMESTAMP_HEADER]),
      300,
    );
    assert(verified.ok, JSON.stringify(verified));
    assert(JSON.parse(received.body).id === payload.id, received.body);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

if (process.env.LH_SKIP_STACK === "1") {
  let failed = 0;
  for (const [name, status, why] of results) {
    console.log(`${status.padEnd(4)} ${name}${why ? " — " + why : ""}`);
    if (status === "FAIL") failed++;
  }
  if (failed) process.exit(1);
  process.exit(0);
}

const s = await startStack({ port: 54710 });
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const rest = (path, { method = "POST", body, jwt = memberJwt("chris") } = {}) =>
  fetch(`${s.base}/rest/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, apikey: jwt, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

try {
  console.log(`local db ${s.db}; migrations: ${s.applied.map((f) => f.split("/").pop()).join(", ")}`);

  await check("migration 20261211120000 is applied on the local stack only", async () => {
    assert(s.applied.some((f) => f.endsWith("20261211120000_list_hub_find_webhooks.sql")), "missing migration file in applied list");
    const tbl = s.sql("select to_regclass('list_hub.agent_webhooks')");
    assert(tbl === "list_hub.agent_webhooks", tbl);
  });

  await check("set webhook rejects private URLs; accepts https and returns secret once", async () => {
    const bad = await rest("/rpc/lh_set_agent_webhook", { body: { p_token_id: IDS.token, p_url: "https://127.0.0.1/wake" } });
    assert(bad.status >= 400, `private url ${bad.status} ${JSON.stringify(bad.json)}`);
    const http = await rest("/rpc/lh_set_agent_webhook", { body: { p_token_id: IDS.token, p_url: "http://example.com/wake" } });
    assert(http.status >= 400, `http ${http.status}`);
    const ok = await rest("/rpc/lh_set_agent_webhook", { body: { p_token_id: IDS.token, p_url: "https://hooks.example.test/wake" } });
    assert(ok.status === 200 && ok.json && ok.json.secret && String(ok.json.secret).startsWith("whsec_"), JSON.stringify(ok.json));
    const listed = await rest("/rpc/lh_list_agent_tokens", { body: {} });
    const row = Array.isArray(listed.json) ? listed.json.find((t) => t.id === IDS.token) : null;
    assert(row && row.webhook_url === "https://hooks.example.test/wake" && row.webhook_configured === true, JSON.stringify(row));
    assert(!JSON.stringify(listed.json).includes("whsec_"), "list leaked webhook secret");
  });

  await check("members cannot select webhook secrets", async () => {
    const n = s.sql(`select has_table_privilege('authenticated', 'list_hub.agent_webhooks', 'select')`);
    assert(n === "f", `authenticated can select agent_webhooks (${n})`);
    const exec = s.sql(`select has_function_privilege('authenticated', 'public.lh_webhook_pending(uuid, uuid)', 'execute')`);
    assert(exec === "f", `authenticated can execute lh_webhook_pending (${exec})`);
    const anonExec = s.sql(`select has_function_privilege('anon', 'public.lh_set_agent_webhook(uuid, text)', 'execute')`);
    assert(anonExec === "f", "anon can set webhooks");
  });

  await check("SQL save-time SSRF mirrors deny-by-default IPv6 forms", async () => {
    const sqlBlocked = [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "fe80::1",
      "fe90::1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "192.0.0.1",
      "100.64.0.1",
      "0.0.0.1",
      "fc00::1",
      "::",
      "::1",
      "127.0.0.1",
      "10.0.0.5",
    ];
    for (const host of sqlBlocked) {
      const q = host.replace(/'/g, "''");
      const got = s.sql(`select list_hub.webhook_host_unsafe('${q}')`);
      assert(got === "t", `sql unsafe ${host} -> ${got}`);
    }
    assert(s.sql(`select list_hub.webhook_url_ok('https://[::ffff:127.0.0.1]/x')`) === "f", "mapped url");
    assert(s.sql(`select list_hub.webhook_url_ok('https://example.com:8443/x')`) === "f", "port 8443");
    assert(s.sql(`select list_hub.webhook_url_ok('https://hooks.example.test/wake')`) === "t", "public url");
    assert(s.sql(`select list_hub.webhook_url_ok('https://0x7f.1/h')`) === "f", "hex ipv4 url");
    assert(s.sql(`select list_hub.webhook_url_ok('https://2130706433/h')`) === "f", "integer ipv4 url");
    assert(s.sql(`select list_hub.webhook_url_ok('https://127.1/h')`) === "f", "short ipv4 url");
    assert(s.sql(`select list_hub.webhook_host_unsafe('0x7f.1')`) === "t", "sql hex host");
    assert(s.sql(`select list_hub.webhook_host_unsafe('2130706433')`) === "t", "sql integer host");
    assert(s.sql(`select list_hub.webhook_host_unsafe('127.1')`) === "t", "sql short host");
    assert(s.sql(`select list_hub.webhook_host_unsafe('10x.example.com')`) === "f", "sql 10x hostname");
    assert(s.sql(`select list_hub.webhook_url_ok('https://10x.example.com/h')`) === "t", "sql 10x url");
  });

  await check("creating a find-request enqueues a delivery and GET /find-requests stamps fetched_at", async () => {
    const created = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "once", max_price: 40, condition: "used", notes: "folding" } });
    assert(created.status === 200 && created.json.find_request && created.json.find_request.id, JSON.stringify(created.json));
    const reqId = created.json.find_request.id;
    const queued = s.sql(`select count(*) from list_hub.webhook_deliveries where find_request_id = '${reqId}' and event_type = 'find_request.created'`);
    assert(queued === "1", `queued ${queued}`);
    const before = s.sql(`select fetched_at is not null from list_hub.find_requests where id = '${reqId}'`);
    assert(before === "f", `already fetched ${before}`);
    const listed = await api("/find-requests");
    assert(listed.status === 200 && Array.isArray(listed.json.find_requests), JSON.stringify(listed.json));
    assert(listed.json.find_requests.some((r) => r.id === reqId && r.item_name === "Camping chair"), JSON.stringify(listed.json));
    const fetched = s.sql(`select fetched_at is not null from list_hub.find_requests where id = '${reqId}'`);
    assert(fetched === "t", `GET did not stamp fetched_at (${fetched})`);
    const listedRow = listed.json.find_requests.find((r) => r.id === reqId);
    assert(listedRow && listedRow.fetched_at, `response missing fetched_at ${JSON.stringify(listedRow)}`);
    const ack = await api(`/find-requests/${reqId}/ack`, { method: "POST" });
    assert(ack.status === 200 && ack.json.ok, JSON.stringify(ack.json));
    const done = await api(`/find-requests/${reqId}/complete`, { method: "POST", body: { summary: "Logged one listing under $40." } });
    assert(done.status === 200, JSON.stringify(done.json));
    const status = s.sql(`select status from list_hub.find_requests where id = '${reqId}'`);
    assert(status === "done", `status ${status}`);
  });

  await check("ack from another group's token is 404 and does not stamp", async () => {
    const created = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "once" } });
    const reqId = created.json.find_request.id;
    const otherTok = "lh_othertesttoken_xxxxxxxxxxxxxxxxxxxxxxxxxxxx12";
    const otherId = "f0000000-0000-4000-8000-0000000000aa";
    const otherHash = createHash("sha256").update(otherTok).digest("hex");
    s.sql(`insert into list_hub.agent_tokens (id, group_id, name, token_hash, created_by)
           values ('${otherId}', '${IDS.otherGroup}', 'other', '${otherHash}', 'sys')`);
    const steal = await api(`/find-requests/${reqId}/ack`, { method: "POST", token: otherTok });
    assert(steal.status === 404, `cross-group ack ${steal.status} ${JSON.stringify(steal.json)}`);
    const stamped = s.sql(`select coalesce(fetched_by_token_id::text, '') from list_hub.find_requests where id = '${reqId}'`);
    assert(stamped !== otherId, `other token stamped ${stamped}`);
  });

  await check("list-locked and read-only tokens cannot receive or set out-of-scope webhooks", async () => {
    const lockTok = "lh_listlockedtoken_xxxxxxxxxxxxxxxxxxxxxxxxxxx3";
    const lockId = "f0000000-0000-4000-8000-0000000000b1";
    const readTok = "lh_readonlytoken_xxxxxxxxxxxxxxxxxxxxxxxxxxxx4";
    const readId = "f0000000-0000-4000-8000-0000000000b2";
    s.sql(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by, capability, list_id)
           values ('${lockId}', '${IDS.group}', 'locked', 'List Locked', '${createHash("sha256").update(lockTok).digest("hex")}', 'Chris', 'write', '${IDS.needs}')`);
    s.sql(`insert into list_hub.agent_tokens (id, group_id, name, label, token_hash, created_by, capability)
           values ('${readId}', '${IDS.group}', 'reader', 'Reader', '${createHash("sha256").update(readTok).digest("hex")}', 'Chris', 'read')`);
    s.sql(`insert into list_hub.agent_webhooks (token_id, group_id, url, secret) values ('${lockId}', '${IDS.group}', 'https://hooks.example.test/locked', 'whsec_locked_test_secret')`);
    const wish = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "once" } });
    const wishId = wish.json.find_request.id;
    const lockOnWish = s.sql(`select count(*) from list_hub.webhook_deliveries where find_request_id = '${wishId}' and token_id = '${lockId}'`);
    assert(lockOnWish === "0", `list-locked token got wish job ${lockOnWish}`);
    const needs = await api(`/items/${IDS.memberItem}/find-request`, { method: "POST", body: { frequency: "once" } });
    assert(needs.status === 200, JSON.stringify(needs.json));
    const lockOnNeeds = s.sql(`select count(*) from list_hub.webhook_deliveries where find_request_id = '${needs.json.find_request.id}' and token_id = '${lockId}'`);
    assert(lockOnNeeds === "1", `list-locked token missed needs job ${lockOnNeeds}`);
    const lockAckWish = await api(`/find-requests/${wishId}/ack`, { method: "POST", token: lockTok });
    assert(lockAckWish.status === 404, `list-locked ack wish ${lockAckWish.status} ${JSON.stringify(lockAckWish.json)}`);
    const readSet = await rest("/rpc/lh_set_agent_webhook", { body: { p_token_id: readId, p_url: "https://hooks.example.test/r" } });
    assert(readSet.status >= 400, `read-only set webhook ${readSet.status} ${JSON.stringify(readSet.json)}`);
  });

  await check("resume enqueues find_request.resumed", async () => {
    const created = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "daily" } });
    const reqId = created.json.find_request.id;
    await api(`/items/${IDS.wishItem}/find-request/pause`, { method: "POST" });
    const resumed = await api(`/items/${IDS.wishItem}/find-request/resume`, { method: "POST" });
    assert(resumed.status === 200 && resumed.json.find_request.status === "pending", JSON.stringify(resumed.json));
    const n = s.sql(`select count(*) from list_hub.webhook_deliveries where find_request_id = '${reqId}' and event_type = 'find_request.resumed'`);
    assert(n === "1", `resumed jobs ${n}`);
  });

  await check("failed delivery stamps latest attempt; error is a coarse category", async () => {
    const reqId = s.sql(`select id from list_hub.find_requests where item_id = '${IDS.wishItem}' order by created_at desc limit 1`);
    assert(reqId, "missing find-request to stamp");
    const okJob = s.sql(`insert into list_hub.webhook_deliveries (group_id, token_id, find_request_id, event_type, payload, status)
      values ('${IDS.group}', '${IDS.token}', '${reqId}', 'find_request.created', '{}'::jsonb, 'queued')
      returning id`);
    s.sql(`select public.lh_webhook_record('${okJob}'::uuid, true, 204, null, false)`);
    const afterOk = s.sql(`select webhook_last_ok::text from list_hub.find_requests where id = '${reqId}'`);
    assert(afterOk === "t" || afterOk === "true", `after ok ${afterOk}`);
    const jobId = s.sql(`insert into list_hub.webhook_deliveries (group_id, token_id, find_request_id, event_type, payload, status)
      values ('${IDS.group}', '${IDS.token}', '${reqId}', 'find_request.created', '{}'::jsonb, 'queued')
      returning id`);
    s.sql(`select public.lh_webhook_record('${jobId}'::uuid, false, 502, 'http_502', false)`);
    const stamp = s.sql(`select webhook_last_ok::text || '|' || coalesce(webhook_last_status_code::text,'') || '|' || coalesce(webhook_last_error,'') from list_hub.find_requests where id = '${reqId}'`);
    assert(stamp === "false|502|http_502" || stamp === "f|502|http_502", `stamp ${stamp}`);
    const retry = s.sql(`select attempt_count::text || '|' || (next_attempt_at > now())::text from list_hub.webhook_deliveries where id = '${jobId}'`);
    assert(retry === "1|t" || retry === "1|true", `retry schedule ${retry}`);
  });

  await check("pending jobs are claimed atomically (no double send)", async () => {
    const reqId = s.sql(`select id from list_hub.find_requests where item_id = '${IDS.wishItem}' order by created_at desc limit 1`);
    s.sql(`update list_hub.webhook_deliveries set status = 'delivered' where find_request_id = '${reqId}'`);
    const jobId = s.sql(`insert into list_hub.webhook_deliveries (group_id, token_id, find_request_id, event_type, payload, status)
      values ('${IDS.group}', '${IDS.token}', '${reqId}', 'find_request.created', '{"id":"stable"}'::jsonb, 'queued')
      returning id`);
    const firstRaw = sqlErr(s, `select coalesce(public.lh_webhook_pending('${reqId}'::uuid, '${IDS.group}'::uuid)::text, 'null')`);
    let firstList;
    try { firstList = JSON.parse(firstRaw); } catch { throw new Error(`first claim not json: ${firstRaw}`); }
    assert(Array.isArray(firstList) && firstList.length === 1, `first claim ${firstRaw}`);
    const secondRaw = sqlErr(s, `select coalesce(public.lh_webhook_pending('${reqId}'::uuid, '${IDS.group}'::uuid)::text, 'null')`);
    let secondList;
    try { secondList = JSON.parse(secondRaw); } catch { throw new Error(`second claim not json: ${secondRaw}`); }
    const sending = s.sql(`select status from list_hub.webhook_deliveries where id = '${jobId}'`);
    assert(Array.isArray(secondList) && secondList.length === 0, `second claim ${secondRaw} first=${firstRaw} status=${sending}`);
    assert(sending === "sending", `job status after claim; first=${firstRaw} status=${sending}`);
  });

  await check("sweep delivers a due retry without the original find_request_id", async () => {
    s.sql(`update list_hub.webhook_deliveries set status = 'delivered' where group_id = '${IDS.group}'`);
    const reqId = s.sql(`select id from list_hub.find_requests where item_id = '${IDS.wishItem}' order by created_at desc limit 1`);
    assert(reqId, "missing find-request for sweep");
    const jobId = s.sql(`insert into list_hub.webhook_deliveries
      (group_id, token_id, find_request_id, event_type, payload, status, attempt_count, next_attempt_at, last_error)
      values ('${IDS.group}', '${IDS.token}', '${reqId}', 'find_request.created', '{"id":"due-retry"}'::jsonb, 'failed', 1, now() - interval '1 minute', 'http_502')
      returning id`);
    const claimedRaw = sqlErr(s, `select coalesce(public.lh_webhook_pending(NULL, NULL)::text, 'null')`);
    let claimed;
    try { claimed = JSON.parse(claimedRaw); } catch { throw new Error(`sweep claim not json: ${claimedRaw}`); }
    assert(Array.isArray(claimed) && claimed.some((j) => j.id === jobId), `global pending missed due retry ${claimedRaw}`);
    s.sql(`update list_hub.webhook_deliveries
              set status = 'failed', attempt_count = 1, next_attempt_at = now() - interval '1 second', last_error = 'http_502'
            where id = '${jobId}'`);
    const before = s.sql(`select status || '|' || attempt_count::text from list_hub.webhook_deliveries where id = '${jobId}'`);
    assert(before === "failed|1", `reset before http sweep ${before}`);
    const sweep = await fetch(`${s.apiBase}/webhooks/deliver`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_JWT}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sweep: true }),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    assert(sweep.status === 200 && sweep.json && sweep.json.sweep === true, JSON.stringify(sweep));
    const after = s.sql(`select status || '|' || attempt_count::text from list_hub.webhook_deliveries where id = '${jobId}'`);
    assert(after !== "failed|1" && after !== "sending|1", `http sweep did not process job ${after} ${JSON.stringify(sweep.json)}`);
    const kickFn = s.sql(`select list_hub.webhook_sweep_kick()::text`);
    assert(/not_configured/.test(kickFn), `sweep kick without vault ${kickFn}`);
  });

  await check("forged unsigned service_role JWT is 403 on /webhooks/deliver", async () => {
    const head = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ role: "service_role", iss: "supabase" })).toString("base64url");
    const forged = `${head}.${payload}.`;
    const sweep = await fetch(`${s.apiBase}/webhooks/deliver`, {
      method: "POST",
      headers: { Authorization: `Bearer ${forged}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sweep: true }),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    assert(sweep.status === 403, `sweep forged ${sweep.status} ${JSON.stringify(sweep.json)}`);
    const plain = await fetch(`${s.apiBase}/webhooks/deliver`, {
      method: "POST",
      headers: { Authorization: `Bearer ${forged}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    assert(plain.status === 403, `plain forged ${plain.status} ${JSON.stringify(plain.json)}`);
  });

  await check("PUT /me/webhook and GET /me expose url not secret", async () => {
    const set = await api("/me/webhook", { method: "PUT", body: { url: "https://hooks.example.test/grok" } });
    assert(set.status === 200 && set.json.secret && String(set.json.secret).startsWith("whsec_"), JSON.stringify(set.json));
    const me = await api("/me");
    assert(me.status === 200 && me.json.webhook && me.json.webhook.configured === true, JSON.stringify(me.json.webhook));
    assert(me.json.webhook.url === "https://hooks.example.test/grok", JSON.stringify(me.json.webhook));
    assert(!JSON.stringify(me.json).includes(set.json.secret), "GET /me leaked webhook secret");
    const cleared = await api("/me/webhook", { method: "DELETE" });
    assert(cleared.status === 200 && cleared.json.cleared, JSON.stringify(cleared.json));
  });

  await check("OpenAPI 1.14.0 documents find-requests and webhooks", async () => {
    const spec = await fetch(`${s.apiBase}/openapi.json`).then((r) => r.json());
    assert(spec.info.version === "1.14.0", spec.info.version);
    assert(spec.paths["/find-requests"] && spec.paths["/find-requests/{id}/complete"] && spec.paths["/me/webhook"], Object.keys(spec.paths).join(","));
  });
} finally {
  await s.stop();
}

let failed = 0;
for (const [name, status, why] of results) {
  console.log(`${status.padEnd(4)} ${name}${why ? " — " + why : ""}`);
  if (status === "FAIL") failed++;
}
if (failed) process.exit(1);
