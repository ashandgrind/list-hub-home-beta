/* Stale magic-link URL fragments vs a live saved session.
   Works in the browser (window.LHAuthUrl) and in Node (module.exports).
   Call prepare() BEFORE supabase.createClient() so an expired #access_token
   cannot make supabase-js GET /auth/v1/user with a bad JWT and _removeSession(). */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.LHAuthUrl = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var SKEW_SEC = 30;
  var AUTH_TOKEN_KEY = /^sb-.+-auth-token$/;
  var AUTH_PARAM_KEYS = [
    "access_token", "refresh_token", "expires_at", "expires_in", "token_type",
    "type", "provider_token", "provider_refresh_token", "error", "error_code",
    "error_description"
  ];

  function safeDecode(value) {
    var s = String(value == null ? "" : value);
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch (e) {
      return s.replace(/\+/g, " ");
    }
  }

  function b64urlDecode(str) {
    var s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    var pad = s.length % 4;
    if (pad) s += "====".slice(pad);
    var bin;
    if (typeof atob === "function") bin = atob(s);
    else if (typeof Buffer !== "undefined") bin = Buffer.from(s, "base64").toString("binary");
    else return "";
    try {
      return decodeURIComponent(Array.prototype.map.call(bin, function (c) {
        return "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2);
      }).join(""));
    } catch (e) {
      return bin;
    }
  }

  function decodeJwtPayload(jwt) {
    var parts = String(jwt || "").split(".");
    if (parts.length < 2 || !parts[1]) return null;
    try {
      var json = b64urlDecode(parts[1]);
      if (!json) return null;
      var payload = JSON.parse(json);
      return payload && typeof payload === "object" ? payload : null;
    } catch (e) {
      return null;
    }
  }

  function numOrNull(v) {
    if (v == null || v === "") return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function parseAuthParams(location) {
    var hash = String((location && location.hash) || "").replace(/^#/, "");
    var search = String((location && location.search) || "").replace(/^\?/, "");
    var fromSearch = new URLSearchParams(search);
    var fromHash = new URLSearchParams(hash);
    var out = {};
    var i, k, v;
    for (i = 0; i < AUTH_PARAM_KEYS.length; i++) {
      k = AUTH_PARAM_KEYS[i];
      v = fromHash.get(k);
      if (v == null || v === "") v = fromSearch.get(k);
      if (v != null && v !== "") out[k] = v;
    }
    out._fromHash = !!(fromHash.get("access_token") || fromHash.get("error") || fromHash.get("error_description"));
    out._fromSearch = !!(fromSearch.get("access_token") || fromSearch.get("error") || fromSearch.get("error_description"));
    return out;
  }

  function hasAuthFragment(params) {
    return !!(params && (params.access_token || params.error || params.error_description));
  }

  function tokenExpirySec(accessToken, params) {
    var fromJwt = null;
    var payload = decodeJwtPayload(accessToken);
    if (payload) fromJwt = numOrNull(payload.exp);
    var fromHash = params ? numOrNull(params.expires_at) : null;
    if (fromJwt != null && fromHash != null) return Math.min(fromJwt, fromHash);
    return fromJwt != null ? fromJwt : fromHash;
  }

  function isExpiredExp(exp, nowSec, skew) {
    if (exp == null) return null;
    var skewSec = skew == null ? SKEW_SEC : Number(skew);
    if (!isFinite(skewSec)) skewSec = SKEW_SEC;
    return exp <= (nowSec || 0) + skewSec;
  }

  function readStoredSession(storage) {
    if (!storage) return null;
    try {
      var n = storage.length;
      var i, k, raw, obj, sess;
      for (i = 0; i < n; i++) {
        k = storage.key(i);
        if (!k || !AUTH_TOKEN_KEY.test(k)) continue;
        raw = storage.getItem(k);
        if (!raw || raw === "1" || raw === "true") continue;
        try {
          obj = JSON.parse(raw);
        } catch (e) {
          continue;
        }
        sess = obj && (obj.currentSession || obj);
        if (sess && sess.refresh_token) return sess;
      }
    } catch (e) {}
    return null;
  }

  function storedExpirySec(sess) {
    if (!sess) return null;
    var fromField = numOrNull(sess.expires_at);
    var fromJwt = tokenExpirySec(sess.access_token, null);
    if (fromField != null && fromJwt != null) return Math.min(fromField, fromJwt);
    return fromField != null ? fromField : fromJwt;
  }

  function cleanSearch(search) {
    var raw = String(search || "");
    if (raw.charAt(0) === "?") raw = raw.slice(1);
    if (!raw) return "";
    var p = new URLSearchParams(raw);
    var i, changed = false;
    for (i = 0; i < AUTH_PARAM_KEYS.length; i++) {
      if (p.has(AUTH_PARAM_KEYS[i])) {
        p.delete(AUTH_PARAM_KEYS[i]);
        changed = true;
      }
    }
    if (!changed) return String(search || "").indexOf("?") === 0 || !search ? String(search || "") : "?" + raw;
    var s = p.toString();
    return s ? "?" + s : "";
  }

  function stripAuthUrl(location, history) {
    if (!location) return;
    var next = String(location.pathname || "/") + cleanSearch(location.search || "");
    try {
      if (history && typeof history.replaceState === "function") {
        history.replaceState(null, "", next);
      }
    } catch (e) {}
  }

  function errorMessage(params) {
    if (!params) return "";
    if (params.error_description) return safeDecode(params.error_description);
    if (params.error) return safeDecode(params.error).replace(/_/g, " ");
    return "";
  }

  function result(fields) {
    var r = {
      action: "none",
      kept: false,
      stripped: false,
      recovery: false,
      error: "",
      reason: ""
    };
    var k;
    for (k in fields) if (Object.prototype.hasOwnProperty.call(fields, k)) r[k] = fields[k];
    return r;
  }

  function prepare(opts) {
    opts = opts || {};
    var location = opts.location || {};
    var history = opts.history;
    var storage = opts.storage;
    var nowSec = opts.nowSec;
    if (nowSec == null) nowSec = Math.floor(Date.now() / 1000);
    var params;
    try {
      params = parseAuthParams(location);
    } catch (e) {
      return result({ action: "none", reason: "unparseable" });
    }
    if (!hasAuthFragment(params)) return result({ action: "none" });

    var recovery = params.type === "recovery";
    if (params.error || params.error_description) {
      stripAuthUrl(location, history);
      return result({
        action: "error",
        stripped: true,
        recovery: recovery,
        error: errorMessage(params) || "That sign-in link didn’t work",
        reason: "error"
      });
    }

    var accessToken = params.access_token || "";
    var exp = null;
    var expired = null;
    try {
      exp = tokenExpirySec(accessToken, params);
      expired = isExpiredExp(exp, nowSec, opts.skewSec);
    } catch (e) {
      expired = null;
      exp = null;
    }
    var stored = null;
    try {
      stored = readStoredSession(storage);
    } catch (e) {
      stored = null;
    }
    var storedExp = storedExpirySec(stored);

    function strip(reason, error) {
      stripAuthUrl(location, history);
      return result({
        action: "strip",
        stripped: true,
        recovery: false,
        reason: reason,
        error: error || ""
      });
    }

    if (expired === true) {
      return strip("expired", stored ? "" : "Email link is invalid or has expired");
    }
    if (stored && stored.refresh_token) {
      if (stored.access_token && accessToken && stored.access_token === accessToken) {
        return strip("matches", "");
      }
      if (exp != null && storedExp != null && exp <= storedExp) {
        return strip("older", "");
      }
      if (expired == null && !decodeJwtPayload(accessToken) && params.expires_at == null) {
        return strip("unparseable", "");
      }
    }
    return result({
      action: "keep",
      kept: true,
      recovery: recovery,
      reason: expired == null ? "unparseable" : "fresh"
    });
  }

  function prepareFromWindow() {
    if (typeof window === "undefined") return result({ action: "none" });
    try {
      return prepare({
        location: window.location,
        history: window.history,
        storage: window.localStorage,
        nowSec: Math.floor(Date.now() / 1000)
      });
    } catch (e) {
      return result({ action: "none", reason: "unparseable" });
    }
  }

  function scrubAuthHash(location, history) {
    try {
      var params = parseAuthParams(location || {});
      if (!hasAuthFragment(params)) return false;
      stripAuthUrl(location, history);
      return true;
    } catch (e) {
      return false;
    }
  }

  function scrubHashFromWindow() {
    if (typeof window === "undefined") return false;
    try {
      return scrubAuthHash(window.location, window.history);
    } catch (e) {
      return false;
    }
  }

  return {
    SKEW_SEC: SKEW_SEC,
    decodeJwtPayload: decodeJwtPayload,
    tokenExpirySec: tokenExpirySec,
    isExpiredExp: isExpiredExp,
    parseAuthParams: parseAuthParams,
    readStoredSession: readStoredSession,
    prepare: prepare,
    prepareFromWindow: prepareFromWindow,
    scrubAuthHash: scrubAuthHash,
    scrubHashFromWindow: scrubHashFromWindow
  };
});
