/* Space-scoped area selection.
   Works in the browser (window.LHSpaceArea) and in Node (module.exports). */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.LHSpaceArea = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function areasForGroup(areas, spaceId, fallbackGroupId) {
    if (!spaceId || spaceId === "all") return [];
    return (areas || []).filter(function (a) {
      if (!a) return false;
      var gid = a.group_id;
      if (!gid) return spaceId === fallbackGroupId;
      return gid === spaceId;
    });
  }

  function areaBelongs(spaceAreas, areaId) {
    return !!(areaId && (spaceAreas || []).some(function (a) {
      return a && a.id === areaId;
    }));
  }

  function areaFilterActive(spaceAreas, activeAreaId) {
    var rows = spaceAreas || [];
    return rows.length > 1 && areaBelongs(rows, activeAreaId);
  }

  function listInArea(list, spaceId, spaceAreas, activeAreaId) {
    if (!spaceId || spaceId === "all") return true;
    if (!areaFilterActive(spaceAreas, activeAreaId)) return true;
    if (!list || !list.area_id) return true;
    return list.area_id === activeAreaId;
  }

  function resolveAreaId(areas, spaceId, savedAreaId, fallbackGroupId) {
    if (!spaceId || spaceId === "all") return null;
    var rows = areasForGroup(areas, spaceId, fallbackGroupId);
    if (areaBelongs(rows, savedAreaId)) return savedAreaId;
    return (rows[0] && rows[0].id) || null;
  }

  function areaIdForGroup(areas, groupId, activeAreaId, savedAreaId, fallbackGroupId) {
    if (!groupId || groupId === "all") return null;
    var rows = areasForGroup(areas, groupId, fallbackGroupId);
    if (areaBelongs(rows, activeAreaId)) return activeAreaId;
    if (areaBelongs(rows, savedAreaId)) return savedAreaId;
    return (rows[0] && rows[0].id) || null;
  }

  function areaStorageKey(spaceId) {
    return "lh-area:" + (spaceId || "me");
  }

  return {
    areasForGroup: areasForGroup,
    areaBelongs: areaBelongs,
    areaFilterActive: areaFilterActive,
    listInArea: listInArea,
    resolveAreaId: resolveAreaId,
    areaIdForGroup: areaIdForGroup,
    areaStorageKey: areaStorageKey
  };
});
