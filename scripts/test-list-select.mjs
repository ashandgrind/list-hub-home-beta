import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const L = require("../list-select.js");

const HOME = "area-home";
const WORK = "area-work";
const LIST = {
  id: "id-list", slug: "list", name: "List", kind: "needs", status: "open",
  area_id: HOME, created_at: "2026-01-01T00:00:00Z"
};
const WISH = {
  id: "id-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open",
  area_id: HOME, created_at: "2026-01-01T00:00:01Z"
};
const GIFTS = {
  id: "id-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open",
  area_id: HOME, created_at: "2026-06-01T00:00:00Z"
};
const COSTCO = {
  id: "id-costco", slug: "costco-run", name: "Costco run", kind: "needs", status: "open",
  area_id: HOME, created_at: "2026-03-01T00:00:00Z"
};
const WORK_LIST = {
  id: "id-work", slug: "work", name: "Work", kind: "needs", status: "open",
  area_id: WORK, created_at: "2026-02-01T00:00:00Z"
};
const ARCHIVED = {
  id: "id-old", slug: "old", name: "Old", kind: "wish", status: "archived",
  area_id: HOME, created_at: "2026-01-02T00:00:00Z"
};
const GROCERY_LEGACY = {
  id: "id-groc", slug: "list", name: "List", kind: "grocery", status: "open",
  area_id: HOME, created_at: "2025-01-01T00:00:00Z"
};

const all = [GIFTS, ARCHIVED, COSTCO, WISH, WORK_LIST, LIST];

assert.equal(L.featureKind("wish"), "wish");
assert.equal(L.featureKind("needs"), "needs");
assert.equal(L.featureKind("grocery"), "needs");
assert.equal(L.featureKind("other"), "needs");
assert.equal(L.isWishKind("wish"), true);
assert.equal(L.isGroceryKind("grocery"), true);

const visible = L.visibleLists(all, HOME);
assert.deepEqual(visible.map((x) => x.name), ["List", "Wishlist", "Costco run", "Gifts"]);
assert.ok(!visible.some((x) => x.status === "archived"), "archived lists stay out of the switcher");
assert.ok(!visible.some((x) => x.id === WORK_LIST.id), "other-area lists stay out of the active area");

const workVisible = L.visibleLists(all, WORK);
assert.deepEqual(workVisible.map((x) => x.name), ["Work"]);

const extras = L.sortLists([GIFTS, COSTCO, { id: "z", name: "Party", kind: "wish", status: "open" }]);
assert.deepEqual(extras.map((x) => x.name), ["Costco run", "Gifts", "Party"], "extra lists sort by name");

assert.equal(L.rank(GROCERY_LEGACY), 0, "legacy grocery List still ranks first");

const items = [
  { id: "1", list_id: LIST.id, status: "needed" },
  { id: "2", list_id: LIST.id, status: "needed" },
  { id: "3", list_id: LIST.id, status: "checked" },
  { id: "4", list_id: GIFTS.id, status: "needed" }
];
assert.equal(L.openCount(items, LIST.id), 2);
assert.equal(L.openCount(items, GIFTS.id), 1);
assert.equal(L.openCount(items, WISH.id), 0);

assert.equal(L.pickList({ lists: all, areaId: HOME }).id, LIST.id, "default is canonical List");
assert.equal(L.pickList({ lists: all, areaId: HOME, savedId: GIFTS.id }).id, GIFTS.id);
assert.equal(
  L.pickList({ lists: all, areaId: HOME, savedId: ARCHIVED.id }).id,
  LIST.id,
  "archived saved id falls back"
);
assert.equal(
  L.pickList({ lists: all, areaId: HOME, savedId: "gone", savedKind: "wish" }).id,
  WISH.id,
  "kind fallback uses canonical Wishlist"
);
assert.equal(
  L.pickList({ lists: all, areaId: HOME, urlId: "gifts", savedId: LIST.id }).id,
  GIFTS.id,
  "URL / deep link wins over saved id"
);
assert.equal(L.pickList({ lists: all, areaId: HOME, urlId: GIFTS.id }).id, GIFTS.id);
assert.equal(
  L.pickList({ lists: all, areaId: WORK, savedId: GIFTS.id }).id,
  WORK_LIST.id,
  "saved list in another area is not used"
);

assert.equal(L.readUrlList("?list=gifts", ""), "gifts");
assert.equal(L.readUrlList("?foo=1&list=" + GIFTS.id, ""), GIFTS.id);
assert.equal(L.readUrlList("", "#list=gifts"), "gifts");
assert.equal(L.readUrlList("", "#gifts"), "gifts");
assert.equal(L.readUrlList("", ""), null);

assert.equal(L.storageKey("group-1"), "lh-list:group-1");
assert.equal(L.storageKey("group-1", "area-home"), "lh-list:group-1:area-home");
assert.equal(L.placeholder(GIFTS), "Add to Gifts…");
assert.equal(L.placeholder(LIST), "Add item…");
assert.match(L.emptyCopy(GIFTS), /Gifts is empty/);
assert.match(L.emptyCopy(LIST), /Nothing on List/);

const many = [];
for (let i = 0; i < 8; i++) {
  many.push({
    id: "extra-" + i,
    slug: "extra-" + i,
    name: "List " + (i + 1),
    kind: i % 2 ? "wish" : "needs",
    status: "open",
    area_id: HOME
  });
}
const eight = L.visibleLists([LIST, WISH].concat(many), HOME);
assert.equal(eight.length, 10);
assert.equal(eight[0].name, "List");
assert.equal(eight[1].name, "Wishlist");

console.log("ok list-select: order, area, archive fallback, URL, counts");
