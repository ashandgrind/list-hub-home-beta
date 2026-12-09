# List Hub Agent API

Any AI assistant (Grok Bot, ChatGPT, Claude, a custom agent) can read a group's List and Wishlist, add grocery items, remove items, and mark progress while shopping.

A group can be a household, roommates, or a shop crew. The grocery category name "Household" is unchanged.

Tokens are created in the app: **Menu > AI agents**. The plaintext token is shown **once**. Only a SHA-256 hash is stored. Each token has a **label** (defaults to its name). Items the token adds show that label as who added them, and a group member can tap the label in Menu > AI agents to rename it. Renaming relabels items the token already added, because the app shows the token's current label.

Do not change Auth settings or the Site URL. Tables live in schema `list_hub`. OpenAPI version: `1.3.0`.

Phase one adds invite-only signup (self-serve is behind a flag, default off), several groups per person, list areas, a store walk-list endpoint, scoped tokens (read vs write, whole group vs one list), and optional Kroger aisle lookup. Existing `lh_` tokens stay group-wide write. JSON still includes deprecated `household_id` / `household` aliases. Later a remote MCP server with OAuth can mint the same token rows.

## Deploy (backend first, then the app)

Project: `dphkvcdohqsvefbdhsfx`. Merging to `main` deploys the front end only. Migrations and the edge function are manual.

1. Apply the migrations in order (SQL editor or `supabase db push`). Both are additive.

   - [`20260928120000_list_hub_agent_tokens.sql`](../supabase/migrations/20260928120000_list_hub_agent_tokens.sql) (already live): `list_hub.agent_tokens`, `items.agent_state` / `items.agent_note`, token RPCs.
   - [`20261016210000_list_hub_token_labels_removals.sql`](../supabase/migrations/20261016210000_list_hub_token_labels_removals.sql): `agent_tokens.label`, `items.added_by_token_id`, `items.agent_by_token_id`, `list_hub.item_removals` + `items_log_removal` trigger, updated `set_item_adder`, RPCs `lh_rename_agent_token`, `lh_agent_token_labels`, `lh_agent_remove_item`, `lh_item_removals`.
   - [`20261209060000_list_hub_phase_one.sql`](../supabase/migrations/20261209060000_list_hub_phase_one.sql): rename household to group, invite-only signup (`lh_self_serve_signup`, default off), list areas, store aisle order, token `capability` + `list_id`, Kroger location setting. Review before applying to the live project. **Apply this migration before deploying the matching app and `lh-agent-api`.** The app does not degrade if the migration is missing; it will error.

2. Deploy the edge function with **JWT verification OFF**. Auth is the `lh_` bearer token, checked with the service role.

   ```bash
   supabase functions deploy lh-agent-api \
     --project-ref dphkvcdohqsvefbdhsfx \
     --no-verify-jwt
   ```

   Source: [`supabase/functions/lh-agent-api/index.ts`](../supabase/functions/lh-agent-api/index.ts). Config: [`supabase/config.toml`](../supabase/config.toml) (`verify_jwt = false`).

3. **Secrets:** none to add from this PR. The function uses the auto-injected `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Optional later, not in this PR and not on the live project: `KROGER_CLIENT_ID` and `KROGER_CLIENT_SECRET` for aisle lookup. Do not hardcode them. If they are missing, aisle fields come back null and `kroger_aisles.credentials_configured` is false.

4. Merge the app (Vercel builds the front end).

Apply the phase-one migration before the matching app and `lh-agent-api`. Do not ship the app against a database that has not been migrated; there is no degrade path for the group rename or invite-only flag.

## Base URL

```
https://dphkvcdohqsvefbdhsfx.supabase.co/functions/v1/lh-agent-api
```

OpenAPI 3.1 (no token required): `GET {base}/openapi.json`

## Auth

```
Authorization: Bearer lh_...
```

Unknown, missing, or revoked tokens return `401` with `{ "error": "unauthorized", "message": "..." }`. A read-only token that tries to add, remove, or change status returns `403`. A list-scoped token that points at some other list's item returns `404` (it does not leak that the item exists). Light rate limit: 60 requests per minute per IP and per token (`429`). CORS is open so agent platforms can call the API from a browser.

`GET /me` tells you the token's `capability` (`read` or `write`) and `scope` (`group` or `list`). Start there. `scope: household` is a deprecated alias of `group`.

## Endpoints

### `GET /me`

No query string. Returns the token (id, label, capability, scope, list_id, group_id, and deprecated household_id), the group (and deprecated household) name, `kroger_aisles` (`enabled`, `location_id`, `credentials_configured`), the lists this token can see, and the group stores. Use this before `GET /list` so you know whether the token is read-only or locked to one list, and whether aisle info is set up.

### `GET /stores`

Group stores: `id`, `name`, `slug`, `kind`. Needed to pick a store for `/store-list`.

### `GET /lists`

Lists this token can see (`id`, `name`, `slug`, `kind`, `area_id`). A list-scoped token returns that one list.

### `GET /store-list?store=Publix&format=json|markdown`

Open grocery List items for a trip to that store. `store` is a group store name, slug, or id (for example Publix, Walmart, Kroger).

Includes items whose preferred store is that store, plus items with no preferred store. Items preferred for a different store are left out. Wishlist is left out.

Order:

1. If the group saved an aisle order for that store (Menu, Store aisle order), use that walk order.
2. Otherwise use the app's default aisle order (Produce first, Frozen near the end, then Household sections).

Does not scrape or log into any store site. Unknown store: `400 unknown_store` with `stores` (known names).

JSON: `store`, `store_id`, `order` (`group` or `default`; `household` is a deprecated alias of `group`), `count`, `groups` (aisle + items), `items`.

### `GET /list?format=json|markdown|csv&status=open`

Open grocery List items (`items.status = 'needed'`). Default format is `json`. Markdown is grouped by preferred store, then section, then subsection.

Each JSON item: `id`, `name`, `quantity`, `note`, `section`, `subsection`, `preferred_store` (or `null`), `agent_state`, and optional `aisle` (see store aisles below). Markdown uses ASCII hyphens, not em or en dashes.

JSON list responses also include `kroger_aisles` (`enabled`, `location_id`, `credentials_configured`).

### `GET /wishlist?format=json|markdown|csv&status=open`

Same shape for Wishlist items.

### `POST /items`

```json
{ "name": "beef jerky", "quantity": "2", "store": "Publix", "note": "original flavor" }
```

Adds one row to the group grocery list (not the wishlist), `status` `needed`. If `list_id` is omitted, the item goes on the oldest needs list in that group (`created_at` ascending).

| Field | Required | Limit | Notes |
| --- | --- | --- | --- |
| `name` | yes | 200 chars | whitespace collapsed |
| `quantity` | no | 60 chars | free text (`"2"`, `"2 dozen"`), stored in `items.qty` |
| `store` | no | 80 chars | name, slug, or id of a group store. Unknown store returns `400 unknown_store` with `stores` (the known names) |
| `note` | no | 240 chars | stored in `items.notes` |
| `list_id` | no | uuid | list to add to. Defaults to the grocery List, or this token's list when the token is list-scoped. |

The row is stamped with `added_by_token_id` and `created_by` = the token's label. Response:

```json
{ "ok": true, "added_by": "House", "item": { "id": "...", "name": "beef jerky", "quantity": "2", "note": "original flavor", "preferred_store": "Publix", "...": "..." } }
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

Every status call sets `items.agent_by_token_id` to the calling token. For `bought`, the purchase row's `created_by` is changed from `system` to the token's label. `store` may be a store name, slug, or id; when it matches, `preferred_store_id` is updated. The response includes `by` (the token label).

## Removal log

`list_hub.item_removals` gets one row per deleted item, from the app or the API:

`group_id` (and deprecated `household_id`), `item_id`, `item_name`, `item_qty`, `list_id`, `list_kind`, `list_name`, `item_status`, `removed_by_kind` (agent | member | service | unknown), `removed_by_token_id`, `removed_by_user_id`, `removed_by_label`, `removed_at`

No foreign keys, so the log outlives the item, list, and token. RLS: group members can SELECT their group's rows. Signed-in members can read recent removals with `lh_item_removals(p_limit)`.

## RPCs (signed-in group members)

| RPC | Returns |
| --- | --- |
| `lh_create_agent_token(name text, p_capability text default write, p_list_id uuid default null, p_group_id uuid default null)` | `{ id, name, label, token, capability, list_id, created_at, created_by }`. **Token only this once**. Pass `p_group_id` so a stale tab cannot mint a token for a different group. One-argument call still creates a group-wide write token. |
| `lh_list_agent_tokens()` | `[{ id, name, label, created_by, created_at, last_used_at, revoked_at, capability, list_id, list_name }]` (active only). `capability`, `list_id`, and `list_name` tell you whether the token is read-only and whether it is locked to one list. |
| `lh_rename_agent_token(id uuid, label text)` | `{ ok, id, name, label }` (label 1 to 80 chars) |
| `lh_agent_token_labels()` | `{ "<token id>": "<label>" }` for every token in the group, revoked included (so old items keep their label) |
| `lh_revoke_agent_token(id uuid)` | `{ ok, id, revoked_at }` |
| `lh_item_removals(p_limit int default 50)` | recent removal log rows |
| `lh_set_kroger_location(p_location_id text, p_group_id uuid)` | owner-only. Stores the Kroger `locationId` on the group. Null clears it. |
| `lh_kroger_aisles(p_group_id uuid)` | `{ enabled, location_id, group_id }` |

Service role only: `lh_agent_remove_item(p_item_id uuid, p_token_id uuid)`.

`EXECUTE` on `lh_create_agent_token` is revoked from `PUBLIC`. RLS on `list_hub.agent_tokens` is SELECT for group members only. Insert, rename, and revoke go through the SECURITY DEFINER RPCs.

Deprecated aliases (`lh_create_own_household`, `lh_my_households`, `lh_set_active_household`, `lh_admin_create_household`, JSON `household_id` / `household` / `households`) stay so the house portal and Shopping Buddy keep working.

## Who added it (labels)

- Member adds: the member's display name (Chris, Ellen).
- Token adds: the token's **current** label, title-cased (`house` shows as `House`).
- Shopping Buddy bot (service role, no token): `Shopping Buddy`. Also the fallback when a token label cannot be loaded.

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

Menu > AI agents shows a copyable "Instructions for your AI" block (built by `agentInstructionsSnippet()` in `app.js`). It is the same for every token and uses the group name.

## For agent developers: store aisles

Kroger aisle info is opt-in per group. The group stores a Kroger `locationId` (a setting, not a cache of aisles). List Hub fetches aisle data at request time from Kroger's Products API (`filter.locationId`, `aisleLocations`) with client-credentials OAuth. Credentials come from env `KROGER_CLIENT_ID` and `KROGER_CLIENT_SECRET`. They are never hardcoded and are not added to the live project by this PR.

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

**Auth dashboard (do not change live config from this PR):** leave **Allow new users to sign up** ON so an invited person can create an Auth user. Gating is `shouldCreateUser` plus `lh_create_own_group`. Turning Auth signup off would also block invitees.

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
