/* List Hub list switcher helpers.
   Works in the browser (window.LHLists) and in Node (module.exports). */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.LHLists = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var CANON_LIST = 0;
  var CANON_WISH = 1;
  var OTHER = 2;

  function featureKind(kind) {
    return String(kind || "").toLowerCase() === "wish" ? "wish" : "needs";
  }

  function isWishKind(kind) {
    return featureKind(kind) === "wish";
  }

  function isGroceryKind(kind) {
    return featureKind(kind) === "needs";
  }

  function isLive(list) {
    return !!(list && list.status !== "archived");
  }

  function inArea(list, areaId) {
    if (!areaId) return true;
    if (!list || !list.area_id) return true;
    return list.area_id === areaId;
  }

  function rank(list) {
    var kind = String(list && list.kind || "").toLowerCase();
    var slug = String(list && list.slug || "").toLowerCase();
    var name = String(list && list.name || "").toLowerCase();
    if ((kind === "needs" || kind === "grocery") && (slug === "list" || name === "list")) return CANON_LIST;
    if (kind === "wish" && (slug === "wish" || name === "wishlist")) return CANON_WISH;
    return OTHER;
  }

  function sortLists(lists) {
    return (lists || []).slice().sort(function (a, b) {
      var ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === OTHER) {
        var na = String(a && a.name || "");
        var nb = String(b && b.name || "");
        var byName = na.localeCompare(nb, undefined, { sensitivity: "base" });
        if (byName) return byName;
      }
      var ca = a && a.created_at || "";
      var cb = b && b.created_at || "";
      if (ca && cb && ca !== cb) return ca < cb ? -1 : 1;
      return String(a && a.id || "").localeCompare(String(b && b.id || ""));
    });
  }

  function visibleLists(lists, areaId) {
    return sortLists((lists || []).filter(function (list) {
      return isLive(list) && inArea(list, areaId);
    }));
  }

  function findVisible(lists, areaId, idOrSlug) {
    if (!idOrSlug) return null;
    var want = String(idOrSlug);
    return visibleLists(lists, areaId).find(function (list) {
      return list.id === want || list.slug === want;
    }) || null;
  }

  function storageKey(groupId, areaId) {
    return "lh-list:" + (groupId || "default") + (areaId ? ":" + areaId : "");
  }

  function readUrlList(search, hash) {
    try {
      var q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
      var fromQuery = q.get("list");
      if (fromQuery) return fromQuery;
    } catch (e) {}
    var h = String(hash || "");
    if (h.charAt(0) === "#") h = h.slice(1);
    if (!h) return null;
    if (h.indexOf("=") === -1 && h.indexOf("&") === -1) return decodeURIComponent(h);
    var parts = h.split("&");
    for (var i = 0; i < parts.length; i++) {
      var pair = parts[i].split("=");
      if (pair[0] === "list" && pair[1]) {
        try { return decodeURIComponent(pair[1]); } catch (err) { return pair[1]; }
      }
    }
    return null;
  }

  function pickList(opts) {
    opts = opts || {};
    var lists = visibleLists(opts.lists, opts.areaId);
    if (!lists.length) return null;
    var fromUrl = findVisible(opts.lists, opts.areaId, opts.urlId);
    if (fromUrl) return fromUrl;
    var fromSaved = findVisible(opts.lists, opts.areaId, opts.savedId);
    if (fromSaved) return fromSaved;
    if (opts.savedKind) {
      var want = featureKind(opts.savedKind);
      var byKind = lists.find(function (list) { return featureKind(list.kind) === want; });
      if (byKind) return byKind;
    }
    return lists[0];
  }

  function openCount(items, listId) {
    if (!listId) return 0;
    return (items || []).filter(function (item) {
      return item && item.list_id === listId && item.status === "needed";
    }).length;
  }

  function emptyCopy(list) {
    var wish = isWishKind(list && list.kind);
    var name = list && list.name ? list.name : (wish ? "Wishlist" : "List");
    if (wish) return name + " is empty. Add things you’d like someday.";
    return "Nothing on " + name + ". Add what you need. We'll sort it.";
  }

  function placeholder(list) {
    if (isWishKind(list && list.kind)) {
      var name = list && list.name ? list.name : "wishlist";
      return "Add to " + name + "…";
    }
    return "Add item…";
  }

  return {
    featureKind: featureKind,
    isWishKind: isWishKind,
    isGroceryKind: isGroceryKind,
    isLive: isLive,
    inArea: inArea,
    rank: rank,
    sortLists: sortLists,
    visibleLists: visibleLists,
    findVisible: findVisible,
    storageKey: storageKey,
    readUrlList: readUrlList,
    pickList: pickList,
    openCount: openCount,
    emptyCopy: emptyCopy,
    placeholder: placeholder
  };
});
