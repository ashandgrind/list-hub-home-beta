import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const S = require("../space-area.js");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(repo, "app.js"), "utf8");
const index = readFileSync(join(repo, "index.html"), "utf8");

const pollock = "hh1";
const personal = "hh-personal";
const areaA = { id: "a-pollock-home", name: "Home", slug: "home", sort_order: 0, group_id: pollock };
const areaB = { id: "a-personal-home", name: "Home", slug: "home", sort_order: 0, group_id: personal };
// Personal Home first: reproduces startup picking w.areas[0] from the wrong space.
const areas = [areaB, areaA];
const lists = [
  { id: "l-house", name: "Pollock House List", group_id: pollock, area_id: areaA.id, status: "open" },
  { id: "l-wish", name: "Wishlist", group_id: pollock, area_id: areaA.id, status: "open" },
  { id: "l-gifts", name: "Gifts", group_id: personal, area_id: areaB.id, status: "open" }
];

function liveNames(space, activeAreaId, extraAreas, extraLists) {
  const allAreas = extraAreas || areas;
  const allLists = extraLists || lists;
  const spaceAreas = S.areasForGroup(allAreas, space, pollock);
  return allLists.filter(function (t) {
    if (space && space !== "all" && t.group_id !== space) return false;
    return S.listInArea(t, space, spaceAreas, activeAreaId);
  }).map(function (t) { return t.name; });
}

assert.deepEqual(S.areasForGroup(areas, "all", pollock), []);
assert.equal(S.areasForGroup(areas, pollock, pollock).length, 1);
assert.equal(S.areasForGroup(areas, pollock, pollock)[0].id, areaA.id);
assert.equal(S.areasForGroup(areas, personal, pollock)[0].id, areaB.id);

assert.equal(S.resolveAreaId(areas, "all", areaB.id, pollock), null);
assert.equal(S.resolveAreaId(areas, pollock, areaB.id, pollock), areaA.id, "foreign saved area must not stick on Pollock Home");
assert.equal(S.resolveAreaId(areas, pollock, areaA.id, pollock), areaA.id);
assert.equal(S.resolveAreaId(areas, personal, areaB.id, pollock), areaB.id);
assert.equal(S.resolveAreaId(areas, personal, null, pollock), areaB.id);

assert.equal(S.areaFilterActive(S.areasForGroup(areas, pollock, pollock), areaB.id), false);
assert.equal(S.areaFilterActive(S.areasForGroup(areas, pollock, pollock), areaA.id), false, "single-area space must not area-filter");

assert.deepEqual(liveNames("all", areaB.id), ["Pollock House List", "Wishlist", "Gifts"]);
assert.deepEqual(liveNames(pollock, areaB.id), ["Pollock House List", "Wishlist"], "Pollock Home must keep its lists when activeAreaId is Personal Home");
assert.deepEqual(liveNames(personal, areaA.id), ["Gifts"]);
assert.deepEqual(liveNames(personal, areaB.id), ["Gifts"]);

const work = { id: "a-pollock-work", name: "Work", slug: "work", sort_order: 1, group_id: pollock };
const multiAreas = [areaB, areaA, work];
const workList = { id: "l-work", name: "Office", group_id: pollock, area_id: work.id, status: "open" };
const multiLists = lists.concat([workList]);
const pollockAreas = S.areasForGroup(multiAreas, pollock, pollock);
assert.equal(pollockAreas.length, 2);
assert.equal(S.areaFilterActive(pollockAreas, areaA.id), true);
assert.deepEqual(liveNames(pollock, areaA.id, multiAreas, multiLists), ["Pollock House List", "Wishlist"]);
assert.deepEqual(liveNames(pollock, work.id, multiAreas, multiLists), ["Office"]);
assert.deepEqual(
  liveNames(pollock, areaB.id, multiAreas, multiLists),
  ["Pollock House List", "Wishlist", "Office"],
  "foreign activeAreaId must not hide a multi-area space's lists"
);
assert.deepEqual(liveNames("all", areaA.id, multiAreas, multiLists), ["Pollock House List", "Wishlist", "Gifts", "Office"]);

assert.equal(S.areaIdForGroup(areas, pollock, areaB.id, areaB.id, pollock), areaA.id);
assert.equal(S.areaIdForGroup(areas, pollock, areaA.id, areaB.id, pollock), areaA.id);
assert.equal(S.areaIdForGroup(areas, personal, null, null, pollock), areaB.id);
assert.equal(S.areaIdForGroup(areas, "all", areaA.id, areaA.id, pollock), null);
assert.equal(S.areaStorageKey(pollock), "lh-area:hh1");
assert.equal(S.areaStorageKey(personal), "lh-area:hh-personal");

const unscoped = { id: "a-legacy", name: "Home", sort_order: 0 };
assert.deepEqual(S.areasForGroup([unscoped, areaB], pollock, pollock).map((a) => a.id), ["a-legacy"]);
assert.deepEqual(S.areasForGroup([unscoped, areaB], personal, pollock).map((a) => a.id), [areaB.id]);

assert.match(index, /src="space-area\.js"/);
assert.match(app, /window\.LHSpaceArea/);
assert.match(app, /resolveActiveArea\(\)/);
assert.match(app, /setSpaceFilter\(/);
assert.match(app, /persistActiveArea\(\)/);
assert.match(app, /areaIdForGroup\(groupId\)/);
assert.doesNotMatch(app, /w\.activeAreaId = savedArea && w\.areas\.some/);
assert.doesNotMatch(app, /localStorage\.setItem\("lh-area:" \+ hhId\(\)/);

console.log("ok space-area: scoped filter, resolve, create-list area, app wiring");
