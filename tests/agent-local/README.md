# Local agent API harness

Runs the real `lh-agent-api` edge function and this repo's from-scratch migrations against a
throwaway local Postgres. Never touches a hosted project.

Pieces:

- `supabase-stub.sql`: minimal roles and `auth.uid()` / `auth.jwt()` / `auth.role()`.
- `supabase/migrations/`: complete List Hub schema for an empty database.
- `grants.sql`: approximate default grants.
- `stack.mjs`: creates the database, seeds Test Home, starts PostgREST and the edge function under Deno, and fronts them with one proxy (`/rest/v1`, `/functions/v1`, a stub `/auth/v1/user`).

Needs `psql`, `postgrest` (v12+), `deno` (v2), and a local Postgres superuser
(`PGHOST`, `PGUSER`, `PGPASSWORD`; default `localhost` / `postgres` / `postgres`).

```bash
node scripts/test-find-status.mjs           # find-request status copy (no hardcoded bot name)
node scripts/test-space-area.mjs            # space-scoped area filter (Pollock Home vs Personal)
node tests/agent-local/test-config.mjs      # no hardcoded Supabase URL/key
node tests/agent-local/test-move.mjs        # export / dry-run / import / verify
node tests/agent-local/test-agent-api.mjs   # API checks
node tests/agent-local/test-webhooks.mjs    # find-request webhooks, SSRF, HMAC, https e2e
LH_SKIP_STACK=1 node tests/agent-local/test-webhooks.mjs  # unit + https e2e only (CI)
node tests/agent-local/test-agent-parity.mjs # household action parity
node tests/agent-local/test-agent-ui-parity.mjs # move items, list rename/delete, GET /items
node tests/agent-local/test-agent-fixes.mjs  # real-agent-test API fixes
node tests/agent-local/verify-recents-ui.mjs # Recents, Trip list, aisle drag screenshots
node scripts/verify-lists-ui.mjs            # list switcher, create/rename, multi-list trips
node scripts/verify-list-access-ui.mjs      # create/edit Who has access, lock on private lists
node scripts/verify-all-lists-ui.mjs        # All combined view, grouping, add/move, trips
node scripts/verify-all-mobile-layout-ui.mjs # All mode phone overflow, aligned columns, list-pill ellipsis
node scripts/verify-scroll-ui.mjs           # long-list clicks must not jump scroll to the top
node tests/agent-local/test-list-visibility.mjs # private/selected list RLS and agent tokens
node tests/agent-local/test-personal-spaces.mjs # Personal space vs shared group isolation
node scripts/verify-personal-spaces-ui.mjs      # Chris vs Ellen unified lists + create/move space picker
node scripts/verify-space-area-ui.mjs           # space chips keep lists when Home areas collide
node tests/agent-local/verify-find-ui.mjs    # Find options + webhook screenshots (phone 390 + desktop)
node tests/agent-local/test-households.mjs  # invites, isolation, several groups
node tests/agent-local/test-phase-one.mjs   # invite-only, groups, store-list, scoped tokens
node tests/agent-local/test-kroger.mjs      # Kroger aisle API against a mocked Products server
node tests/agent-local/test-embed.mjs       # embed tokens
node scripts/test-embed-params.mjs          # title=0, bg=transparent, text=light|dark, literal vercel headers
```

All exit 1 when any check fails.
