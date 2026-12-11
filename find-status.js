/* List Hub find-request status copy.
   Works in the browser (window.LHFindStatus) and in Node (module.exports). */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.LHFindStatus = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var BOT_NAME_RE = /shopping\s*buddy/i;

  function trim(v) {
    return String(v == null ? "" : v).trim();
  }

  function agentDisplayName(tok) {
    if (!tok) return "";
    return trim(tok.label || tok.name || "");
  }

  function isWriteAgent(tok) {
    if (!tok || tok.revoked_at) return false;
    return String(tok.capability || "write").toLowerCase() !== "read";
  }

  function connectedWriteAgents(tokens) {
    return (tokens || []).filter(isWriteAgent);
  }

  function agentPhrase(tokens, assignedId) {
    var list = connectedWriteAgents(tokens);
    var assigned = assignedId ? (tokens || []).find(function (t) { return t && t.id === assignedId; }) : null;
    if (assigned) {
      var name = agentDisplayName(assigned) || "your agent";
      return { names: [name], phrase: name, count: 1, assigned: true };
    }
    if (!list.length) return { names: [], phrase: "a connected AI", count: 0, assigned: false };
    var names = list.map(agentDisplayName).filter(Boolean);
    if (names.length === 1) return { names: names, phrase: names[0], count: 1, assigned: false };
    if (names.length === 2) return { names: names, phrase: names[0] + " and " + names[1], count: 2, assigned: false };
    return { names: names, phrase: "your agents", count: names.length, assigned: false };
  }

  function freqPhrase(freq) {
    return freq === "daily" ? "daily" : freq === "weekly" ? "weekly" : "once";
  }

  function relTime(iso, nowMs) {
    if (!iso) return "";
    var t = new Date(iso);
    if (isNaN(t)) return "";
    var now = nowMs == null ? Date.now() : nowMs;
    var n = Math.round((t.getTime() - now) / 1e3);
    var i = Math.abs(n), o, s;
    if (i < 45) return n >= 0 ? "in a moment" : "just now";
    if (i < 3600) o = Math.round(i / 60), s = o === 1 ? "1 min" : o + " min";
    else if (i < 86400) o = Math.round(i / 3600), s = o === 1 ? "1h" : o + "h";
    else if (i < 86400 * 14) o = Math.round(i / 86400), s = o === 1 ? "1 day" : o + " days";
    else return t.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return n > 0 ? "in " + s : s + " ago";
  }

  function relWhen(iso, nowMs) {
    if (!iso) return "";
    var t = new Date(iso);
    if (isNaN(t)) return "";
    var n = nowMs == null ? new Date() : new Date(nowMs);
    var day = function (d) { return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
    var o = Math.round((day(t) - day(n)) / 864e5);
    if (t.getTime() < n.getTime()) return relTime(iso, n.getTime());
    if (o === 0) return t.getTime() - n.getTime() < 90 * 60 * 1e3 ? relTime(iso, n.getTime()) : "today";
    if (o === 1) return "tomorrow";
    if (o < 8) return "in " + o + " days";
    return t.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function isOpen(req) {
    return req && (req.status === "pending" || req.status === "active" || req.status === "paused");
  }

  function requestBadge(req) {
    if (!isOpen(req)) return "";
    if (req.status === "paused") return "Paused";
    if (req.frequency === "once") return "Finding";
    if (req.frequency === "daily") return "Daily";
    return "Weekly";
  }

  function noAgentHint() {
    return "No AI agent is connected. A connected AI does the searching. Open Menu, then AI agents, to connect one.";
  }

  function sheetIntro(itemName, tokens, assignedId) {
    var who = agentPhrase(tokens, assignedId);
    var name = trim(itemName);
    if (!who.count) {
      return noAgentHint();
    }
    var look = who.count === 1
      ? "Ask " + who.phrase + " to look for “" + name + "”."
      : "Ask " + who.phrase + " to look for “" + name + "”.";
    return look + " Once now starts as soon as an agent checks or a webhook wakes it. Daily and Weekly keep searching. Agents without a webhook poll on a schedule or when you open a chat.";
  }

  function requestStatusLine(req, tokens, nowMs) {
    var who = agentPhrase(tokens, req && req.assigned_token_id);
    if (!req) {
      if (!who.count) return noAgentHint();
      return who.phrase + " is not searching this item.";
    }
    var last = req.last_run_at ? relTime(req.last_run_at, nowMs) : "";
    var next = req.next_run_at ? relWhen(req.next_run_at, nowMs) : "";
    if (req.status === "cancelled") return "Search stopped.";
    if (req.status === "done") return "One-time search finished" + (last ? " " + last : "") + ".";
    if (req.status === "paused") {
      return "Paused · was searching " + freqPhrase(req.frequency) + (last ? " · last checked " + last : "") + ".";
    }

    if (req.last_run_at) {
      var parts = ["Last checked " + (last || relTime(req.last_run_at, nowMs))];
      if (req.last_summary) parts.push(String(req.last_summary));
      if (req.frequency !== "once" && next) parts.push("Next check " + next);
      return parts.join(" · ");
    }

    if (req.fetched_at) {
      return who.phrase + " is checking…";
    }

    if (req.webhook_last_ok === true) {
      return "Sent to " + who.phrase;
    }
    if (req.webhook_last_ok === false) {
      var fail = "Couldn’t reach " + who.phrase;
      if (req.webhook_last_status_code) fail += " (HTTP " + req.webhook_last_status_code + ")";
      else if (req.webhook_last_error) fail += " (" + String(req.webhook_last_error).slice(0, 40) + ")";
      fail += ". It will still pick this up when it next checks.";
      return fail;
    }

    return "Waiting for " + who.phrase + " to check";
  }

  function startSearchToast(freq, tokens, assignedId) {
    var who = agentPhrase(tokens, assignedId);
    if (!who.count) return "Connect an AI agent in Menu first.";
    if (freq === "once") return "Sent to " + who.phrase + " — waiting for it to check";
    return "Searching " + freqPhrase(freq) + " · waiting for " + who.phrase;
  }

  function hasHardcodedBotName(text) {
    return BOT_NAME_RE.test(String(text || ""));
  }

  function webhookStatusLine(tok) {
    if (!tok || !tok.webhook_url) return "No webhook. This agent polls, or checks when someone opens a chat.";
    if (tok.webhook_last_ok === true) {
      return "Webhook ok" + (tok.webhook_last_attempt_at ? " · last " + relTime(tok.webhook_last_attempt_at) : "");
    }
    if (tok.webhook_last_ok === false) {
      var bit = tok.webhook_last_status_code ? "HTTP " + tok.webhook_last_status_code : (tok.webhook_last_error || "failed");
      return "Webhook failed (" + bit + ")" + (tok.webhook_last_attempt_at ? " · " + relTime(tok.webhook_last_attempt_at) : "");
    }
    return "Webhook set · waiting for a request";
  }

  return {
    agentDisplayName: agentDisplayName,
    connectedWriteAgents: connectedWriteAgents,
    agentPhrase: agentPhrase,
    freqPhrase: freqPhrase,
    relTime: relTime,
    relWhen: relWhen,
    isOpen: isOpen,
    requestBadge: requestBadge,
    noAgentHint: noAgentHint,
    sheetIntro: sheetIntro,
    requestStatusLine: requestStatusLine,
    startSearchToast: startSearchToast,
    hasHardcodedBotName: hasHardcodedBotName,
    webhookStatusLine: webhookStatusLine
  };
});
