# List Hub

Phone-friendly group lists. A group can be a household, roommates, or a shop crew. Shopping Buddy is the shopping assistant. Any AI with an `lh_` access key can read and write lists through the agent API.

This repository is List Hub only.

## Setup from zero

Full steps, env var **names**, data move, and cutover: [docs/HANDOFF.md](docs/HANDOFF.md). Agent API: [docs/AGENT_API.md](docs/AGENT_API.md).

Short version:

1. Create a dedicated empty Supabase project.
2. `supabase db push` (migrations in `supabase/migrations/`).
3. Deploy `lh-agent-api` with JWT verification **off**, plus the other `lh-*` functions as in `supabase/config.toml`.
4. Set Vercel `SUPABASE_URL` and `SUPABASE_ANON_KEY`. Rebuild. Do not put those values in the repo.
5. Optional: move data with `scripts/move-list-hub.mjs` (dry-run first).

## Features

- Email magic link + password (group members and invited emails)
- **Invite-only** by default. Self-serve "Start a group" is a flag (`lh_set_self_serve_signup`). People who already belong can start another group from Menu with no cap.
- Several groups per person, switch in Menu. Lists grouped by area of life (Home, Work, and so on).
- **Every open list** in the active area: the original List and Wishlist plus any extras (Gifts, a Costco run, lists an agent created). Scroll the switcher or open ⋯ to jump, create, rename, or archive. Grocery-kind lists keep trips, running low, and aisles; wish-kind lists keep details and finds.
- Auto-categories (section then aisle), barcode scan, store trip planning
- Voice input uses the phone keyboard's dictation on the Add item box. There is no transcription backend.
- Wishlist Finds and Find options for Shopping Buddy. See [docs/finds.md](docs/finds.md)
- **AI agents:** Menu > AI agents (`lh_` tokens). Optional Kroger aisle lookup. See [docs/AGENT_API.md](docs/AGENT_API.md)
- **TV embed:** [docs/EMBED.md](docs/EMBED.md)

## Agent API

Production base (project `mysuljzsvmnkqpwzdyqs`):

```
https://mysuljzsvmnkqpwzdyqs.supabase.co/functions/v1/lh-agent-api
```

Auth: `Authorization: Bearer lh_...` (token from Menu > AI agents). JWT verification is off; the function checks the token itself.

Start with `GET /me`. Then:

| Call | Use |
| --- | --- |
| `GET /me` | Token scope, lists, stores, `first_run_brief` |
| `GET /list` | Grocery items (`status=open\|checked\|all`). JSON includes `status`, `list_id`, `list_name` |
| `GET /store-list?store=Publix` | Walk order for a store |
| `GET /trips` | Active trips (`?include=cancelled` to show cancelled) |
| `GET /recents` | Recent check-offs (list and trip) |
| `GET /repurchase` | Last bought / usually lasts (`purchased_at`). Nudge needs 3 purchases; stale cutoff is max(3× interval, 45 days) |
| `GET /possible-duplicates?name=` | Merge hints for one name. Ask, then `POST /aliases` |
| `POST /aliases` | Treat one name as another (`{ from, to }`). `GET` (list-scoped: names on that list) / `DELETE /aliases/{from}` (write is group-wide) |
| `POST /repurchase/{item}/snooze` | Hide a nudge for one interval (min 7 days). Group-wide write. `DELETE` undoes |
| `POST /repurchase/{item}/never` | Stop nudging that name. Group-wide write. `DELETE` undoes |
| `PATCH /stores/{id}` | Rename a store (slug follows the new name) |
| `DELETE /stores/{id}` | Preview unless `?confirm=true`. Purchases are kept |
| `DELETE /trips/{id}` | Delete a trip (group-wide write) |
| `GET /stores/{id}/aisles` | Walk order (`id`, name, or slug). `DELETE` resets to learned/default |
| `POST /purchases/import` | Backdated history without checking items off the list. Receipt qty (`1.90 lb`, `2 ct`), dry_run (same imported/merged counts), skip, match report. Same `(group, order_ref, receipt_key)` skips (`receipt_key` is the normalized receipt name, not `item_id` or `purchased_at`). No `order_ref`: not idempotent |

OpenAPI: `GET {base}/openapi.json` (version 1.9.0). Full list: [docs/AGENT_API.md](docs/AGENT_API.md).

## Config

One source: `window.LH_CONFIG` from `config.js`.

- Production: Vercel env `SUPABASE_URL` and `SUPABASE_ANON_KEY`. `scripts/build.mjs` writes the hashed config.
- Local: copy `config.example.js` to `config.js` (gitignored).

The anon key is the public publishable key, not the service role.

## Schema

Apply `supabase/migrations/` on an empty project. That set is complete (groups, invites, lists, items, RLS, `lh_*` wrappers, invite-only, Kroger location setting). Older incremental files are in `supabase/migrations-archive/` and are not for new installs.

## Deploy

Front end: Vercel (`node scripts/build.mjs`, output `dist/`). Merging to `main` deploys the app only if the Vercel project is git-linked.

Backend: `supabase db push` and `supabase functions deploy ...` on the dedicated project. Set Auth Site URL to the app origin.

`scripts/build.mjs` content-hashes JS/CSS. HTML is `no-cache`. Keep asset paths in HTML relative so the app works at `/` and under `/listhub/`. Auth redirects use `lhAuthRedirect()` (current origin + directory).
