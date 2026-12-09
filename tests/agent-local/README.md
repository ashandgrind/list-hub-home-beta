# Local agent API harness

Runs the real `lh-agent-api` edge function and this repo's newer migrations against a
throwaway local Postgres. Never touches production.

Pieces:

- `supabase-stub.sql`: minimal Supabase roles and `auth.uid()` / `auth.jwt()` / `auth.role()`.
- `prod-schema-2026-10-16.sql`: schema-only snapshot of `list_hub` (tables, constraints, functions, public `lh_*` views, triggers, RLS) read from the live project on 2026-10-16. No data.
- Migrations in `supabase/migrations/` dated after 2026-10-16 are applied on top.
- `grants.sql`: approximate Supabase default grants.
- `stack.mjs`: creates the database, seeds a test household ("Test Home", id matching production household 1, Chris, Ellen, Publix, Costco, one token named `house`), starts PostgREST and the edge function under Deno, and fronts them with one proxy shaped like `https://<ref>.supabase.co` (`/rest/v1`, `/functions/v1`, a stub `/auth/v1/user`).

Needs `psql`, `postgrest` (v12+), `deno` (v2), and a local Postgres superuser
(`PGHOST`, `PGUSER`, `PGPASSWORD`; default `localhost` / `postgres` / `postgres`).

```bash
node tests/agent-local/test-agent-api.mjs     # API + migration checks
node tests/agent-local/verify-agent-ui.mjs    # app UI against the same stack (Playwright), writes screenshots
node tests/agent-local/test-households.mjs    # households + invites: admin create, invites, isolation, several households per person
node tests/agent-local/test-phase-one.mjs     # invite-only, groups, store-list, scoped tokens
node tests/agent-local/test-kroger.mjs        # Kroger aisle API against a mocked Products server
node tests/agent-local/verify-households-ui.mjs  # household 2 UI: sign-in copy, the 8 app write paths, Menu invites, accept landing (OUT=dir for screenshots)
node tests/agent-local/test-embed.mjs        # embed tokens: create, read, revoke, refused writes, agent token vs embed token, cross-household
node tests/agent-local/verify-embed-ui.mjs   # embed page: headers, 3 viewports, iframe through an XFO proxy, options, refresh, Menu flow (OUT=dir)
```

All exit 1 when any check fails.
