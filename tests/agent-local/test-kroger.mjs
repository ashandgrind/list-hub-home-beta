// Kroger aisle info on the agent API, against a mocked Products API. Never live Kroger.
// Run: node tests/agent-local/test-kroger.mjs
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { startStack, TOKEN, IDS, memberJwt } from "./stack.mjs";

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, "PASS", ""]); }
  catch (err) { results.push([name, "FAIL", String(err && err.message || err).split("\n")[0].slice(0, 280)]); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function startKrogerMock() {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://kroger.test");
    hits.push({ method: req.method, path: url.pathname, search: url.search });
    res.setHeader("Cache-Control", "max-age=60");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/connect/oauth2/token")) {
      res.writeHead(200);
      res.end(JSON.stringify({ access_token: "mock-kroger-token", expires_in: 1800, token_type: "Bearer" }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/products")) {
      const term = (url.searchParams.get("filter.term") || "").toLowerCase();
      const locationId = url.searchParams.get("filter.locationId") || "";
      if (term === "eggs" && locationId === "LOC-HOME") {
        res.writeHead(200);
        res.end(JSON.stringify({
          data: [{
            productId: "0001111041700",
            aisleLocations: [{
              description: "Aisle 12",
              number: "12",
              sequenceNumber: 40,
            }],
          }],
        }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        hits,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const mock = await startKrogerMock();
const s = await startStack({
  port: 54540,
  env: {
    KROGER_CLIENT_ID: "test-client",
    KROGER_CLIENT_SECRET: "test-secret",
    KROGER_API_BASE: mock.base,
  },
});
const api = (path, { method = "GET", body, token = TOKEN } = {}) =>
  fetch(s.apiBase + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const rpc = (name, args = {}, jwt) =>
  fetch(`${s.base}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, apikey: jwt, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const chris = memberJwt("chris");
const one = (q) => s.sql(q);

try {
  console.log(`local db ${s.db}; kroger mock ${mock.base}`);

  await check("aisle not configured: items have null aisle, GET /me says enabled false", async () => {
    const me = await api("/me");
    assert(me.status === 200 && me.json.kroger_aisles && me.json.kroger_aisles.enabled === false, `me ${JSON.stringify(me.json.kroger_aisles)}`);
    assert(me.json.kroger_aisles.credentials_configured === true, "creds should be configured in this stack");
    const list = await api("/list");
    assert(list.status === 200, `list ${list.status}`);
    const eggs = list.json.items.find((i) => i.name === "Eggs");
    assert(eggs, "Eggs missing");
    assert(eggs.aisle == null, `Eggs aisle ${JSON.stringify(eggs.aisle)}`);
  });

  let readToken = null;
  await check("write key sets locationId; item with a mapping gets aisle, item without does not", async () => {
    const put = await api("/kroger-aisles", { method: "PUT", body: { location_id: "LOC-HOME" } });
    assert(put.status === 200 && put.json.kroger_aisles && put.json.kroger_aisles.enabled === true, `put ${JSON.stringify(put.json)}`);
    assert(put.json.kroger_aisles.location_id === "LOC-HOME", `loc ${put.json.kroger_aisles.location_id}`);
    assert(one(`select kroger_location_id from list_hub.groups where id='${IDS.group}'`) === "LOC-HOME", "not stored on group");

    const list = await api("/list");
    const eggs = list.json.items.find((i) => i.name === "Eggs");
    assert(eggs && eggs.aisle && eggs.aisle.source === "kroger", `eggs ${JSON.stringify(eggs && eggs.aisle)}`);
    assert(eggs.aisle.description === "Aisle 12" && eggs.aisle.number === "12" && eggs.aisle.sequenceNumber === 40, `fields ${JSON.stringify(eggs.aisle)}`);
    assert(eggs.aisle.locationId === "LOC-HOME" && eggs.aisle.fetched_at, "missing locationId/fetched_at");

    const wish = await api("/wishlist");
    const chair = wish.json.items.find((i) => i.name === "Camping chair");
    assert(chair, "Camping chair missing");
    assert(chair.aisle == null, `chair aisle ${JSON.stringify(chair.aisle)}`);
  });

  await check("read-only key can read aisle info and setup, cannot set location", async () => {
    const created = await rpc("lh_create_agent_token", { name: "reader", p_capability: "read", p_group_id: IDS.group }, chris);
    assert(created.status === 200 && created.json.token, `create ${JSON.stringify(created.json)}`);
    readToken = created.json.token;
    const me = await api("/me", { token: readToken });
    assert(me.status === 200 && me.json.kroger_aisles.enabled === true, `me ${JSON.stringify(me.json.kroger_aisles)}`);
    const list = await api("/list", { token: readToken });
    const eggs = list.json.items.find((i) => i.name === "Eggs");
    assert(eggs && eggs.aisle && eggs.aisle.source === "kroger", `read eggs ${JSON.stringify(eggs && eggs.aisle)}`);
    const denied = await api("/kroger-aisles", { method: "PUT", body: { location_id: "OTHER" }, token: readToken });
    assert(denied.status === 403, `read put ${denied.status} ${JSON.stringify(denied.json)}`);
    assert(one(`select kroger_location_id from list_hub.groups where id='${IDS.group}'`) === "LOC-HOME", "read token changed location");
  });

  await check("cross-group isolation: other group does not see this location or these aisles", async () => {
    const known = "lh_othergrouptoken_kroger_0123456789abcdefghijklmnop";
    const knownHash = createHash("sha256").update(known).digest("hex");
    const otherId = "f0000000-0000-4000-8000-0000000000aa";
    one(`insert into list_hub.agent_tokens (id, group_id, name, token_hash, created_by, capability)
         values ('${otherId}', '${IDS.otherGroup}', 'other', '${knownHash}', 'sys', 'write')`);
    const me = await api("/me", { token: known });
    assert(me.status === 200, `other me ${me.status} ${JSON.stringify(me.json)}`);
    assert(me.json.token.group_id === IDS.otherGroup || me.json.token.household_id === IDS.otherGroup, `other token group ${JSON.stringify(me.json.token)}`);
    assert(me.json.kroger_aisles.enabled === false, `other enabled ${JSON.stringify(me.json.kroger_aisles)}`);
    const list = await api("/list", { token: known });
    assert(list.status === 200, `other list ${list.status}`);
    assert(!JSON.stringify(list.json).includes("Eggs"), `other list saw Test Home items ${JSON.stringify(list.json).slice(0, 200)}`);
  });
} finally {
  await s.stop();
  await mock.stop();
}

const s2 = await startStack({ port: 54550, env: { KROGER_API_BASE: "http://127.0.0.1:9" } });
try {
  await check("missing creds: location can be stored, aisle comes back null, credentials_configured false", async () => {
    const put = await fetch(s2.apiBase + "/kroger-aisles", {
      method: "PUT",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ location_id: "LOC-HOME" }),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    assert(put.status === 200 && put.json.kroger_aisles.credentials_configured === false, `put ${JSON.stringify(put.json)}`);
    const list = await fetch(s2.apiBase + "/list", { headers: { Authorization: `Bearer ${TOKEN}` } })
      .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    const eggs = list.json.items.find((i) => i.name === "Eggs");
    assert(eggs && eggs.aisle == null, `eggs aisle ${JSON.stringify(eggs && eggs.aisle)}`);
  });
} finally {
  await s2.stop();
}

let failed = 0;
for (const [name, status, why] of results) {
  if (status === "FAIL") failed++;
  console.log(`${status}  ${name}${why ? `\n      ${why}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
