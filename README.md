# List Hub

Phone-friendly group lists for **Chris & Ellen**, with Shopping Buddy as the shopping assistant. A group can be a household, roommates, or a shop crew.

Live: **https://hq.cruxibl.com/listhub/** (primary; auto-deploys from `main`)

Legacy: https://list-hub-live.vercel.app and https://pollock-lists.vercel.app (Vercel project `pollock-lists`, not updated from this repo)

This repo is the source for the live two-list app (List + Wishlist, trip planning, magic-link auth, voice add, barcode scan). Schema: Supabase project `dphkvcdohqsvefbdhsfx`, `list_hub` (public `lh_*` views).

## Features

- Email magic link + password fallback (group members and invited emails only)
- **Groups and invites**: each group has its own lists, stores and trips. Signup is invite-only by default (self-serve is a flag, off). Any member can invite from Menu (7-day, one-use links). You can belong to several groups and switch in Menu. Lists can be grouped by area of life (Home, Work, a two-person list).
- **List** (everyday / groceries) and **Wishlist**
- Auto-categories in two levels (section → aisle), local rules + `lh-categorize`, store prefs
- List grouped by section with subsection headers (Produce first, Frozen near the end)
- Voice add and barcode scan (iPhone Safari / Chrome)
- Store trip planning
- Who added each item: Chris, Ellen, the label of the AI agent token that added it (editable in Menu > AI agents), or Shopping Buddy for the Shopping Buddy bot. Older rows omit this
- Wishlist detail sheet: notes, target price, store/source, links, **Finds** log
- **Find options** on Wishlist items (once / daily / weekly research jobs for Shopping Buddy)
- Shopping Buddy can poll due jobs and log Finds. See [docs/finds.md](docs/finds.md)
- **AI agents**: Menu > AI agents (named `lh_` tokens with editable labels). Any assistant can read the list, add items (with quantity, store, note), remove items (logged in `list_hub.item_removals`), mark cart progress, and optionally look up Kroger aisles. See [docs/AGENT_API.md](docs/AGENT_API.md)

## Groups and invites

- **Invite-only.** A new person gets in through an invite link or invite email. **Start a group** on the sign-in screen is hidden unless self-serve is turned on (`lh_set_self_serve_signup(true)`). People who already belong to a group can start another from Menu with no cap.
- **Several groups.** You can belong to more than one (join with an invite, or start another from Menu). Menu shows a switcher. The app shows one group at a time.
- **Areas of life.** Menu > Areas of life groups lists (Home, Work, Just us). The List and Wishlist tabs follow the area chips above the list when you have more than one area.
- **Create a group (admin).** Menu > *Create a group (admin)* (shown only to admins), or in the Supabase SQL editor:
  `select public.lh_admin_create_group('Group name', 'owner@example.com', 'Owner name');`
  The new group gets an empty List and Wishlist (no items, no stores) and a one-use owner invite link. Send that link to the owner. The old name `lh_admin_create_household` still works.
- **Invite someone.** Any member: open Menu, enter their email (or leave it blank for a one-use link), tap **Invite**, then Copy, Share or Email the link. Links expire after 7 days or one use. People who already belong to another group can still join this one.
- **Cancel / resend.** Pending invites are listed under the form. Resend makes a new link and cancels the old one.
- **Accept.** The invitee opens the link, signs in with the invited email (magic link or password), and lands in that group.

## TV and embed widget

A read-only, login-free view of the group's main List for wall TVs and dashboards:

`https://<host>/listhub/embed#token=<embed token>&refresh=60`

Optional: `theme=dark|light`, `columns=auto|1-4`, `store=<store name>`, `scroll=0`. Create or revoke embed links in Menu > TV and embed (any member), or with `lh_create_embed_token` / `lh_list_embed_tokens` / `lh_revoke_embed_token` in the SQL editor. Embed tokens (`lhe_...`) are read-only and separate from agent tokens. Details: [docs/EMBED.md](docs/EMBED.md).

## Sign in

1. Open the live URL
2. Enter `christian@cruxibl.com` or `emfischer412@gmail.com`
3. Use **Email link** (open it on the same phone) or the **Password** tab

## Schema / migration

New wishlist columns, `list_hub.finds`, RLS, and `list_hub.log_find` are in:

`supabase/migrations/20260925183000_list_hub_wishlist_finds.sql`

Find requests (once / daily / weekly), RLS, `list_hub.due_find_requests()`, and `list_hub.complete_find_run()` are in:

`supabase/migrations/20260925190000_list_hub_find_requests.sql`

Apply those files on project `dphkvcdohqsvefbdhsfx` **before** expecting Finds / Find options to persist. They only change `list_hub` plus the existing public `lh_*` wrappers (`lh_items`, `lh_finds`, `lh_find_requests`, `lh_due_find_requests`, `lh_complete_find_run`). They do **not** change Auth or the Site URL.

Two-level categories (section + aisle) are in:

`supabase/migrations/20260926030000_list_hub_two_level_categories.sql`

Apply that file on the same project when you want aisles persisted (and so `lh_bootstrap` returns `subsection` / `subcats`). Until it is applied, the new app still works: it keeps writing the old `category` values the live client understands, and infers aisles locally. The migration is additive: `cats` stays `{ name_key: category_string }`, so the currently deployed app keeps loading after the SQL is applied.

Also deploy `supabase/functions/lh-categorize/index.ts` after (or with) the migration so xAI returns section + subsection. The app keeps a local keyword fallback either way.

AI agent tokens (`list_hub.agent_tokens`) and `lh-agent-api` are in:

`supabase/migrations/20260928120000_list_hub_agent_tokens.sql`

Apply that file, then deploy `supabase/functions/lh-agent-api` with **verify_jwt OFF** (auth is `Authorization: Bearer lh_…`). See [docs/AGENT_API.md](docs/AGENT_API.md). No extra secrets. The live app keeps working if the SQL is applied first.

Embed tokens (`list_hub.embed_tokens`) and the `lh_embed_list` RPC are in:

`supabase/migrations/20261025120000_list_hub_embed_tokens.sql`

Apply that file before using the embed. No edge function to deploy. Until it is applied, the embed page shows "This list link isn't working" and Menu > TV and embed says to apply the migration first.

Phase one (groups, invite-only signup, list areas, store-list, scoped agent tokens, Kroger aisle setting) is in:

`supabase/migrations/20261209060000_list_hub_phase_one.sql`

Apply that file on the same project **before** deploying the matching app and `lh-agent-api`. Do not apply it from this draft PR; review first. There is no degrade path: migrate first, then deploy. Existing group rows (formerly households), the house portal token, and Shopping Buddy keep working via compatibility views and deprecated aliases. It does not change Auth or non-List-Hub tables. After it is applied, deploy `lh-agent-api` (JWT verification still OFF). OpenAPI version becomes `1.3.0`. Future plan limits (not enforced): see [docs/PRODUCT_DECISIONS.md](docs/PRODUCT_DECISIONS.md).

## Deploy

**Merge to `main` = deploy.** Vercel project `list-hub-home-beta` (team ashandgrind1) is git-linked to this repo and builds every push to `main` to production (`https://list-hub-home-beta.vercel.app`).

`https://hq.cruxibl.com/listhub/` is served by the HQ Cloudflare tunnel (`hq`, config on the HQ desktop at `C:\Users\chris\.cloudflared\config.yml`): requests whose path starts with `/listhub` go straight to `list-hub-home-beta.vercel.app`; everything else on hq.cruxibl.com stays on Mission Control.

Cache safety: `scripts/build.mjs` (no dependencies) copies `categories.js` / `app.js` / `styles.css` into `dist/assets/` with content-hashed names and rewrites `index.html` to point at them. `vercel.json` serves HTML with `Cache-Control: no-cache` and hashed assets as immutable, so a new release reaches phones on the next load. Keep asset references in `index.html` relative (no leading `/`) so the app works both at `/` and under `/listhub/`. Auth redirects use `lhAuthRedirect()` (current origin + directory).

`index.html` is the source of truth for DOM ids the app binds on init (`barcode-btn`, `scan-modal`, `scan-close`, `scan-file-btn`, `scan-video`, `scan-hint`, `toast`, `voice-confirm`, plus auth/list nodes). If a stale cached shell has Magic/Password auth but is missing one of those ids, `app.js` fetches this release's `index.html` and replaces the document instead of crashing on `null.onclick`.

`<meta name="list-hub-commit">` in the served HTML shows which commit is live.

GitHub Pages workflow still deploys `main` as a static site (secondary).

## Do not

- Email Ellen from agents
- Touch tattoo-shop tables or Auth / Site URL
- Spend money
