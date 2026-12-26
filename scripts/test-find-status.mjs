import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const S = require("../find-status.js");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(repo, "app.js"), "utf8");
const sheetFn = app.slice(app.indexOf("function openFindOptions"), app.indexOf("function f(t, n)"));

const grok = { id: "t1", name: "grok", label: "Grok Bot", capability: "write" };
const claude = { id: "t2", name: "claude", label: "Claude", capability: "write" };
const now = Date.parse("2026-12-11T12:00:00Z");

assert.equal(S.agentPhrase([]).count, 0);
assert.match(S.noAgentHint(), /Menu/);
assert.match(S.requestStatusLine(null, []), /No AI agent is connected/);
assert.equal(S.hasHardcodedBotName(S.requestStatusLine(null, [])), false);
assert.equal(S.hasHardcodedBotName(S.sheetIntro("Tent", [])), false);
assert.equal(S.hasHardcodedBotName(S.sheetIntro("Tent", [grok])), false);

assert.equal(S.agentPhrase([grok]).phrase, "Grok Bot");
assert.equal(S.agentPhrase([grok, claude]).phrase, "Grok Bot and Claude");
assert.equal(S.agentPhrase([grok, claude, { id: "t3", label: "ChatGPT", capability: "write" }]).phrase, "your agents");

assert.equal(
  S.requestStatusLine({ status: "pending", frequency: "once" }, [grok]),
  "Waiting for Grok Bot to check",
);
assert.equal(
  S.requestStatusLine({ status: "pending", frequency: "once", webhook_last_ok: true }, [grok]),
  "Sent to Grok Bot",
);
assert.match(
  S.requestStatusLine({ status: "pending", frequency: "once", webhook_last_ok: false, webhook_last_status_code: 502 }, [grok]),
  /Couldn’t reach Grok Bot \(HTTP 502\)/,
);
assert.match(
  S.requestStatusLine({
    status: "active",
    frequency: "daily",
    last_run_at: "2026-12-11T10:00:00Z",
    next_run_at: "2026-12-12T10:00:00Z",
    last_summary: "Logged 2 eBay listings",
  }, [grok], now),
  /Last checked 2h ago/,
);
assert.doesNotMatch(
  S.requestStatusLine({
    status: "active",
    frequency: "daily",
    last_run_at: "2026-12-11T10:00:00Z",
    next_run_at: "2026-12-12T10:00:00Z",
    last_summary: "Logged 2 eBay listings",
  }, [grok], now),
  /Logged 2 eBay/,
);
assert.doesNotMatch(S.startSearchToast("once", [grok]), /[—–]/);
assert.match(
  S.requestStatusLine({
    status: "active",
    frequency: "daily",
    last_run_at: "2026-12-11T10:00:00Z",
    next_run_at: "2026-12-12T10:00:00Z",
  }, [grok], now),
  /Next check/,
);
assert.equal(
  S.requestStatusLine({ status: "pending", frequency: "once", fetched_at: "2026-12-11T11:59:00Z" }, [grok], now),
  "Grok Bot is checking…",
);
assert.match(S.startSearchToast("once", [grok]), /Grok Bot/);
assert.equal(S.hasHardcodedBotName(S.startSearchToast("once", [grok])), false);
assert.match(S.webhookStatusLine({ webhook_url: "https://example.test/wake", webhook_last_ok: false, webhook_last_status_code: 500 }), /failed/);
assert.equal(S.relTime("2026-12-11T11:59:58Z", now), "just now");
assert.equal(S.relTime("2026-12-11T12:00:02Z", now), "just now");
assert.doesNotMatch(S.relTime("2026-12-11T12:00:02Z", now), /in a moment/);
const pastFail = new Date(Date.now() - 2000).toISOString();
assert.match(
  S.webhookStatusLine({ webhook_url: "https://example.test/wake", webhook_last_ok: false, webhook_last_status_code: 502, webhook_last_attempt_at: pastFail }),
  /just now/,
);
assert.doesNotMatch(
  S.webhookStatusLine({ webhook_url: "https://example.test/wake", webhook_last_ok: false, webhook_last_status_code: 502, webhook_last_attempt_at: pastFail }),
  /in a moment/,
);
const skewFail = new Date(Date.now() + 2000).toISOString();
assert.doesNotMatch(
  S.webhookStatusLine({ webhook_url: "https://example.test/wake", webhook_last_ok: false, webhook_last_status_code: 502, webhook_last_attempt_at: skewFail }),
  /in a moment/,
);

assert.equal(S.hasHardcodedBotName(sheetFn), false, "openFindOptions still names a hardcoded bot");
assert.match(sheetFn, /Notes for the agent/);
assert.match(sheetFn, /Connect an AI in Menu/);
assert.doesNotMatch(app, /Ask Shopping Buddy/);
assert.doesNotMatch(app, /Notes for Shopping Buddy/);
assert.doesNotMatch(app, /Shopping Buddy will search/);
assert.doesNotMatch(app, /Shopping Buddy is not searching/);

console.log("ok find-status: no-agent, waiting, sent, last-checked, failure, no hardcoded bot name");
