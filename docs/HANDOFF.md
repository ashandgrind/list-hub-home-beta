# List Hub handoff

This repo is List Hub only: a phone-friendly group list app, an agent HTTP API (`lh_` tokens), and the `list_hub` Postgres schema. A group can be a household, roommates, or a shop crew.

PR #17 and PR #18 are merged. Production runs on the dedicated Supabase project `mysuljzsvmnkqpwzdyqs`. Agent API: `https://mysuljzsvmnkqpwzdyqs.supabase.co/functions/v1/lh-agent-api`. Do not reuse a shared project.

## Setup from zero

1. Create a new Supabase project (empty). Leave **Allow new users to sign up** ON so invitees can create Auth users. Invite-only is enforced in List Hub (`lh_create_own_group` plus magic-link `shouldCreateUser`), not by turning Auth signup off.
2. Link the CLI: `supabase link --project-ref <new-ref>`.
3. Apply schema: `supabase db push`. Active files:

   - `supabase/migrations/20261209120000_list_hub_schema.sql`
   - `supabase/migrations/20261209120100_list_hub_api.sql`
   - `supabase/migrations/20261209120200_list_hub_grants.sql`
   - `supabase/migrations/20261210120000_list_hub_agent_parity.sql`
   - `supabase/migrations/20261210130000_list_hub_recents_trips_aisles.sql`
   - `supabase/migrations/20261210140000_list_hub_agent_fixes.sql`
   - `supabase/migrations/20261210150000_list_hub_agent_safety.sql` (applied and live)
   - `supabase/migrations/20261211120000_list_hub_find_webhooks.sql` (applied and live)
   - `supabase/migrations/20261212120000_list_hub_list_visibility.sql` (applied and live; OpenAPI 1.13.0 per-list visibility)
   - `supabase/migrations/20261212130000_list_hub_personal_spaces.sql` (OpenAPI 1.14.0; Personal space per user + shared groups. Apply only when the owner says yes)

   These build the whole schema on an empty project (tables, RLS, `lh_*` RPCs and views, invite-only, groups, Personal spaces, Kroger location setting, optional agent webhooks, per-list visibility). Historical incrementals live in `supabase/migrations-archive/` and must not be applied to a new project. `20261212120000` is already applied on production. Apply `20261212130000` to production only when the owner says yes.
4. Deploy edge functions (JWT verification as in `supabase/config.toml`):

   ```bash
   supabase functions deploy lh-agent-api --no-verify-jwt
   supabase functions deploy lh-categorize
   supabase functions deploy lh-recipe-import
   supabase functions deploy lh-product-lookup
   ```

   `lh-agent-api` imports `supabase/functions/_shared/webhooks.js`. `supabase functions deploy` bundles `_shared/` with the function; keep that folder. Apply `20261212130000` and ship this `lh-agent-api` (OpenAPI 1.14.0) to production only when the owner says yes.

5. Point the front end at the new project (Vercel env, names only):

   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`

   Rebuild. There is no hardcoded project URL or anon key in the app. `scripts/build.mjs` writes `window.LH_CONFIG` from those env vars. Locally you can copy `config.example.js` to `config.js` instead.
6. Optional function env (never commit values):

   - Auto-injected: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
   - `LISTHUB_API_BASE` if the public agent URL should differ from `{SUPABASE_URL}/functions/v1/lh-agent-api`
   - `LISTHUB_ALLOWED_ORIGINS` comma-separated (categorize, recipe import, barcode lookup)
   - `KROGER_CLIENT_ID`, `KROGER_CLIENT_SECRET` for aisle lookup later
   - `XAI_API_KEY` for auto-categorize and recipe import
   - `LISTHUB_WEBHOOK_SWEEP_SECRET` (optional; global webhook sweep header `X-List-Hub-Sweep`)

7. **Webhook retry cron (one-time, after applying `20261211120000`).** The migration defines `list_hub.webhook_sweep_kick()` and schedules `pg_cron` job `lh-webhook-retry-sweep` (`* * * * *`) when `pg_cron` and `pg_net` are available. Until Vault (or GUC) is set, that function returns `{ skipped: "not_configured" }` and does not call out. Store:

   ```sql
   select vault.create_secret(
     'https://<project-ref>.supabase.co/functions/v1/lh-agent-api/webhooks/deliver',
     'lh_webhook_sweep_url');
   select vault.create_secret('<SERVICE_ROLE_JWT>', 'lh_webhook_sweep_key');
   ```

   Enable **pg_cron** and **pg_net** in Database → Extensions if the migration logged that they were missing. Confirm: `select * from cron.job where jobname = 'lh-webhook-retry-sweep';` and `select list_hub.webhook_sweep_kick();`. Do not use a Vercel cron. Group kicks (Start / Resume / `POST /webhooks/deliver`) still retry that group's due jobs without this step.

8. Auth Site URL and redirect URLs: the new app origin (and `/listhub/` if you serve under that path).
9. Move data with `scripts/move-list-hub.mjs` (below), then smoke-test sign-in, lists, embed, and one agent token.

## Data move

Script: [`scripts/move-list-hub.mjs`](../scripts/move-list-hub.mjs)

Uses Postgres URIs (`SOURCE_DATABASE_URL`, `DEST_DATABASE_URL`). Idempotent: `ON CONFLICT DO NOTHING`. Dry-run prints counts and writes nothing.

```bash
SOURCE_DATABASE_URL='postgres://...' node scripts/move-list-hub.mjs export --out ./move-data
DEST_DATABASE_URL='postgres://...'   node scripts/move-list-hub.mjs import --in ./move-data --dry-run
DEST_DATABASE_URL='postgres://...'   node scripts/move-list-hub.mjs import --in ./move-data
SOURCE_DATABASE_URL='postgres://...' DEST_DATABASE_URL='postgres://...' node scripts/move-list-hub.mjs verify
```

Exported:

- Auth users who belong to List Hub (member `user_id` or member email), plus `auth.identities` when that table exists. Password hashes (`encrypted_password`) are copied when the column exists, so people who already had a password can use it on the new project after they sign in again.
- `list_hub` base tables: groups, members, lists, items, stores, invites, agent tokens, embed tokens, finds, trips, admins, and the rest of the List Hub tables. After a data move, existing admin rows come over. On a brand new empty project with no import, insert your `auth.users.id` into `list_hub.admins` if you want the admin create-group UI.

Not moved (and impact):

- `auth.sessions` and refresh tokens. The new project has a different JWT secret, so old sessions would not work anyway. Everyone signs in again (password if they had one, or a new magic link).
- Storage objects, Vault secrets, function env, Auth dashboard settings, custom SMTP.
- Other products that may have shared the old database. This script only copies List Hub members and `list_hub` rows.
- Column intersection: if dest Auth has extra NOT NULL columns, import uses dest defaults. Hosted `instance_id` is usually the all-zero UUID. If import fails on Auth columns, compare `auth.users` between the two projects and add a mapping.

Preview and production Vercel builds fail until `SUPABASE_URL` and `SUPABASE_ANON_KEY` are set. That is intentional (no fallback to an old project).

Keep `move-data/` off git. Postgres URIs with the service role or `postgres` user are secrets.

## After cutover (by hand)

- **Vercel:** set `SUPABASE_URL` and `SUPABASE_ANON_KEY` to the new project. Production and preview. Redeploy.
- **House portal:** set `LISTHUB_API_BASE` to `{SUPABASE_URL}/functions/v1/lh-agent-api`. Existing `lh_` tokens move with `agent_tokens` (hashes, not plaintext). The house portal keeps the plaintext token it already has; no reissue if the hash row moved.
- **Shopping Buddy:** use the **new** project's service role key. The old shared-project service role must not be used against the new database. Update any bot env that called `lh_log_find` / `lh_finds` / `due_find_requests`.
- **DNS / Host:** Auth redirect URLs and `LISTHUB_ALLOWED_ORIGINS`.
- Do not add Kroger credentials until you want aisle lookup.

## Local tests

```bash
node tests/agent-local/test-config.mjs
node tests/agent-local/test-move.mjs
node tests/agent-local/test-kroger.mjs
node tests/agent-local/test-phase-one.mjs
node tests/agent-local/test-households.mjs
node tests/agent-local/test-agent-api.mjs
node tests/agent-local/test-agent-parity.mjs
node tests/agent-local/test-agent-ui-parity.mjs
node tests/agent-local/test-embed.mjs
node tests/agent-local/test-webhooks.mjs
LH_SKIP_STACK=1 node tests/agent-local/test-webhooks.mjs
node tests/agent-local/test-list-visibility.mjs
node tests/agent-local/test-personal-spaces.mjs
```
