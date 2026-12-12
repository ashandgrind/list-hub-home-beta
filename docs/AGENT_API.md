# List Hub Agent API

Any AI assistant (Grok Bot, ChatGPT, Claude, a custom agent) can do the same household list work a person can in the app, except minting or managing API tokens, TV embed links, or changing passwords.

A group can be a household, roommates, or a shop crew. The grocery category name "Household" is unchanged.

## How to be a great List Hub helper

### First connect

Your first action is always `GET /me`. Tell the user `first_run_brief` from that response, speaking to them (`I can ...`), then ask which they want first. Do not add or change anything until they pick. Do this once per conversation.

### Rules

- Read before you write. Call `GET /lists`, then `GET /list?format=json&status=open` (and `GET /wishlist` for wish lists, or `GET /items` for every list like the app All view). `GET /lists` is only the lists this token can see. A token belongs to one group: a shared household, or that user's Personal space. Group-wide tokens do not see private or specific-people lists, and never another person's Personal lists. A list-scoped token can see that one list even if it is private. Use `list_id` when adding so the item lands on the right one. Skip what is already on that list.
- Never say you added, marked, removed, or invited until that write came back ok. After `GET /list`, if anything still needs adding or marking, the next step is that write. If every requested item is already on the list, skip the write, say so, and stop.
- Confirm before removing or clearing more than one item. A single clearly matched item can be removed or marked bought right away. Ask first when several items match, when they asked to remove or clear more than one item, or for store deletes and custom list deletes. Store delete: call `DELETE /stores/{id}` without confirm, show the preview, then `?confirm=true` only after they say yes. Custom list delete: call `DELETE /lists/{id}` without confirm, show the preview (the list and its item count), then `?confirm=true` only after they say yes. That permanently deletes the list and its items. If they ask to delete the built-in List or Wishlist, refuse right away and offer to rename or archive it (`400 protected_list` on DELETE). `POST /items/clear-done` only marks items that are already checked or bought; never use it to empty an open list of needed items.
- For a store run, `GET /store-list?store=...` then `POST /trips` with `store` and those item ids. `item_ids` may mix lists; optional `list_ids` pulls every needed item from those lists. Checking a trip item off updates it on its own list.
- Restocks: `GET /repurchase` (it includes last purchase dates). Say `last bought <Mon D> at <store>`. Before suggesting a merge, `GET /possible-duplicates?name=X` (one name vs the group's names; whole-name similarity plus a generic-token stoplist). Ask the user if two names are the same, then `POST /aliases`. Snooze or never-ask on their behalf when they say so (group-wide write token; list-scoped tokens get `403`).
- Invites: `POST /invites` returns an `lhi_` token once. Show it. Do not email anyone.

Things they can say: add milk and eggs; what's on all the lists; move milk to Costco run; rename Costco run; delete my Camping list; find the cheapest price on a Yeti cooler; what do I need at Publix; plan my Costco run; what are we low on.

`GET /` returns `tips`, `examples`, and `first_run_brief`. `GET /me` also returns `first_run_brief`. The in-app copy-instructions (Menu, AI agents) say the same thing, then a compact endpoint list. Base URL once, relative paths after that.

Eval fixture for how models follow this: [`tests/agent-eval/prompts.json`](../tests/agent-eval/prompts.json).

Tokens are created in the app: **Menu > AI agents**. The plaintext token is shown **once**. Only a SHA-256 hash is stored. Each token has a **label** (defaults to its name). Items the token adds show that label as who added them, and a group member can tap the label in Menu > AI agents to rename it. Renaming relabels items the token already added, because the app shows the token's current label.

Tables live in schema `list_hub`. OpenAPI version: `1.14.0`. Setup from zero: [HANDOFF.md](HANDOFF.md).

Every user has a **Personal** space (a single-member `is_personal` group) plus zero or more **shared groups**. Shared groups are how people share lists (Pollock Home's List and Wishlist stay in that group). The app All view shows shared-group lists and that user's Personal lists together. Custom lists inside a shared group can still be `visibility=group` (everyone in the group, default), `private` (creator only), or `selected` (creator plus chosen members). Built-in List and Wishlist stay group-wide in shared groups. `GET /lists` is the catalog **for this token**. Group-wide tokens only see `visibility=group` lists in **that token's group**, so another member's private gift list and another person's Personal lists are not leaked. Recents, find-requests, history, and possible-duplicates follow the same rule. A list-scoped token can see that one list even if it is private (minting already required access). Agent-created lists (`POST /lists`) stay group-visible. `GET /items` returns items from every list this token can see, regardless of kind. `GET /list` without `list_id` still returns grocery items from every grocery list this token can see; `GET /wishlist` does the same for wish lists. Pass `list_id` when you mean one list.

Phase one adds invite-only signup (self-serve is behind a flag, default off), several groups per person, list areas, a store walk-list endpoint, scoped tokens (read vs write, whole group vs one list), and optional Kroger aisle lookup. Existing `lh_` tokens stay group-wide write. JSON still includes deprecated `household_id` / `household` aliases (still returned; removal in OpenAPI 2.0). Later a remote MCP server with OAuth can mint the same token rows.

## Deploy (backend first, then the app)

Merging to `main` deploys the front end only (Vercel). Migrations and edge functions are `supabase` CLI on the dedicated project.

1. Apply `supabase/migrations/` (`supabase db push`) on the empty project. That set is complete through `20261211120000_list_hub_find_webhooks.sql` (**applied and live**) and `20261212120000_list_hub_list_visibility.sql` (**applied and live**, OpenAPI 1.13.0 per-list visibility). Then `20261212130000_list_hub_personal_spaces.sql` (OpenAPI 1.14.0, Personal space per user + shared groups): apply only when the owner says yes, matching app + `lh-agent-api` together. There is no degrade path if the schema is missing. Do not apply `20261212130000` to production until the owner says yes.

2. Deploy the edge function with **JWT verification OFF**. Auth is the `lh_` bearer token, checked with the service role.

   ```bash
   supabase functions deploy lh-agent-api --no-verify-jwt
   ```

   Source: [`supabase/functions/lh-agent-api/index.ts`](../supabase/functions/lh-agent-api/index.ts). Config: [`supabase/config.toml`](../supabase/config.toml) (`verify_jwt = false`). `lh-agent-api` imports `../_shared/webhooks.js`. `supabase functions deploy` bundles `supabase/functions/_shared/` with every function; keep that folder (do not move the helper into the function directory without updating the import). Delivery pins DNS: resolve, allow only public unicast, connect to that IP while SNI and Host stay the hostname, port 443, no redirects. Failed webhook jobs retry on the next group kick and on a global sweep (`POST /webhooks/deliver` `{ "sweep": true }`). Apply `20261212130000` and ship this `lh-agent-api` (OpenAPI 1.14.0) to production only when the owner says yes.

3. **Function env (names only):** auto-injected `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Optional: `LISTHUB_API_BASE`, `KROGER_CLIENT_ID`, `KROGER_CLIENT_SECRET`, `LISTHUB_WEBHOOK_SWEEP_SECRET` (if set, global sweeps may send header `X-List-Hub-Sweep` instead of putting the service-role JWT in Vault). Do not hardcode them. If Kroger env is missing, aisle fields come back null and `kroger_aisles.credentials_configured` is false.

3b. **Webhook retry cron (one-time, after `20261211120000` is applied).** The migration creates `list_hub.webhook_sweep_kick()` and, when `pg_cron` and `pg_net` exist, schedules `lh-webhook-retry-sweep` every minute. The kick is a no-op until you store the public deliver URL and a bearer that the function accepts (the exact `SUPABASE_SERVICE_ROLE_KEY` string, compared in constant time — not an unverified JWT that merely claims `role: service_role`). Prefer that key in Vault. Optional: set `LISTHUB_WEBHOOK_SWEEP_SECRET` and send header `X-List-Hub-Sweep` (also compared in constant time):

   ```sql
   select vault.create_secret(
     'https://<project-ref>.supabase.co/functions/v1/lh-agent-api/webhooks/deliver',
     'lh_webhook_sweep_url');
   select vault.create_secret('<SERVICE_ROLE_JWT>', 'lh_webhook_sweep_key');
   ```

   Enable **pg_cron** and **pg_net** in the Supabase dashboard (Database → Extensions) if `CREATE EXTENSION` was skipped. Confirm with `select * from cron.job where jobname = 'lh-webhook-retry-sweep';` and `select list_hub.webhook_sweep_kick();` (should not return `skipped: not_configured`). Do not use a Vercel cron for this. Until Vault/GUC is set, Start/Resume and `GET /find-requests` still retry due jobs **in that group**.

4. Set Vercel `SUPABASE_URL` and `SUPABASE_ANON_KEY`, then deploy the app.

## Base URL

Production (project `mysuljzsvmnkqpwzdyqs`):

```
https://mysuljzsvmnkqpwzdyqs.supabase.co/functions/v1/lh-agent-api
```

The function builds this from `SUPABASE_URL`, or from `LISTHUB_API_BASE` if that env is set. House portal `LISTHUB_API_BASE` should match this URL.

OpenAPI 3.1 (no token required): `GET {base}/openapi.json`

## Auth

```
Authorization: Bearer lh_...
```

Unknown, missing, or revoked tokens return `401` with `{ "error": "unauthorized", "message": "..." }`. A read-only token that tries to add, remove, or change status returns `403` (`forbidden`). A list-scoped token that points at some other list's item returns `404` (it does not leak that the item exists). Adding to another list with a list-scoped token returns `403`. List-scoped `GET /members` and `GET /invites` return `403`. `GET /history`, `/repurchase`, `/prefs`, `/trips`, and `/recents` return only that list's data. Light rate limit: 60 requests per minute per IP and per token (`429` with a `Retry-After` header in seconds). CORS is open so agent platforms can call the API from a browser. List-scoped tokens get `403` on store and trip deletes (and other group-wide writes). A list-scoped write token can see trips it created, even with no items from its list.

`GET /me` tells you the token's `capability` (`read` or `write`) and `scope` (`group` or `list`). Start there. `scope: household` is a deprecated alias of `group`.

JSON errors are `{ "error": "<code>", "message": "..." }`.

| HTTP | `error` |
| --- | --- |
| 400 | `bad_name`, `bad_quantity`, `bad_note`, `bad_store`, `unknown_store`, `bad_status`, `bad_format`, `bad_location`, `bad_kind`, `protected_list` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `needs_confirm` (store or custom list delete preview; send `?confirm=true` or `{confirm:true}` after the user agrees) |
| 429 | `rate_limited` (body includes `limit` and `retry_after`; header `Retry-After`) |
| 500 | `failed`, `lookup_failed` |

`unknown_store` also includes `stores` (the known names).

## Endpoints

### `GET /`

Needs a token. Returns `{ name, docs, tips, examples, first_run_brief, endpoints }`. `docs` is `{base}/openapi.json`. `tips` is how to be a helpful List Hub agent (first connect, read before write, store trip lists, restocks). `examples` are short things a person can say. `first_run_brief` is what to tell the user on first connect.

### `GET /me`

No query string. Returns the token (id, label, capability, scope, list_id, group_id, and deprecated `household_id`), the group (and deprecated `household`) name, `kroger_aisles` (`enabled`, `location_id`, `credentials_configured`), the lists this token can see, the group stores, and `first_run_brief`. `household_id` / `household` are still returned for compatibility and will be removed in OpenAPI 2.0; new clients must use `group_id` / `group`. First action of a conversation. Tell the user `first_run_brief` and wait until they pick. Then use this to know whether the token is read-only or locked to one list, and whether aisle info is set up.

### `GET /stores`

Group stores: `id`, `name`, `slug`, `kind`. Needed to pick a store for `/store-list`.

### `GET /lists`

Lists this token can see (`id`, `name`, `slug`, `kind`, `area_id`, `visibility`). Group-wide tokens only include `visibility=group` (shared household lists). Private and specific-people lists are omitted. A list-scoped token returns that one list even if it is private. Use these ids as `list_id` on `POST /items` and as `list_ids` on `POST /trips`.

### `GET /store-list?store=Publix&format=json|markdown`

Open grocery List items for a trip to that store. `store` is a group store name, slug, or id (for example Publix, Walmart, Kroger).

Includes items whose preferred store is that store, plus items with no preferred store. Items preferred for a different store are left out. Wishlist is left out.

Order:

1. If someone saved a walk order for that store (Menu, Store aisle order), use that (manual override).
2. Else if List Hub learned an order from trip check-off timestamps, use that.
3. Otherwise use the app's default aisle order (Produce first, Frozen near the end, then Household sections).

JSON also includes `order_source`: `manual`, `learned`, `group`, or `default`.

Does not scrape or log into any store site. Unknown store: `400 unknown_store` with `stores` (known names).

JSON: `store`, `store_id`, `order` (`group` or `default`; `household` is a deprecated alias of `group`), `count`, `groups` (aisle + items), `items`.

### `GET /list?format=json|markdown|csv&status=open&list_id=`

Grocery items from every grocery list this token can see (the app still shows each list separately). Default `status=open` (`items.status = 'needed'`). `status=checked` is checked or bought. `status=all` is every status. Optional `list_id` limits to one grocery list this token can see (`404` if it cannot). A list-scoped token is already limited to that list. Each JSON item includes `list_id` and `list_name`. Default format is `json`. Markdown is grouped by preferred store, then section, then subsection.

Each JSON item: `id`, `name`, `quantity`, `note`, `section`, `subsection`, `preferred_store` (or `null`), `agent_state`, `status` (`needed`, `checked`, `bought`, `have`), `list_id`, `list_name`, `list_kind`, and optional `aisle` (see store aisles below). Documented names are `quantity` / `note` / `section`; `qty` / `notes` / `category` are accepted as input aliases. Markdown uses ASCII hyphens, not em or en dashes. With `status=all`, checked items render as `- [x]`.

### `GET /items?format=json|markdown|csv&status=open&list_id=&kind=`

Combined All view: items from every list this token can see, regardless of kind (`needs`, `wish`, `other`). Default `status=open`. `format` is `json` (default), `markdown`, or `csv`. Optional `list_id` limits to one visible list of any kind (`404` if this token cannot see it). Optional `kind` filters by list kind (`needs`, `wish`, `other`; `grocery` is accepted as `needs`). A list-scoped token only returns items from that token's list. Each JSON item includes `list_id`, `list_name`, and `list_kind`. Markdown is grouped by list, then preferred store, then section. CSV adds `list_id`, `list_name`, `list_kind` columns.

`GET /list` and `GET /wishlist` are unchanged: grocery-only and wish-only. Prefer `GET /items` when the user asks for everything, like the app All chip.

JSON list responses also include `kroger_aisles` (`enabled`, `location_id`, `credentials_configured`). `format` must be `json`, `markdown`/`md`, or `csv` (`400 bad_format` otherwise).

### `GET /wishlist?format=json|markdown|csv&status=open&list_id=`

Same shape for wish-kind lists (Wishlist, Gifts, and any other wish list). Optional `list_id` limits to one. Without it, items from every wish list this token can see are returned.

### `POST /items`

```json
{ "name": "beef jerky", "quantity": "2", "store": "Publix", "note": "original flavor" }
```

Adds one row, `status` `needed`. If `list_id` is omitted, a list-scoped token uses its list; otherwise the item goes on the oldest needs list in that group (`created_at` ascending). With `list_id`, the item can go on any list this token can see, including extra wish lists such as Gifts.

| Field | Required | Limit | Notes |
| --- | --- | --- | --- |
| `name` | yes | 200 chars | whitespace collapsed |
| `quantity` | no | 60 chars | free text (`"2"`, `"2 dozen"`), stored in `items.qty` |
| `store` | no | 80 chars | name, slug, or id of a group store. Unknown store returns `400 unknown_store` with `stores` (the known names) |
| `note` | no | 240 chars | stored in `items.notes` |
| `list_id` | no | uuid | list to add to. Defaults to the oldest needs list (`created_at` ascending), or this token's list when the token is list-scoped. |

The row is stamped with `added_by_token_id` and `created_by` = the token's label. Response:

```json
{ "ok": true, "added_by": "House", "item": { "id": "...", "name": "beef jerky", "quantity": "2", "note": "original flavor", "preferred_store": "Publix", "list_id": "...", "list_name": "List", "status": "needed", "aisle": null } }
```

### `POST /items/{id}/remove`

Hard-deletes that row (List or Wishlist), the same write as the app remove button. No purchase is recorded. The delete runs through `lh_agent_remove_item`, so the `items_log_removal` trigger writes a row to `list_hub.item_removals` with the token id and label.

```json
{ "ok": true, "id": "...", "name": "beef jerky", "removed": "deleted", "removed_by": "House" }
```

### `POST /items/{id}/status`

```json
{ "status": "in_cart" | "bought" | "unavailable", "store": "Publix", "note": "optional" }
```

| Agent status | What List Hub does |
| --- | --- |
| `in_cart` | Sets `agent_state = in_cart`. Item stays **needed** (still on the open list). |
| `unavailable` | Sets `agent_state = unavailable`. Item stays **needed**. |
| `bought` | Sets `status = checked` (same as tapping the check). The purchase trigger records a checkoff. |

Every status call sets `items.agent_by_token_id` to the calling token. For `bought`, the purchase row's `created_by` is changed from `system` to the token's label, and the purchase records the trip's store if the item was checked on a trip, else the item's preferred store. Checking an item does **not** clear `agent_state`. `store` may be a store name, slug, or id; when it matches, `preferred_store_id` is updated. Unknown store is `400 unknown_store` with `stores` (the known names), same as `POST /items` and `GET /store-list`. The response includes `by` (the token label) and `item` with the same field names as `GET /list` (`quantity`, `note`, `section`). Legacy `qty` / `notes` / `category` are request aliases only and are not returned on this item.

### `GET /items/{id}` / `PATCH /items/{id}` / `POST /items/{id}/check`

Write tokens may patch `name`, `quantity`, `note`, `store`, `list_id`, `discreet`, `section`, `subsection`, `barcode`, `target_price`, `preferred_source`, `product_links` (`qty` / `notes` / `category` aliases). `list_id` moves the item to another list in this group (same write as the app **Move to** chips). Both the item and the target list must belong to the token's group. A list-scoped token that sends another list's `list_id` gets `403`. Unknown or other-group target lists are `404`. The field discreet is still accepted and stored so existing agents do not break. The app no longer has a discreet toggle or badge (keep a separate list instead). `POST /items/{id}/check` toggles needed vs checked (same as the app check button). Checking records a purchase and stamps the token label. It does not clear `agent_state`. Deleting a list item that is on a trip keeps the trip row's name and sets `item_removed` (it is not turned into a one-off).

### `POST /items/batch` / `POST /items/clear-done`

Batch add is `{ "items": [ { "name": "flour" } ], "list_id": "..." }` (max 40). It stops on the first error; if a batch fails partway, `GET` the list again before retrying or telling the user what was added. Clear-done marks checked/have items `bought` (same as the app Clear button on Recents). Not a delete. Optional `list_id`. Never use it to empty an open list of needed items.

### `POST /lists` / `PATCH|DELETE /lists/{id}` / `GET|POST /areas` / `POST /stores` / `PATCH|DELETE /stores/{id}` / `GET|PUT|DELETE /stores/{id}/aisles`

Group-wide write tokens only (list-scoped tokens get `403`). Limits: 30 lists, 20 areas, 40 stores, 40 aisle names. Creating a list or store credits the token label on the response. A duplicate store name (case-insensitive) is refused: `POST /stores` returns **200** with the existing store and `existing: true`. `{id}` on store and aisle paths may be the store id, name, or slug.

`PATCH /lists/{id}` `{ "name": "Gifts" }` renames the list. The **slug is not changed** (same as the app rename). Optional `status` is `open` or `archived` (Menu archive/restore). Optional `area_id`. Read-only and list-scoped tokens get `403`. Cross-group list ids are `404`.

`DELETE /lists/{id}` without `confirm=true` (query) or `{ "confirm": true }` (body) returns **409** `needs_confirm` plus a preview of the list and its item count. After the user agrees, send `?confirm=true`. That permanently deletes the **custom** list and its items (cascade, same as the app Delete list button). Trip rows keep their name and are marked `item_removed`. List-scoped tokens for that list are removed with the list. The built-in List (`slug` `list` or `needs`) and Wishlist (`slug` `wish`) return **400** `protected_list` even without confirm; rename or archive those instead. Cross-group ids are `404`.

`PATCH /stores/{id}` `{ "name": "Publix Midtown" }` renames the store and **recomputes its slug** from the new name. If that slug is already taken in the group, the previous slug is kept. A duplicate **name** (case-insensitive) returns **400** `duplicate_store`. Denormalized `store_name` on trips, purchases, recents, and items is updated.

`DELETE /stores/{id}` without `confirm=true` (query) or `{ "confirm": true }` (body) returns **409** `needs_confirm` plus a preview of items, prefs, purchases, trips, recents, and aisle order. After the user agrees, send `?confirm=true`. Purchases are **never deleted**: `store_id` is nulled and `store_name` is kept. Trips, recents, item preferred/checked store, and prefs are nulled. Aisle order for this store is removed with the store.

Aisle order is the walk order `GET /store-list` uses. `GET /stores/{id}/aisles` returns `aisles` plus `source` (`manual`, `learned`, or `default`). A PUT with a non-empty list is a manual override. `PUT` with an empty `aisles` list does **not** set `manual` true; PUT and GET `source` agree. `DELETE /stores/{id}/aisles` resets to learned or default.

### `GET /members` / `GET|POST /invites` / `POST /invites/{id}/cancel|resend`

Members: `display_name`, `role`, `created_at` (no email). Create invite returns the plaintext `lhi_` token **once**. List invites never returns tokens. Group-wide write tokens only for create/cancel/resend. List-scoped tokens get `403` on `GET /members` and `GET /invites`.

### `GET|POST /trips` / trip items / complete / cancel / `DELETE /trips/{id}`

Start with `{ "store": "Publix", "item_ids": [] }`. `created_by` is the token label. **`item_ids` may come from more than one list** (grocery plus a couple of Gifts items, for example). Optional `list_ids` pulls every needed item from those lists, in addition to `item_ids`. Existing callers that only send `item_ids` from one list are unchanged. Each trip item includes `list_id` and `list_name`. Checking a trip item off (`POST /trips/{id}/items/{tid}/check`) marks that item checked **on its own list**. Complete marks checked trip items bought and stamps purchases. Cancel leaves list items alone. `GET /trips` hides cancelled trips unless `?include=cancelled`. `POST /trips/{id}/items` accepts `{ "item_ids": [] }` (any lists this token can see) or `{ "name": "batteries" }` for a one-off snag item not on a list. List-scoped tokens see trips that include an item on that list, plus trips they created (even empty). `DELETE /trips/{id}` is group-wide write only (`403` for list-scoped tokens).

### `GET /recents`

Recently checked items (time, trip, store). Includes list check-offs, not only trips. `store_name` is filled whenever `store_id` is set. Survives Clear. List-scoped tokens are limited to that list. Group-wide tokens only return recents from lists this token can see (never private lists or another person's Personal lists).

### Finds, history, prefs, lookup, recipes, import

- `GET|POST /items/{id}/finds`, `POST /items/{id}/finds/{fid}/remove`
- `GET /find-requests` (due/open research jobs for this group). Poll this on a schedule if the token has no webhook. Listing a due job stamps `fetched_at`. Group-wide tokens only see jobs for lists this token can see (never private lists or another person's Personal lists).
- `GET|POST /items/{id}/find-request`, pause/resume/cancel. When the user asks to find the cheapest price or find options on an item: `GET /items` (or `GET /wishlist`) for the item `id`, then `POST /items/{id}/find-request` `{ "frequency": "once"|"daily"|"weekly", "max_price"?, "notes"? }` (cadence is `frequency`). Never invent a price. List Hub queues the job for the group's connected agent (webhook `find_request.created`, or poll `GET /find-requests`). If this agent can search the web, log listings with `POST /items/{id}/finds` and `POST /find-requests/{id}/complete`.
- `POST /find-requests/{id}/ack` (picked up), `POST /find-requests/{id}/complete` `{ "summary" }` (calls `lh_complete_find_run`: once becomes done; daily/weekly stay active with `next_run_at`)
- Optional webhook: `PUT /me/webhook` `{ "url": "https://..." }` (write tokens; list-locked tokens only receive jobs for that list). Returns the HMAC secret **once**. `DELETE /me/webhook` clears it. Members set URLs in Menu, AI agents, the same as creating a token (not admin-only). On find-request created or resumed, List Hub POSTs `{ event, id, created_at, group_id, find_request }` (no secrets, no emails) with `X-List-Hub-Event`, `X-List-Hub-Timestamp`, and `X-List-Hub-Signature: sha256=<hex of HMAC-SHA256(secret, timestamp + "." + body)>`. `id` is the delivery row and is stable across retries. HTTPS, port 443; only public unicast addresses; DNS is pinned at delivery. Failed jobs stay queued (backoff 30s / 2m / 10m / 1h, max 5 attempts) and retry automatically: any group kick claims due jobs in that group; `POST /webhooks/deliver` `{ "sweep": true }` with the service role claims due jobs globally (pg_cron every minute once Vault is set). Delivery never blocks Start search. Agents that cannot receive webhooks (for example the consumer Claude app) should poll `GET /find-requests`.
- `GET /history?limit=50`, `GET /repurchase`, `GET /possible-duplicates?name=`, `POST /repurchase/signal`, `POST|DELETE /repurchase/{item}/snooze`, `POST|DELETE /repurchase/{item}/never`. History `limit` is up to 200; pass `before=` (`next_before` from the previous page) for the next page. Repurchase rows include `due`, `on_list`, `nudge`, `never_ask`, `stale`, and `aliases` (not `possible_duplicates`). A nudge needs at least 3 purchases (2 gaps). It stops when days since last buy is more than about 3× the interval or 45 days, whichever is larger. `GET /possible-duplicates?name=X` compares **one** name against the group's names (pg_trgm `similarity()` on precomputed normalized names plus a generic-token stoplist: `kids`, `paper`, `organic`, `whole`, ...). A strict superset with a distinguishing head noun or brand is not suggested (Kids Motrin vs Kids Tylenol, butter vs Peanut butter, Paper towels vs Toilet paper, Chicken vs Chicken feed). Hyphen and word-order twins are (`Pull ups` vs `Pull-ups`, `Greek yogurt nonfat plain` vs `Nonfat plain Greek yogurt`). Informational only; never auto-merge. Call it before suggesting a merge. Ask the user, then `POST /aliases { "from", "to" }`. Last bought and "usually lasts" use `purchased_at`, not insert time. List-scoped tokens only see names on that list. History is purchases whose `item_id` is on that list. Snooze and never-ask are **group-wide write** (same as aliases); a one-list token gets `403`.
- `GET /aliases`, `POST /aliases` `{ "from", "to" }` (write, group-wide; list-scoped tokens get `403` on POST/DELETE), `DELETE /aliases/{from}`. Aliases map one name key to a canonical name. Repurchase stats, last-bought, recents, and import matching follow them. List-scoped `GET /aliases` only returns aliases whose from or to name is on that list.
- `POST /purchases/import` `{ "rows": [{ "item", "store", "purchased_at", "qty?", "price?", "order_ref?", "item_id?" }], "dry_run?", "skip?" }` (max 200). Write, group-wide only (`403` for list-scoped tokens). `qty` may be a string with a unit (`1.90 lb`, `2 ct`) and is stored as `qty_num` plus `qty_unit`. When a row maps to an item, the purchase copies that item's `category` / `subsection`. `price` may be `0`. `order_ref` may be a store-plus-datetime string (max 200). A bare date `YYYY-MM-DD` is noon in `America/Chicago`. Auto-match is an exact normalized key or an alias only; otherwise pass `item_id`. Contains/fuzzy is not used to auto-match. Unmatched rows still write purchase history (no list item, no `item_prefs` row) and include `suggestions` (token overlap, same as main; never auto-match). **TODO:** better receipt matching (head-noun, brand/synonym, IDF) comes in a later PR. **Idempotency:** unique on `(group_id, order_ref, receipt_key)` where `receipt_key` is the normalized **receipt name** (not the matched `item_id`, not `purchased_at`), **only when `order_ref` is set**. Re-sending that same triple skips. Rows without `order_ref` are **not** idempotent; the response `warnings` array says so. Duplicate lines of the same receipt name in one order are summed before insert. Different receipt names that map to the same `item_id` in one order become **one purchase with summed qty/price only when qty units match**; if units differ they stay separate rows. Re-sending folded names also skips. `dry_run` reports the same `imported` / `merged` / `skipped` counts as a real run (and per-row `would_import` / `would_merge`) without writing. Per-row errors go in `rejected`; valid rows still write unless `dry_run`. `skip` is capped at 50. Does **not** create `item_prefs` or set `preferred_store_id`. Does **not** check items off the current list.
- `GET /prefs`, `PUT /prefs` `{ "name": "milk", "store": "Publix" }`
- `GET /lookup?code=` (8-14 digits; UPCitemdb then Open Food Facts; does not add the item)
- `POST /recipes/import` `{ "text" }` or `{ "url" }` returns ingredients; add them with `POST /items/batch`

This API does **not** mint or revoke agent tokens, create TV embed links, change passwords, delete a group, remove a member, leave a group, bulk-delete items, or delete the built-in List and Wishlist.

## Removal log

`list_hub.item_removals` gets one row per deleted item, from the app or the API:

`group_id` (and deprecated `household_id`), `item_id`, `item_name`, `item_qty`, `list_id`, `list_kind`, `list_name`, `item_status`, `removed_by_kind` (agent | member | service | unknown), `removed_by_token_id`, `removed_by_user_id`, `removed_by_label`, `removed_at`

No foreign keys, so the log outlives the item, list, and token. RLS: group members can SELECT their group's rows. Signed-in members can read recent removals with `lh_item_removals(p_limit)`.

## RPCs (signed-in group members)

| RPC | Returns |
| --- | --- |
| `lh_create_agent_token(name text, p_capability text default write, p_list_id uuid default null, p_group_id uuid default null)` | `{ id, name, label, token, capability, list_id, created_at, created_by }`. **Token only this once**. Pass `p_group_id` so a stale tab cannot mint a token for a different group. One-argument call still creates a group-wide write token. |
| `lh_list_agent_tokens()` | `[{ id, name, label, created_by, created_at, last_used_at, revoked_at, capability, list_id, list_name, webhook_url, webhook_configured, webhook_last_ok, webhook_last_attempt_at, webhook_last_status_code, webhook_last_error }]` (active only). Never returns the webhook secret. |
| `lh_set_agent_webhook(p_token_id uuid, p_url text)` | `{ ok, id, url, secret, warning }`. **Secret only this once**. https only; private addresses refused. |
| `lh_clear_agent_webhook(p_token_id uuid)` | `{ ok, id, cleared }` |
| `lh_claim_find_request(p_request_id uuid, p_token_id uuid default null)` | stamps `fetched_at` on a pending/active request |
| `lh_rename_agent_token(id uuid, label text)` | `{ ok, id, name, label }` (label 1 to 80 chars) |
| `lh_agent_token_labels()` | `{ "<token id>": "<label>" }` for every token in the group, revoked included (so old items keep their label) |
| `lh_revoke_agent_token(id uuid)` | `{ ok, id, revoked_at }` |
| `lh_item_removals(p_limit int default 50)` | recent removal log rows |
| `lh_set_kroger_location(p_location_id text, p_group_id uuid)` | owner-only. Stores the Kroger `locationId` on the group. Null clears it. |
| `lh_kroger_aisles(p_group_id uuid)` | `{ enabled, location_id, group_id }` |
| `lh_repurchase_nudge(p_name text, p_action text)` | snooze / never / unsnooze / resume |
| `lh_repurchase_muted()` | never-ask names for Menu undo |
| `lh_item_aliases()` | current name aliases |
| `lh_set_item_alias(p_from text, p_to text)` | treat `from` as `to` |
| `lh_delete_item_alias(p_from text)` | undo an alias |
| `lh_possible_duplicates(p_name text)` | `{ name, names }` merge hints for one name. Same as `GET /possible-duplicates`. |

Service role only: `lh_agent_remove_item(p_item_id uuid, p_token_id uuid)` and every other `public.lh_agent_*` function except `lh_agent_token_labels` (the app calls that; it checks `current_member_row`).

Hosted Supabase default-grants `EXECUTE` on new functions to `anon` and `authenticated`. `REVOKE FROM PUBLIC` is not enough. Every `lh_agent_*` function revokes `PUBLIC`, `anon`, and `authenticated`, then grants `service_role` (and `authenticated` only for `lh_agent_token_labels`).

`EXECUTE` on `lh_create_agent_token` is revoked from `PUBLIC`. RLS on `list_hub.agent_tokens` is SELECT for group members only. Insert, rename, and revoke go through the SECURITY DEFINER RPCs.

Deprecated aliases (`lh_create_own_household`, `lh_my_households`, `lh_set_active_household`, `lh_admin_create_household`, JSON `household_id` / `household` / `households`) stay so the house portal and Shopping Buddy keep working.

## Who added it (labels)

- Member adds: the member's display name (Chris, Ellen).
- Token adds: a short **via** label, e.g. `via Grok Bot` (the token's current label, shortened).
- Service role with no token: `via AI` (or the stored `created_by`). Also the fallback when a token label cannot be loaded. Historical rows may still say Shopping Buddy.

## Token format and scope

Prefix `lh_`, then 32 random bytes encoded as base64url. Stored as `encode(digest(token, 'sha256'), 'hex')` via `list_hub.agent_token_hash`.

Each token has:

| Field | Default (existing tokens, including the house portal token) | Meaning |
| --- | --- | --- |
| `capability` | `write` | `read` = GET only. `write` = read plus add, remove, status, and Kroger location setup. |
| `list_id` | `null` | `null` = every list in the group. Set = only that list. |

Create from Menu, AI agents (name, read vs write, optional list), or `lh_create_agent_token(name, p_capability, p_list_id, p_group_id)`. The one-argument call `lh_create_agent_token(name)` still creates a group-wide write token.

Later MCP OAuth should mint rows in `list_hub.agent_tokens` with the same fields so Claude and ChatGPT keep calling this HTTP API.

## App: instructions for your AI

Menu > AI agents shows a copyable "Instructions for your AI" block (built by `agentInstructionsSnippet()` in `app.js`). It opens with how to be a great List Hub helper, then first-connect, rules, common asks, and a compact endpoint list. The base URL is written once; paths after that are relative. It uses the group name.

## For agent developers: store aisles

Kroger aisle info is opt-in per group. The group stores a Kroger `locationId` (a setting, not a cache of aisles). List Hub fetches aisle data at request time from Kroger's Products API (`filter.locationId`, `aisleLocations`) with client-credentials OAuth. Credentials come from env `KROGER_CLIENT_ID` and `KROGER_CLIENT_SECRET`. They are never hardcoded.

There is no long-lived aisle database. At most a short in-memory cache honors the Products response `Cache-Control` max-age (capped at 15 minutes). Do not compare Kroger prices with other retailers.

**Capability.** JSON list items may include:

```json
"aisle": {
  "description": "Aisle 12",
  "number": "12",
  "sequenceNumber": 40,
  "locationId": "01400943",
  "source": "kroger",
  "fetched_at": "2026-12-09T12:00:00.000Z"
}
```

When there is no mapping, `aisle` is `null`. Read-only keys can read it. Write keys (and group owners, via RPC) can set the location.

**Is it set up?** `GET /me` and `GET /kroger-aisles` return:

```json
"kroger_aisles": {
  "enabled": false,
  "location_id": null,
  "credentials_configured": false
}
```

`enabled` is true when the group has a `location_id`. `credentials_configured` is false when the env vars are missing; then `aisle` comes back null even if a location is stored.

**Setup flow.**

1. Call `GET /me`. If `kroger_aisles.enabled` is false, offer to set it up.
2. The person picks their Kroger store. Send `PUT /kroger-aisles` with `{ "location_id": "<Kroger locationId>" }` (write token). Owners can also call `lh_set_kroger_location`.
3. Later `GET /list?format=json` includes `aisle` on items Kroger can match.

**Suggested proactive prompt.** If `kroger_aisles.enabled` is false, ask: "Want me to set up Kroger aisle info so I can tell you what aisle things are on?"

## Invite-only signup

Self-serve "Start a group" is behind `list_hub.app_settings.self_serve_signup` (jsonb boolean, default `false`). `public.lh_self_serve_signup()` returns the flag (anon and authenticated). Admins can flip it with `public.lh_set_self_serve_signup(true)`.

With the flag off, a person who is not already a member of any group cannot call `lh_create_own_group`. They get in only through an invite link or invite email. Once in, they can create more groups (no owned/joined cap in this build). The self-serve code path stays so flipping the flag turns it back on.

The app hides **Start a group** unless the flag is on, and magic-link `shouldCreateUser` is true only for members, invitees, or (flag on plus signup intent).

**Auth dashboard:** leave **Allow new users to sign up** ON so an invited person can create an Auth user. Gating is `shouldCreateUser` plus `lh_create_own_group`. Turning Auth signup off would also block invitees.

## Group rename mapping

| Old | New |
| --- | --- |
| `list_hub.households` | `list_hub.groups` (compatibility view keeps the old name) |
| `list_hub.household_invites` | `list_hub.group_invites` |
| `household_id` columns | `group_id` (public views still expose `household_id`) |
| `lh_create_own_household` | `lh_create_own_group` |
| `lh_my_households` | `lh_my_groups` |
| `lh_set_active_household` | `lh_set_active_group` |
| `lh_admin_create_household` | `lh_admin_create_group` |

`user_state.active_household_id` is `active_group_id`. The grocery category **Household** is unchanged.
