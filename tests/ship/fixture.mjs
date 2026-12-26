// Scratch-data supabase mock injected into the List Hub page.
// Never talks to production. Query flags: signedout=1, ellen=1, seed=empty|one|many
export const TEST_EMAIL = "ship-test@example.test";
export const TEST_PASSWORD = "scratch-pass-only";
export const ELLEN_EMAIL = "ship-ellen@example.test";

const grocery = [
  "Shredded lettuce", "Bananas", "Chicken", "Ground beef", "Eggs", "Cottage cheese",
  "Coffee", "Oikos yogurt", "Tide pods", "Toilet paper", "Paper towels", "Ibuprofen",
  "Shampoo", "Cat litter", "HDMI cable", "Socks", "Protein bars", "Fruity Pebbles",
  "Diapers", "Motor oil", "New batteries", "Olive oil", "Rice", "Black beans",
  "Salsa", "Tortillas", "Cheddar", "Butter", "Milk", "Orange juice", "Frozen peas",
  "Ice cream", "Dish soap", "Trash bags", "Paper plates", "Napkins", "Garlic",
  "Onions", "Carrots", "Spinach"
];

export function mockScript() {
  return `<script>
window.LH_CONFIG = { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "test-anon" };
window.__lhShip = { inserts: [], deletes: 0, dialogs: 0 };
(function () {
  var params = String(location.search || "");
  var who = /ellen=1/.test(params) ? "ellen" : "chris";
  var seed = /seed=empty/.test(params) ? "empty" : (/seed=one/.test(params) ? "one" : "many");
  var signedOut = /signedout=1/.test(params);
  var TEST_EMAIL = ${JSON.stringify(TEST_EMAIL)};
  var TEST_PASSWORD = ${JSON.stringify(TEST_PASSWORD)};
  var ELLEN_EMAIL = ${JSON.stringify(ELLEN_EMAIL)};
  var grocery = ${JSON.stringify(grocery)};
  function item(id, listId, name, extra) {
    return Object.assign({
      id: id, list_id: listId, name: name, qty: null, status: "needed",
      created_by: who === "ellen" ? "Ellen" : "Chris", category: "Food",
      category_source: "local", created_at: "2026-12-01T10:00:00Z"
    }, extra || {});
  }
  var shared = { id: "hh1", name: "Pollock Home", role: who === "ellen" ? "member" : "owner", active: true, is_personal: false };
  var chrisPersonal = { id: "hh-chris", name: "Personal", role: "owner", active: false, is_personal: true };
  var ellenPersonal = { id: "hh-ellen", name: "Personal", role: "owner", active: false, is_personal: true };
  var listNeeds = { id: "l-needs", slug: "list", name: "List", kind: "needs", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:00Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listWish = { id: "l-wish", slug: "wish", name: "Wishlist", kind: "wish", status: "open", area_id: "a-home", created_at: "2026-01-01T00:00:01Z", visibility: "group", builtin: true, created_by: null, member_ids: [], group_id: "hh1", group_name: "Pollock Home", is_personal: false };
  var listGifts = { id: "l-gifts", slug: "gifts", name: "Gifts", kind: "wish", status: "open", area_id: null, created_at: "2026-12-01T00:00:00Z", visibility: "private", builtin: false, created_by: "u1", member_ids: [], group_id: "hh-chris", group_name: "Personal", is_personal: true };
  var listBooks = { id: "l-books", slug: "books", name: "Books", kind: "wish", status: "open", area_id: null, created_at: "2026-12-02T00:00:00Z", visibility: "group", builtin: false, created_by: "u2", member_ids: [], group_id: "hh-ellen", group_name: "Personal", is_personal: true };
  var manyGrocery = grocery.concat(grocery.map(function (n) { return n + " (pack)"; })).map(function (name, i) {
    return item("g" + i, "l-needs", name, { created_at: "2026-12-01T10:" + String(i).padStart(2, "0") + ":00Z" });
  });
  var oneItem = [item("i-one", "l-needs", "Eggs")];
  var chrisItems = seed === "empty" ? [] : (seed === "one" ? oneItem : manyGrocery.concat([
    item("w0", "l-wish", "New PC", { category: "Electronics" }),
    item("f0", "l-gifts", "Secret Chris Gift", { category: "Other" })
  ]));
  var ellenItems = seed === "empty" ? [] : (seed === "one" ? [item("i-one", "l-needs", "Eggs")] : [
    item("e1", "l-needs", "Eggs"),
    item("e2", "l-books", "Circe", { category: "Other" })
  ]);
  var BOOT = {
    member: who === "ellen"
      ? { group_id: "hh1", household_id: "hh1", email: ELLEN_EMAIL, display_name: "Ellen", role: "member", user_id: "u2", personal_group_id: "hh-ellen" }
      : { group_id: "hh1", household_id: "hh1", email: TEST_EMAIL, display_name: "Ship", role: "owner", user_id: "u1", personal_group_id: "hh-chris" },
    group: shared, household: shared,
    groups: who === "ellen" ? [shared, ellenPersonal] : [shared, chrisPersonal],
    households: who === "ellen" ? [shared, ellenPersonal] : [shared, chrisPersonal],
    members: [
      { user_id: "u1", display_name: "Ship", role: "owner", email: TEST_EMAIL },
      { user_id: "u2", display_name: "Ellen", role: "member", email: ELLEN_EMAIL }
    ],
    areas: [{ id: "a-home", name: "Home", slug: "home", sort_order: 0, group_id: "hh1" }],
    stores: [{ id: "s1", slug: "publix", name: "Publix", kind: "grocery", sort_order: 1, app_hint: null, group_id: "hh1" }],
    lists: who === "ellen" ? [listNeeds, listWish, listBooks] : [listNeeds, listWish, listGifts],
    items: who === "ellen" ? ellenItems : chrisItems,
    history: [], prefs: [], cats: {}, trips: [], recents: []
  };
  window.__lhShip.boot = BOOT;
  var chrisSession = { access_token: "test-token", user: { id: "u1", email: TEST_EMAIL, user_metadata: { has_password: true } } };
  var ellenSession = { access_token: "test-token", user: { id: "u2", email: ELLEN_EMAIL, user_metadata: { has_password: true } } };
  var SESSION = signedOut ? null : (who === "ellen" ? ellenSession : chrisSession);
  var authListeners = [];
  function q(table) {
    var inserted = null, pendingUpdate = null, pendingDelete = false, eqCol = null, eqVal = null;
    var api = {
      select: function () { return api; },
      insert: function (row) {
        var rec = Array.isArray(row) ? row[0] : row;
        if (table === "lh_items") {
          rec = Object.assign({ id: "i-new-" + Date.now() + "-" + Math.random().toString(16).slice(2), status: "needed" }, rec);
          BOOT.items.push(rec);
          window.__lhShip.inserts.push(rec.name);
        }
        inserted = rec;
        return api;
      },
      update: function (row) { pendingUpdate = row; inserted = row; return api; },
      upsert: function () { return api; },
      delete: function () { pendingDelete = true; return api; },
      eq: function (col, val) {
        eqCol = col; eqVal = val;
        if (pendingUpdate && table === "lh_items") {
          BOOT.items.forEach(function (it) { if (it[col] === val) Object.assign(it, pendingUpdate); });
        }
        if (pendingDelete && table === "lh_items") {
          window.__lhShip.deletes++;
          BOOT.items = BOOT.items.filter(function (it) { return it[col] !== val; });
        }
        return api;
      },
      in: function () { return api; },
      order: function () { return api; },
      limit: function () { return api; },
      single: function () { return Promise.resolve({ data: Array.isArray(inserted) ? inserted[0] : inserted, error: null }); },
      then: function (a, b) { return Promise.resolve({ data: inserted || [], error: null }).then(a, b); }
    };
    return api;
  }
  window.supabase = {
    createClient: function () {
      return {
        auth: {
          getSession: function () { return Promise.resolve({ data: { session: SESSION }, error: null }); },
          getUser: function () { return Promise.resolve({ data: { user: SESSION && SESSION.user }, error: null }); },
          onAuthStateChange: function (cb) {
            authListeners.push(cb);
            setTimeout(function () { cb("INITIAL_SESSION", SESSION); }, 0);
            return { data: { subscription: { unsubscribe: function () {} } } };
          },
          signInWithPassword: function (creds) {
            var email = String(creds && creds.email || "").toLowerCase();
            var pass = creds && creds.password;
            var ok = pass === TEST_PASSWORD && (email === TEST_EMAIL || email === ELLEN_EMAIL);
            if (!ok) return Promise.resolve({ data: { session: null }, error: { message: "Invalid login credentials" } });
            SESSION = email === ELLEN_EMAIL ? ellenSession : chrisSession;
            who = email === ELLEN_EMAIL ? "ellen" : "chris";
            setTimeout(function () { authListeners.forEach(function (cb) { cb("SIGNED_IN", SESSION); }); }, 0);
            return Promise.resolve({ data: { session: SESSION, user: SESSION.user }, error: null });
          },
          signOut: function () {
            SESSION = null;
            setTimeout(function () { authListeners.forEach(function (cb) { cb("SIGNED_OUT", null); }); }, 0);
            return Promise.resolve({ error: null });
          }
        },
        rpc: function (name, args) {
          if (name === "lh_bootstrap") return Promise.resolve({ data: BOOT, error: null });
          if (name === "lh_self_serve_signup") return Promise.resolve({ data: false, error: null });
          if (name === "lh_auth_hint") {
            return Promise.resolve({ data: { member: true, invited: false, account: true, password_set: true, can_signup: false }, error: null });
          }
          if (name === "lh_list_invites") return Promise.resolve({ data: [], error: null });
          if (name === "lh_is_admin") return Promise.resolve({ data: false, error: null });
          if (name === "lh_list_embed_tokens") return Promise.resolve({ data: [], error: null });
          if (name === "lh_list_agent_tokens") return Promise.resolve({ data: [], error: null });
          if (name === "lh_repurchase_status") return Promise.resolve({ data: [], error: null });
          return Promise.resolve({ data: null, error: null });
        },
        from: function (table) { return q(table); }
      };
    }
  };
})();
</script>`;
}

export function injectMock(html) {
  const mock = mockScript();
  let out = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js[\s\S]*?<\/script>\s*/g, "");
  if (/<script src="[^"]*config[^"]*"><\/script>/.test(out)) {
    out = out.replace(/<script src="[^"]*config[^"]*"><\/script>/, mock);
  } else {
    out = out.replace("</head>", mock + "\n</head>");
  }
  return out;
}
