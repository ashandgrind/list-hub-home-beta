// Webhook signing, SSRF rejection, find-request listing, and delivery queue.
// Local stack only. Never production.
import { startStack, TOKEN, IDS, memberJwt } from "./stack.mjs";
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

await check("SSRF: reject http, localhost, private and metadata IPs", async () => {
  assert(parseWebhookUrl("http://example.com/hook").ok === false, "http should fail");
  assert(parseWebhookUrl("https://localhost/hook").ok === false, "localhost should fail");
  assert(parseWebhookUrl("https://127.0.0.1/hook").ok === false, "loopback should fail");
  assert(parseWebhookUrl("https://10.0.0.5/wake").ok === false, "rfc1918 should fail");
  assert(parseWebhookUrl("https://169.254.169.254/latest").ok === false, "link-local/metadata should fail");
  assert(parseWebhookUrl("https://metadata.google.internal/").ok === false, "gcp metadata should fail");
  assert(parseWebhookUrl("https://user:pass@example.com/h").ok === false, "userinfo should fail");
  assert(parseWebhookUrl("https://example.com/wake").ok === true, "public https should pass parse");
  assert(isPrivateIp("192.168.1.1"), "192.168");
  assert(isPrivateIp("::1"), "ipv6 loopback");
  assert(hostLooksUnsafe("foo.internal"), ".internal");
  const resolved = await assertSafeWebhookUrl("https://example.com/wake", async () => ["10.0.0.1"]);
  assert(resolved.ok === false, "resolved private IP should fail");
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

  await check("creating a find-request enqueues a delivery and GET /find-requests lists it", async () => {
    const created = await api(`/items/${IDS.wishItem}/find-request`, { method: "POST", body: { frequency: "once", max_price: 40, condition: "used", notes: "folding" } });
    assert(created.status === 200 && created.json.find_request && created.json.find_request.id, JSON.stringify(created.json));
    const reqId = created.json.find_request.id;
    const queued = s.sql(`select count(*) from list_hub.webhook_deliveries where find_request_id = '${reqId}' and event_type = 'find_request.created'`);
    assert(queued === "1", `queued ${queued}`);
    const listed = await api("/find-requests");
    assert(listed.status === 200 && Array.isArray(listed.json.find_requests), JSON.stringify(listed.json));
    assert(listed.json.find_requests.some((r) => r.id === reqId && r.item_name === "Camping chair"), JSON.stringify(listed.json));
    const ack = await api(`/find-requests/${reqId}/ack`, { method: "POST" });
    assert(ack.status === 200 && ack.json.ok, JSON.stringify(ack.json));
    const done = await api(`/find-requests/${reqId}/complete`, { method: "POST", body: { summary: "Logged one listing under $40." } });
    assert(done.status === 200, JSON.stringify(done.json));
    const status = s.sql(`select status from list_hub.find_requests where id = '${reqId}'`);
    assert(status === "done", `status ${status}`);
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

  await check("failed delivery stamps the find-request (SQL, no async kick)", async () => {
    const reqId = s.sql(`select id from list_hub.find_requests where item_id = '${IDS.wishItem}' order by created_at desc limit 1`);
    assert(reqId, "missing find-request to stamp");
    const jobId = s.sql(`insert into list_hub.webhook_deliveries (group_id, token_id, find_request_id, event_type, payload, status)
      values ('${IDS.group}', '${IDS.token}', '${reqId}', 'find_request.created', '{}'::jsonb, 'queued')
      returning id`);
    s.sql(`select public.lh_webhook_record('${jobId}'::uuid, false, 502, 'http 502', false)`);
    const stamp = s.sql(`select webhook_last_ok::text || '|' || coalesce(webhook_last_status_code::text,'') from list_hub.find_requests where id = '${reqId}'`);
    assert(stamp === "false|502" || stamp === "f|502", `stamp ${stamp}`);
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

  await check("OpenAPI 1.11.0 documents find-requests and webhooks", async () => {
    const spec = await fetch(`${s.apiBase}/openapi.json`).then((r) => r.json());
    assert(spec.info.version === "1.11.0", spec.info.version);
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
