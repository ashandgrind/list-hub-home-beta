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
- **List** (everyday / groceries) and **Wishlist**
- Auto-categories (section then aisle), barcode scan, store trip planning
- Voice input uses the phone keyboard's dictation on the Add item box. There is no transcription backend.
- Wishlist Finds and Find options for Shopping Buddy. See [docs/finds.md](docs/finds.md)
- **AI agents:** Menu > AI agents (`lh_` tokens). Optional Kroger aisle lookup. See [docs/AGENT_API.md](docs/AGENT_API.md)
- **TV embed:** [docs/EMBED.md](docs/EMBED.md)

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
