# List Hub Finds

A **Find** is a deal or listing someone logged against a list item (usually a Wishlist item). A connected AI agent can insert these with the Agent API (`POST /items/{id}/finds`) or the Supabase **service role**. Group members can also add and remove Finds from the app.

All tables live in schema `list_hub`. Schema for a new project: `supabase/migrations/` (see [HANDOFF.md](HANDOFF.md)).

## Apply the schema first

Finds, `list_hub.log_find`, find-options (`list_hub.find_requests`, `list_hub.due_find_requests()`, `list_hub.complete_find_run()`) are part of the complete List Hub schema.

## Table insert shape (`list_hub.finds`)

`group_id` (and deprecated `household_id`) and attribution columns are filled by a trigger. Send:

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `item_id` | uuid | yes | Wishlist/list item |
| `title` | text | yes | Short listing title |
| `price` | numeric(12,2) | no | USD; lowest price Find is the “best” |
| `source` | text | no | Seller/channel: `Amazon`, `eBay`, `FB Marketplace`, `Best Buy`, … |
| `url` | text | no | Listing URL |
| `condition` | text | no | `new` \| `used` \| `refurb` |
| `notes` | text | no | Optional |
| `found_at` | timestamptz | no | Defaults to `now()` |
| `found_by` | text | no | Agent token label, or `Assistant` when service role sends nothing |
| `found_by_kind` | text | no | Pass `assistant` for an AI agent |

Example (service role, SQL):

```sql
insert into list_hub.finds (item_id, title, price, source, url, condition, notes, found_by_kind)
values (
  '6f3b413e-9f37-420f-a682-7ae142ca2317',  -- NVIDIA DGX Spark
  'DGX Spark 128GB - Amazon reseller',
  3999.00,
  'Amazon',
  'https://www.amazon.com/...',
  'new',
  'Ships in 2 weeks',
  'assistant'
);
```

Example (service role, PostgREST / supabase-js). Prefer the RPC below. Direct insert via the public view also works:

```js
const { data, error } = await supabase
  .from('lh_finds')
  .insert({
    item_id: '6f3b413e-9f37-420f-a682-7ae142ca2317',
    title: 'DGX Spark 128GB - Amazon reseller',
    price: 3999,
    source: 'Amazon',
    url: 'https://www.amazon.com/...',
    condition: 'new',
    notes: 'Ships in 2 weeks',
    found_by_kind: 'assistant'
  })
  .select()
  .single();
```

Current Wishlist item ids (Pollock Home):

| Item | id |
| --- | --- |
| Traeger Woodbridge Elite | `fdb9d08f-8e83-41d5-82dd-c1c330c8e48c` |
| NVIDIA DGX Spark | `6f3b413e-9f37-420f-a682-7ae142ca2317` |
| New PC | `5faeb9d9-b409-44a6-a65b-fb6aa73e6321` |

Look up others with:

```sql
select i.id, i.name, l.kind
from list_hub.items i
join list_hub.lists l on l.id = i.list_id
where l.group_id = '<group-id>'
  and i.status = 'needed';
```

## RPC `list_hub.log_find`

```sql
select list_hub.log_find(
  p_item_id    := '6f3b413e-9f37-420f-a682-7ae142ca2317',
  p_title      := 'DGX Spark 128GB - Amazon reseller',
  p_price      := 3999.00,
  p_source     := 'Amazon',
  p_url        := 'https://www.amazon.com/...',
  p_condition  := 'new',          -- new | used | refurb
  p_notes      := 'Ships in 2 weeks',
  p_found_at   := now(),          -- optional
  p_found_by   := 'Grok Bot' -- optional; service role stores this, or Assistant if empty
);
```

Arguments:

| Arg | Type | Default |
| --- | --- | --- |
| `p_item_id` | uuid | required |
| `p_title` | text | required |
| `p_price` | numeric | null |
| `p_source` | text | null |
| `p_url` | text | null |
| `p_condition` | text | null |
| `p_notes` | text | null |
| `p_found_at` | timestamptz | `now()` |
| `p_found_by` | text | null |

- **service_role**: `found_by_kind = assistant`. `found_by` is the value you pass, or `Assistant` if empty. Agent API inserts use the token label.
- **Signed-in group member**: attributed as Chris / Ellen from `list_hub.members`.
- RLS: only members of that household can read/write their Finds. service_role bypasses RLS.

`list_hub` is not the default PostgREST schema. From supabase-js with the service role, call SQL (above) or insert into `lh_finds` in `public`.

## Wishlist fields an agent may also update

On `list_hub.items` (also exposed on `public.lh_items` after this migration):

| Column | Type | Meaning |
| --- | --- | --- |
| `notes` | text | Description |
| `target_price` | numeric(12,2) | Goal price |
| `preferred_store_id` | uuid | Household store |
| `preferred_source` | text | “eBay”, “FB Marketplace”, … |
| `product_links` | jsonb | `[{ "url": "https://…", "label": "Amazon" }, …]` or `["https://…"]` |

Items added by an agent should insert with the token id (`added_by_token_id`) so the app shows that token's current label. Service role with no token stores `created_by = 'Assistant'`. New member inserts are stamped from the signed-in user. Older rows stay `added_by_kind = unknown` and the UI omits “who added it”.

## Find options (`list_hub.find_requests`)

A **Find request** is a research job the group sets on a Wishlist item. Any connected AI agent (Grok Bot, Claude, ChatGPT, custom) polls for due jobs, or is woken by an optional webhook, logs Finds, then marks the run complete.

The app shows **Find options** on each Wishlist row (🔎) and on the item detail sheet. The sheet names the group's connected agent(s). If none are connected, it explains that a connected AI does the searching and points to Menu, AI agents. Members pick:

- Frequency: `once` (Once now) · `daily` · `weekly`
- Optional max price
- Condition preference: `new` · `used` · `any`
- Optional notes for the agent
- Optional assigned agent when more than one token is connected

Creating a request inserts a row (status `pending`, `next_run_at = now()`). One open request per item: a new insert cancels any previous `pending` / `active` / `paused` row for that item.

Status on the item is derived from real data, for example:

- `Waiting for Grok Bot to check`: queued, not fetched, no successful webhook
- `Sent to Grok Bot`: webhook delivery succeeded
- `Couldn’t reach Grok Bot (HTTP 500)`: webhook failed; the agent can still poll
- `Last checked 2h ago · Next check tomorrow`: after `complete_find_run` (the summary is the line under this, not inside it)

### Webhooks (optional)

Any group member can set an https webhook URL on an agent token in Menu, AI agents, the same as creating a token (`lh_create_agent_token` is not admin-only). Write tokens can `PUT /me/webhook` for themselves. List-locked tokens only receive jobs for items on that list. The plaintext HMAC secret is shown **once**. Secrets live in `list_hub.agent_webhooks` (no SELECT for members).

On `find_request.created` and `find_request.resumed`, a trigger **enqueues** a row in `list_hub.webhook_deliveries`. Delivery is **not** done inside the database: `lh-agent-api` POSTs the JSON (HMAC-SHA256, timestamp header, https port 443, deny-by-default public-unicast SSRF, DNS pin to the checked IP with SNI/Host as the hostname, no redirects). The first attempt is in-process on a kick. Failed jobs stay queued (`status = failed`, `next_attempt_at` 30s then 2m, 10m, 1h, max 5 attempts). Retries fire automatically:

- Any normal kick (Start / Resume, member or `lh_` `POST /webhooks/deliver`) claims **every due job in that group** (`next_attempt_at <= now()`), not only the `find_request_id` that triggered the kick.
- A global sweep (`POST /webhooks/deliver` with `{ "sweep": true }`, `Authorization` exactly the `SUPABASE_SERVICE_ROLE_KEY` value, or `X-List-Hub-Sweep` matching `LISTHUB_WEBHOOK_SWEEP_SECRET`) claims due jobs in every group. Hosted installs schedule that POST every minute via `pg_cron` + `pg_net` (`list_hub.webhook_sweep_kick()`), once Vault (or GUC) has the function URL and key. If those extensions are missing, the migration skips the cron; group kicks still retry that group's due jobs. Unverified JWTs that only claim `role: service_role` are rejected.

`payload.id` is the delivery row id and is stable across retries. The app kicks `/webhooks/deliver` with `keepalive` after Start / Resume so the member is not blocked on the agent's URL. If no webhook is set, nothing breaks; agents poll `GET /find-requests`.

### Table

`list_hub.find_requests` (also `list_hub.lh_find_requests` and public `lh_find_requests`).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid | default `gen_random_uuid()` |
| `household_id` | uuid | filled by trigger from the item’s list |
| `item_id` | uuid | Wishlist / list item |
| `requested_by` | text | Chris / Ellen / the agent label |
| `assigned_token_id` | uuid | optional agent to wake |
| `fetched_at` | timestamptz | when an agent listed or acked this job |
| `webhook_last_ok` | boolean | latest delivery for this request |
| `requested_by_user_id` | uuid | signed-in member when known |
| `frequency` | text | `once` \| `daily` \| `weekly` |
| `max_price` | numeric(12,2) | optional; `>= 0` |
| `condition_pref` | text | optional `new` \| `used` \| `any` |
| `notes` | text | optional instructions |
| `status` | text | `pending` \| `active` \| `paused` \| `done` \| `cancelled` |
| `last_run_at` | timestamptz | last completed run |
| `next_run_at` | timestamptz | when the next run is due |
| `last_summary` | text | last `complete_find_run` summary |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

RLS: household members (`list_hub.is_member`) can select / insert / update / delete their household’s rows. `service_role` has full table grants.

App writes go through **public `lh_find_requests`**. Pause = `status = paused`. Resume = `status = pending` and `next_run_at = now()`. Stop = `status = cancelled`.

### Agent poll loop

Due = `status = pending`, **or** `status = active` and `next_run_at <= now()`. Paused / done / cancelled are never due.

```text
1. rows ← GET /find-requests                    -- or list_hub.due_find_requests()
2. for each row:
     research using item_name, notes, max_price, condition_pref
     POST /items/{id}/finds for each listing
     POST /find-requests/{id}/complete { "summary": "..." }
```

`complete_find_run` sets `last_run_at = now()`, stores `last_summary`, then:

| Frequency | New status | `next_run_at` |
| --- | --- | --- |
| `once` | `done` | `null` |
| `daily` | `active` | now + 1 day |
| `weekly` | `active` | now + 7 days |

It raises `not_runnable` if the row is not `pending` or `active`.

### RPC `list_hub.due_find_requests()`

Returns due jobs joined with the item. Household members only see their household; **service_role** sees every due row.

| Column | Source |
| --- | --- |
| `id`, `household_id`, `item_id` | request |
| `item_name`, `item_notes`, `target_price`, `preferred_source`, `product_links` | `list_hub.items` |
| `frequency`, `max_price`, `condition_pref`, `notes`, `status`, `requested_by` | request |
| `last_run_at`, `next_run_at`, `created_at` | request |

SQL (service role):

```sql
select * from list_hub.due_find_requests();
```

PostgREST / supabase-js (public wrapper):

```js
const { data, error } = await supabase.rpc('lh_due_find_requests');
```

### RPC `list_hub.complete_find_run(request_id, summary)`

```sql
select list_hub.complete_find_run(
  p_request_id := '11111111-1111-4111-8111-111111111111',
  p_summary    := 'Logged 2 eBay listings under $350; nothing new on Amazon.'
);
```

| Arg | Type | Default |
| --- | --- | --- |
| `p_request_id` | uuid | required |
| `p_summary` | text | null |

Public wrapper:

```js
const { data, error } = await supabase.rpc('lh_complete_find_run', {
  p_request_id: requestId,
  p_summary: 'Logged 2 eBay listings under $350.'
});
```

`list_hub` is not the default PostgREST schema. Prefer the `lh_*` wrappers or SQL with the service role.
