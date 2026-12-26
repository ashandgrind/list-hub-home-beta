-- Find-request webhooks and agent-neutral find jobs (OpenAPI 1.11.0).
-- One additive file. Do not apply to production until the owner says yes.
-- Do not edit earlier migrations.
--
-- Adds: optional https webhook per agent token (secret stored off member-readable
-- tables), delivery queue + status, find-request assignment/fetched fields,
-- member RPCs to set/clear a webhook, service_role delivery helpers, a guarded
-- pg_cron + pg_net retry sweep (no-op until vault/GUC URL+key exist), and
-- agent-neutral defaults (no hardcoded bot name on new rows).
--
-- Security: hosted Supabase default-grants EXECUTE on new functions to anon and
-- authenticated. REVOKE FROM PUBLIC alone is not enough. Webhook secret tables
-- and delivery RPCs are service_role only. Member wrappers use current_member_row.

-- ---------------------------------------------------------------------------
-- 1. Agent-neutral attribution for new assistant rows
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.set_item_adder()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_explicit text := lower(trim(coalesce(NEW.created_by, '')));
  v_member list_hub.members;
  v_token list_hub.agent_tokens;
BEGIN
  IF NEW.added_by_token_id IS NOT NULL THEN
    SELECT tok.* INTO v_token
      FROM list_hub.agent_tokens tok
      JOIN list_hub.lists l ON l.id = NEW.list_id AND l.group_id = tok.group_id
     WHERE tok.id = NEW.added_by_token_id;
    IF v_token.id IS NOT NULL AND list_hub.actor_is_service_role() THEN
      NEW.created_by := coalesce(nullif(trim(v_token.label), ''), v_token.name);
      NEW.added_by_kind := 'assistant';
      NEW.added_by_user_id := NULL;
      RETURN NEW;
    END IF;
    NEW.added_by_token_id := NULL;
  END IF;

  IF list_hub.actor_is_service_role()
     OR NEW.added_by_kind = 'assistant'
     OR v_explicit IN ('shopping buddy', 'shopping_buddy', 'assistant') THEN
    NEW.created_by := 'Assistant';
    NEW.added_by_kind := 'assistant';
    NEW.added_by_user_id := NULL;
    RETURN NEW;
  END IF;

  SELECT * INTO v_member FROM list_hub.current_member_for_item(NEW.list_id);
  IF v_member.email IS NOT NULL THEN
    NEW.created_by := v_member.display_name;
    NEW.added_by_kind := 'member';
    NEW.added_by_user_id := coalesce(v_member.user_id, auth.uid());
    RETURN NEW;
  END IF;

  NEW.created_by := coalesce(nullif(trim(coalesce(NEW.created_by, '')), ''), 'unknown');
  NEW.added_by_kind := 'unknown';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.set_find_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_member list_hub.members;
BEGIN
  SELECT l.group_id INTO v_hh
  FROM list_hub.items i
  JOIN list_hub.lists l ON l.id = i.list_id
  WHERE i.id = NEW.item_id;

  IF v_hh IS NULL THEN
    RAISE EXCEPTION 'item_not_found' USING ERRCODE = '23503';
  END IF;
  NEW.group_id := v_hh;

  IF list_hub.actor_is_service_role() OR NEW.found_by_kind = 'assistant' THEN
    NEW.found_by := coalesce(nullif(trim(coalesce(NEW.found_by, '')), ''), 'Assistant');
    NEW.found_by_kind := 'assistant';
    NEW.found_by_user_id := NULL;
    RETURN NEW;
  END IF;

  SELECT m.* INTO v_member
  FROM list_hub.members m
  WHERE m.group_id = NEW.group_id
    AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  LIMIT 1;

  IF v_member.email IS NOT NULL THEN
    NEW.found_by := v_member.display_name;
    NEW.found_by_kind := 'member';
    NEW.found_by_user_id := coalesce(v_member.user_id, auth.uid());
    RETURN NEW;
  END IF;

  NEW.found_by := coalesce(nullif(trim(coalesce(NEW.found_by, '')), ''), 'unknown');
  NEW.found_by_kind := 'unknown';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.set_find_request_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_member list_hub.members;
BEGIN
  SELECT l.group_id INTO v_hh
  FROM list_hub.items i
  JOIN list_hub.lists l ON l.id = i.list_id
  WHERE i.id = NEW.item_id;

  IF v_hh IS NULL THEN
    RAISE EXCEPTION 'item_not_found' USING ERRCODE = '23503';
  END IF;
  NEW.group_id := v_hh;
  NEW.updated_at := now();

  IF NEW.frequency IS NULL THEN
    NEW.frequency := 'once';
  END IF;
  IF NEW.status IS NULL THEN
    NEW.status := 'pending';
  END IF;
  IF NEW.next_run_at IS NULL AND NEW.status IN ('pending', 'active') THEN
    NEW.next_run_at := now();
  END IF;

  SELECT m.* INTO v_member
  FROM list_hub.members m
  WHERE m.group_id = NEW.group_id
    AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  LIMIT 1;

  IF v_member.email IS NOT NULL THEN
    NEW.requested_by := v_member.display_name;
    NEW.requested_by_user_id := coalesce(v_member.user_id, auth.uid());
  ELSIF list_hub.actor_is_service_role() THEN
    NEW.requested_by := coalesce(nullif(trim(NEW.requested_by), ''), 'Assistant');
  ELSE
    NEW.requested_by := coalesce(nullif(trim(NEW.requested_by), ''), 'unknown');
  END IF;

  IF NEW.assigned_token_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM list_hub.agent_tokens t
     WHERE t.id = NEW.assigned_token_id
       AND t.group_id = NEW.group_id
       AND t.revoked_at IS NULL
  ) THEN
    NEW.assigned_token_id := NULL;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.log_find(
  p_item_id uuid,
  p_title text,
  p_price numeric DEFAULT NULL,
  p_source text DEFAULT NULL,
  p_url text DEFAULT NULL,
  p_condition text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_found_at timestamp with time zone DEFAULT now(),
  p_found_by text DEFAULT NULL
)
RETURNS list_hub.finds
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.finds;
  v_hh uuid;
BEGIN
  IF p_item_id IS NULL OR char_length(trim(coalesce(p_title, ''))) < 1 THEN
    RAISE EXCEPTION 'title_and_item_required' USING ERRCODE = '23502';
  END IF;

  SELECT l.group_id INTO v_hh
  FROM list_hub.items i
  JOIN list_hub.lists l ON l.id = i.list_id
  WHERE i.id = p_item_id;

  IF v_hh IS NULL THEN
    RAISE EXCEPTION 'item_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT list_hub.actor_is_service_role()
     AND NOT list_hub.is_member(v_hh)
     AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;

  INSERT INTO list_hub.finds (
    item_id, title, price, source, url, condition, notes, found_at, found_by, found_by_kind
  ) VALUES (
    p_item_id,
    trim(p_title),
    p_price,
    nullif(trim(p_source), ''),
    nullif(trim(p_url), ''),
    nullif(trim(p_condition), ''),
    nullif(trim(p_notes), ''),
    coalesce(p_found_at, now()),
    CASE
      WHEN list_hub.actor_is_service_role() THEN coalesce(nullif(trim(p_found_by), ''), 'Assistant')
      ELSE p_found_by
    END,
    CASE WHEN list_hub.actor_is_service_role() THEN 'assistant' ELSE NULL END
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION list_hub.log_find(uuid, text, numeric, text, text, text, text, timestamptz, text) IS
  'Log a Find on an item. service_role defaults found_by to Assistant when empty. Members should call this while signed in.';

COMMENT ON TABLE list_hub.find_requests IS
  'Group research jobs for a connected AI agent. Poll with list_hub.due_find_requests() or GET /find-requests; finish a run with list_hub.complete_find_run(). Optional webhooks wake an agent on create/resume.';

COMMENT ON TABLE list_hub.finds IS
  'Logged deals/listings for a wishlist (or list) item. Agents use list_hub.log_find or POST /items/{id}/finds.';

-- ---------------------------------------------------------------------------
-- 2. Find-request assignment, fetch, and delivery status (member-readable)
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.find_requests
  ADD COLUMN IF NOT EXISTS assigned_token_id uuid,
  ADD COLUMN IF NOT EXISTS fetched_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS fetched_by_token_id uuid,
  ADD COLUMN IF NOT EXISTS webhook_last_attempt_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS webhook_last_status_code integer,
  ADD COLUMN IF NOT EXISTS webhook_last_ok boolean,
  ADD COLUMN IF NOT EXISTS webhook_last_error text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'find_requests_assigned_token_fkey'
  ) THEN
    ALTER TABLE list_hub.find_requests
      ADD CONSTRAINT find_requests_assigned_token_fkey
      FOREIGN KEY (assigned_token_id) REFERENCES list_hub.agent_tokens(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'find_requests_fetched_by_token_fkey'
  ) THEN
    ALTER TABLE list_hub.find_requests
      ADD CONSTRAINT find_requests_fetched_by_token_fkey
      FOREIGN KEY (fetched_by_token_id) REFERENCES list_hub.agent_tokens(id) ON DELETE SET NULL;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS find_requests_assigned_idx
  ON list_hub.find_requests (assigned_token_id)
  WHERE assigned_token_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Webhook secrets (NOT readable by members) + delivery queue
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.agent_webhooks (
  token_id uuid PRIMARY KEY REFERENCES list_hub.agent_tokens(id) ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES list_hub.groups(id) ON DELETE CASCADE,
  url text NOT NULL,
  secret text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_status_code integer,
  last_ok boolean,
  last_error text,
  CONSTRAINT agent_webhooks_url_https CHECK (url ~* '^https://'),
  CONSTRAINT agent_webhooks_url_len CHECK (char_length(url) BETWEEN 12 AND 500),
  CONSTRAINT agent_webhooks_secret_len CHECK (char_length(secret) BETWEEN 16 AND 200)
);

COMMENT ON TABLE list_hub.agent_webhooks IS
  'Optional https webhook per agent token. secret is shown once at set time and is never granted to members.';

CREATE INDEX IF NOT EXISTS agent_webhooks_group_idx ON list_hub.agent_webhooks (group_id);

ALTER TABLE list_hub.agent_webhooks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE list_hub.agent_webhooks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE list_hub.agent_webhooks TO postgres, service_role;

CREATE TABLE IF NOT EXISTS list_hub.webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES list_hub.groups(id) ON DELETE CASCADE,
  token_id uuid NOT NULL REFERENCES list_hub.agent_tokens(id) ON DELETE CASCADE,
  find_request_id uuid REFERENCES list_hub.find_requests(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued',
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_status_code integer,
  last_ok boolean,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webhook_deliveries_status_check CHECK (status = ANY (ARRAY['queued'::text, 'sending'::text, 'delivered'::text, 'failed'::text])),
  CONSTRAINT webhook_deliveries_event_check CHECK (char_length(event_type) BETWEEN 1 AND 80)
);

COMMENT ON TABLE list_hub.webhook_deliveries IS
  'Outbound webhook jobs. Enqueued on find_request.created / find_request.resumed. Processed asynchronously by lh-agent-api. id is stable across retries so receivers can dedupe on payload.id.';

CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
  ON list_hub.webhook_deliveries (status, next_attempt_at)
  WHERE status = ANY (ARRAY['queued'::text, 'failed'::text]);
CREATE INDEX IF NOT EXISTS webhook_deliveries_request_idx
  ON list_hub.webhook_deliveries (find_request_id, created_at DESC);

ALTER TABLE list_hub.webhook_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE list_hub.webhook_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE list_hub.webhook_deliveries TO postgres, service_role;

-- ---------------------------------------------------------------------------
-- 4. URL checks (hostname / IP-literal SSRF). Deny-by-default: only public
-- unicast IPv4/IPv6 literals pass. DNS rebinding is pinned at delivery.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.ipv4_octets_public(a int, b int, c int, d int)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
BEGIN
  IF a IS NULL OR b IS NULL OR c IS NULL OR d IS NULL THEN RETURN false; END IF;
  IF a NOT BETWEEN 0 AND 255 OR b NOT BETWEEN 0 AND 255 OR c NOT BETWEEN 0 AND 255 OR d NOT BETWEEN 0 AND 255 THEN
    RETURN false;
  END IF;
  IF a = 0 THEN RETURN false; END IF;
  IF a = 10 THEN RETURN false; END IF;
  IF a = 100 AND b BETWEEN 64 AND 127 THEN RETURN false; END IF;
  IF a = 127 THEN RETURN false; END IF;
  IF a = 169 AND b = 254 THEN RETURN false; END IF;
  IF a = 172 AND b BETWEEN 16 AND 31 THEN RETURN false; END IF;
  IF a = 192 AND b = 0 AND c = 0 THEN RETURN false; END IF;
  IF a = 192 AND b = 0 AND c = 2 THEN RETURN false; END IF;
  IF a = 192 AND b = 88 AND c = 99 THEN RETURN false; END IF;
  IF a = 192 AND b = 168 THEN RETURN false; END IF;
  IF a = 198 AND b BETWEEN 18 AND 19 THEN RETURN false; END IF;
  IF a = 198 AND b = 51 AND c = 100 THEN RETURN false; END IF;
  IF a = 203 AND b = 0 AND c = 113 THEN RETURN false; END IF;
  IF a >= 224 THEN RETURN false; END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.ipv4_text_public(p_ip text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  parts text[];
BEGIN
  IF p_ip IS NULL OR p_ip !~ '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' THEN RETURN false; END IF;
  parts := string_to_array(p_ip, '.');
  RETURN list_hub.ipv4_octets_public(parts[1]::int, parts[2]::int, parts[3]::int, parts[4]::int);
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.ipv6_hextets(p_host text)
RETURNS integer[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  h text := lower(trim(both '[]' from trim(coalesce(p_host, ''))));
  v4 text;
  v4parts text[];
  hi int; lo int;
  lefts text[]; rights text[];
  fill int;
  out int[] := ARRAY[]::int[];
  i int;
  tok text;
BEGIN
  IF h IS NULL OR h = '' THEN RETURN NULL; END IF;
  IF h ~ ':[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' THEN
    v4 := substring(h from ':([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$');
    v4parts := string_to_array(v4, '.');
    IF v4parts[1]::int > 255 OR v4parts[2]::int > 255 OR v4parts[3]::int > 255 OR v4parts[4]::int > 255 THEN
      RETURN NULL;
    END IF;
    hi := v4parts[1]::int * 256 + v4parts[2]::int;
    lo := v4parts[3]::int * 256 + v4parts[4]::int;
    h := regexp_replace(h, ':[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$', ':' || to_hex(hi) || ':' || to_hex(lo));
  END IF;
  IF h LIKE '%::%::%' THEN RETURN NULL; END IF;
  IF position('::' in h) > 0 THEN
    IF split_part(h, '::', 1) = '' THEN lefts := ARRAY[]::text[]; ELSE lefts := string_to_array(split_part(h, '::', 1), ':'); END IF;
    IF split_part(h, '::', 2) = '' THEN rights := ARRAY[]::text[]; ELSE rights := string_to_array(split_part(h, '::', 2), ':'); END IF;
    lefts := ARRAY(SELECT x FROM unnest(coalesce(lefts, ARRAY[]::text[])) AS x WHERE x <> '');
    rights := ARRAY(SELECT x FROM unnest(coalesce(rights, ARRAY[]::text[])) AS x WHERE x <> '');
    fill := 8 - coalesce(array_length(lefts, 1), 0) - coalesce(array_length(rights, 1), 0);
    IF fill < 0 THEN RETURN NULL; END IF;
    FOREACH tok IN ARRAY coalesce(lefts, ARRAY[]::text[]) LOOP
      out := out || (('x' || lpad(tok, 4, '0'))::bit(16)::int);
    END LOOP;
    FOR i IN 1..fill LOOP out := out || 0; END LOOP;
    FOREACH tok IN ARRAY coalesce(rights, ARRAY[]::text[]) LOOP
      out := out || (('x' || lpad(tok, 4, '0'))::bit(16)::int);
    END LOOP;
  ELSE
    lefts := string_to_array(h, ':');
    IF coalesce(array_length(lefts, 1), 0) <> 8 THEN RETURN NULL; END IF;
    FOREACH tok IN ARRAY lefts LOOP
      out := out || (('x' || lpad(tok, 4, '0'))::bit(16)::int);
    END LOOP;
  END IF;
  IF coalesce(array_length(out, 1), 0) <> 8 THEN RETURN NULL; END IF;
  RETURN out;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.ipv6_embedded_ipv4(h int[])
RETURNS int[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  last_hi int; last_lo int;
BEGIN
  IF h IS NULL OR array_length(h, 1) <> 8 THEN RETURN NULL; END IF;
  last_hi := h[7]; last_lo := h[8];
  IF h[1] = 0 AND h[2] = 0 AND h[3] = 0 AND h[4] = 0 AND h[5] = 0 AND h[6] = 65535 THEN
    RETURN ARRAY[last_hi / 256, last_hi % 256, last_lo / 256, last_lo % 256];
  END IF;
  IF h[1] = 0 AND h[2] = 0 AND h[3] = 0 AND h[4] = 0 AND h[5] = 0 AND h[6] = 0 THEN
    RETURN ARRAY[last_hi / 256, last_hi % 256, last_lo / 256, last_lo % 256];
  END IF;
  IF h[1] = 100 AND h[2] = 65435 AND h[3] = 0 AND h[4] = 0 AND h[5] = 0 AND h[6] = 0 THEN
    RETURN ARRAY[last_hi / 256, last_hi % 256, last_lo / 256, last_lo % 256];
  END IF;
  IF h[1] = 8194 THEN
    RETURN ARRAY[h[2] / 256, h[2] % 256, h[3] / 256, h[3] % 256];
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION list_hub.webhook_host_unsafe(p_host text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  h text := lower(trim(both from coalesce(p_host, '')));
  hex int[];
  emb int[];
  addr inet;
BEGIN
  IF h = '' THEN RETURN true; END IF;
  h := trim(both '[]' from h);
  IF h IN ('localhost', 'localhost.localdomain', 'metadata.google.internal', 'metadata', 'internal') THEN
    RETURN true;
  END IF;
  IF h ~ '^[0-9]+$' THEN RETURN true; END IF;
  IF h ~* '(^|\.)0x[0-9a-f]+(\.|$)' THEN RETURN true; END IF;
  IF h ~ '^[0-9]+(\.[0-9]+){1,2}$' THEN RETURN true; END IF;
  IF h ~ '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' AND h ~ '(^|\.)0[0-9]' THEN RETURN true; END IF;
  IF h LIKE '%.localhost' OR h LIKE '%.local' OR h LIKE '%.internal' OR h LIKE '%.lan'
     OR h LIKE '%.home' OR h LIKE '%.localdomain' THEN
    RETURN true;
  END IF;
  IF h ~ '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' THEN
    RETURN NOT list_hub.ipv4_text_public(h);
  END IF;
  IF position(':' in h) > 0 THEN
    BEGIN
      addr := h::inet;
      h := host(addr);
    EXCEPTION WHEN OTHERS THEN
      addr := NULL;
    END;
    hex := list_hub.ipv6_hextets(h);
    IF hex IS NULL THEN RETURN true; END IF;
    emb := list_hub.ipv6_embedded_ipv4(hex);
    IF emb IS NOT NULL THEN
      RETURN NOT list_hub.ipv4_octets_public(emb[1], emb[2], emb[3], emb[4]);
    END IF;
    IF (hex[1] & 65280) = 65280 THEN RETURN true; END IF;
    IF (hex[1] & 65472) = 65152 THEN RETURN true; END IF;
    IF (hex[1] & 65024) = 64512 THEN RETURN true; END IF;
    IF hex[1] = 8193 AND hex[2] = 3512 THEN RETURN true; END IF;
    IF hex[1] = 256 AND hex[2] = 0 AND hex[3] = 0 AND hex[4] = 0 THEN RETURN true; END IF;
    IF (hex[1] & 57344) <> 8192 THEN RETURN true; END IF;
    RETURN false;
  END IF;
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION list_hub.ipv4_octets_public(int, int, int, int) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION list_hub.ipv4_text_public(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION list_hub.ipv6_hextets(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION list_hub.ipv6_embedded_ipv4(int[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION list_hub.webhook_host_unsafe(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.ipv4_octets_public(int, int, int, int) TO postgres, service_role, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.ipv4_text_public(text) TO postgres, service_role, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.ipv6_hextets(text) TO postgres, service_role, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.ipv6_embedded_ipv4(int[]) TO postgres, service_role, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.webhook_host_unsafe(text) TO postgres, service_role, authenticated;

CREATE OR REPLACE FUNCTION list_hub.webhook_url_ok(p_url text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  u text := trim(coalesce(p_url, ''));
  rest text;
  hostport text;
  host text;
  port text := '443';
BEGIN
  IF char_length(u) < 12 OR char_length(u) > 500 THEN RETURN false; END IF;
  IF u !~* '^https://' THEN RETURN false; END IF;
  IF position('@' in u) > 0 THEN RETURN false; END IF;
  rest := substr(u, 9);
  hostport := split_part(split_part(split_part(rest, '/', 1), '?', 1), '#', 1);
  host := hostport;
  IF host LIKE '[%]%' THEN
    host := trim(both '[]' from split_part(host, ']', 1));
    IF hostport LIKE '%]:%' THEN
      port := split_part(hostport, ']:', 2);
    END IF;
  ELSIF hostport ~ ':[0-9]+$' AND hostport NOT LIKE '%]%:' THEN
    port := substring(hostport from ':([0-9]+)$');
    host := regexp_replace(hostport, ':[0-9]+$', '');
  END IF;
  IF port IS NULL OR port = '' THEN port := '443'; END IF;
  IF port <> '443' THEN RETURN false; END IF;
  IF host IS NULL OR host = '' THEN RETURN false; END IF;
  IF list_hub.webhook_host_unsafe(host) THEN RETURN false; END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION list_hub.webhook_url_ok(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.webhook_url_ok(text) TO postgres, service_role, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Enqueue on create / resume (never blocks the writer; no HTTP from SQL)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.enqueue_find_request_webhooks()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_event text;
  v_item_name text;
  v_payload jsonb;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status IN ('pending', 'active') THEN
    v_event := 'find_request.created';
  ELSIF TG_OP = 'UPDATE'
        AND OLD.status = 'paused'
        AND NEW.status IN ('pending', 'active') THEN
    v_event := 'find_request.resumed';
  ELSE
    RETURN NEW;
  END IF;

  SELECT i.name INTO v_item_name FROM list_hub.items i WHERE i.id = NEW.item_id;
  v_payload := jsonb_build_object(
    'event', v_event,
    'created_at', now(),
    'group_id', NEW.group_id,
    'find_request', jsonb_build_object(
      'id', NEW.id,
      'item_id', NEW.item_id,
      'item_name', v_item_name,
      'frequency', NEW.frequency,
      'max_price', NEW.max_price,
      'condition', NEW.condition_pref,
      'notes', NEW.notes,
      'status', NEW.status
    )
  );

  INSERT INTO list_hub.webhook_deliveries (
    group_id, token_id, find_request_id, event_type, payload, status, next_attempt_at
  )
  SELECT
    w.group_id, w.token_id, NEW.id, v_event, v_payload, 'queued', now()
  FROM list_hub.agent_webhooks w
  JOIN list_hub.agent_tokens t ON t.id = w.token_id
  JOIN list_hub.items i ON i.id = NEW.item_id
  WHERE w.group_id = NEW.group_id
    AND t.revoked_at IS NULL
    AND coalesce(t.capability, 'write') = 'write'
    AND (t.list_id IS NULL OR t.list_id = i.list_id)
    AND (NEW.assigned_token_id IS NULL OR t.id = NEW.assigned_token_id);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS find_requests_enqueue_webhooks ON list_hub.find_requests;
CREATE TRIGGER find_requests_enqueue_webhooks
  AFTER INSERT OR UPDATE OF status ON list_hub.find_requests
  FOR EACH ROW EXECUTE FUNCTION list_hub.enqueue_find_request_webhooks();

REVOKE ALL ON FUNCTION list_hub.enqueue_find_request_webhooks() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.enqueue_find_request_webhooks() TO postgres, service_role;

-- ---------------------------------------------------------------------------
-- 6. Member RPCs: set / clear webhook (secret returned once)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_set_agent_webhook(p_token_id uuid, p_url text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_token list_hub.agent_tokens;
  v_url text := trim(coalesce(p_url, ''));
  v_raw text;
  v_secret text;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token
    FROM list_hub.agent_tokens t
   WHERE t.id = p_token_id
     AND t.group_id = v_member.group_id
     AND t.revoked_at IS NULL;
  IF v_token.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF coalesce(v_token.capability, 'write') <> 'write' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT list_hub.webhook_url_ok(v_url) THEN
    RAISE EXCEPTION 'url must be https and must not point at a private address' USING ERRCODE = '22023';
  END IF;

  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_secret := 'whsec_' || v_raw;

  INSERT INTO list_hub.agent_webhooks (token_id, group_id, url, secret, updated_at)
  VALUES (v_token.id, v_member.group_id, v_url, v_secret, now())
  ON CONFLICT (token_id) DO UPDATE
    SET url = excluded.url,
        secret = excluded.secret,
        updated_at = now(),
        last_attempt_at = NULL,
        last_status_code = NULL,
        last_ok = NULL,
        last_error = NULL;

  RETURN json_build_object(
    'ok', true,
    'id', v_token.id,
    'url', v_url,
    'secret', v_secret,
    'warning', 'Copy this webhook secret now. List Hub will not show it again.'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.lh_clear_agent_webhook(p_token_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_token list_hub.agent_tokens;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token
    FROM list_hub.agent_tokens t
   WHERE t.id = p_token_id
     AND t.group_id = v_member.group_id;
  IF v_token.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  DELETE FROM list_hub.agent_webhooks w WHERE w.token_id = v_token.id;
  RETURN json_build_object('ok', true, 'id', v_token.id, 'cleared', true);
END;
$$;

REVOKE ALL ON FUNCTION public.lh_set_agent_webhook(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.lh_clear_agent_webhook(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_agent_webhook(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.lh_clear_agent_webhook(uuid) TO authenticated, service_role;

-- Agent (service_role) helpers for setting the calling token's webhook.
CREATE OR REPLACE FUNCTION public.lh_agent_set_webhook(p_token_id uuid, p_url text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_token list_hub.agent_tokens;
  v_url text := trim(coalesce(p_url, ''));
  v_raw text;
  v_secret text;
BEGIN
  IF NOT list_hub.actor_is_service_role() AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token FROM list_hub.agent_tokens t
   WHERE t.id = p_token_id AND t.revoked_at IS NULL;
  IF v_token.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF coalesce(v_token.capability, 'write') <> 'write' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT list_hub.webhook_url_ok(v_url) THEN
    RAISE EXCEPTION 'url must be https and must not point at a private address' USING ERRCODE = '22023';
  END IF;
  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_secret := 'whsec_' || v_raw;
  INSERT INTO list_hub.agent_webhooks (token_id, group_id, url, secret, updated_at)
  VALUES (v_token.id, v_token.group_id, v_url, v_secret, now())
  ON CONFLICT (token_id) DO UPDATE
    SET url = excluded.url, secret = excluded.secret, updated_at = now(),
        last_attempt_at = NULL, last_status_code = NULL, last_ok = NULL, last_error = NULL;
  RETURN json_build_object('ok', true, 'id', v_token.id, 'url', v_url, 'secret', v_secret,
    'warning', 'Copy this webhook secret now. List Hub will not show it again.');
END;
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_clear_webhook(p_token_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_token list_hub.agent_tokens;
BEGIN
  IF NOT list_hub.actor_is_service_role() AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token FROM list_hub.agent_tokens t WHERE t.id = p_token_id;
  IF v_token.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  DELETE FROM list_hub.agent_webhooks w WHERE w.token_id = v_token.id;
  RETURN json_build_object('ok', true, 'id', v_token.id, 'cleared', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Service-role delivery helpers
-- Claim due queued/failed/stale-sending rows (next_attempt_at <= now(),
-- attempt_count < 5) with FOR UPDATE SKIP LOCKED. Pass NULL, NULL for a
-- global due-retry sweep; pass only p_group_id for a group-wide kick.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_webhook_pending(p_request_id uuid DEFAULT NULL, p_group_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_out json;
BEGIN
  IF NOT list_hub.actor_is_service_role() AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  WITH upd AS (
    UPDATE list_hub.webhook_deliveries d
       SET status = 'sending', last_attempt_at = now()
      FROM (
         SELECT d2.id
           FROM list_hub.webhook_deliveries d2
           JOIN list_hub.agent_webhooks w ON w.token_id = d2.token_id
           JOIN list_hub.agent_tokens tok ON tok.id = d2.token_id
          WHERE (
                 (d2.status IN ('queued', 'failed') AND d2.next_attempt_at <= now() AND d2.attempt_count < 5)
              OR (d2.status = 'sending' AND coalesce(d2.last_attempt_at, d2.created_at) < now() - interval '2 minutes' AND d2.attempt_count < 5)
            )
            AND tok.revoked_at IS NULL
            AND (p_request_id IS NULL OR d2.find_request_id = p_request_id)
            AND (p_group_id IS NULL OR d2.group_id = p_group_id)
          ORDER BY d2.next_attempt_at, d2.created_at
          FOR UPDATE OF d2 SKIP LOCKED
          LIMIT 40
      ) due
     WHERE d.id = due.id
    RETURNING d.id, d.group_id, d.token_id, d.find_request_id, d.event_type, d.payload,
              d.status, d.attempt_count, d.next_attempt_at, d.created_at
  )
  SELECT coalesce(json_agg(row_to_json(t) ORDER BY t.created_at), '[]'::json)
    INTO v_out
    FROM (
      SELECT u.id, u.group_id, u.token_id, u.find_request_id, u.event_type, u.payload,
             u.status, u.attempt_count, u.next_attempt_at, u.created_at,
             w.url, w.secret,
             coalesce(tok.label, tok.name) AS agent_label
        FROM upd u
        JOIN list_hub.agent_webhooks w ON w.token_id = u.token_id
        JOIN list_hub.agent_tokens tok ON tok.id = u.token_id
    ) t;
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION public.lh_webhook_record(
  p_id uuid,
  p_ok boolean,
  p_status_code integer DEFAULT NULL,
  p_error text DEFAULT NULL,
  p_retry boolean DEFAULT false
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.webhook_deliveries;
  v_now timestamptz := now();
  v_next text;
  v_attempts int;
  v_err text := left(nullif(trim(p_error), ''), 40);
  v_delay interval;
BEGIN
  IF NOT list_hub.actor_is_service_role() AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM list_hub.webhook_deliveries WHERE id = p_id;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  v_attempts := v_row.attempt_count + 1;
  v_next := CASE WHEN p_ok THEN 'delivered' ELSE 'failed' END;
  v_delay := CASE v_attempts
    WHEN 1 THEN interval '30 seconds'
    WHEN 2 THEN interval '2 minutes'
    WHEN 3 THEN interval '10 minutes'
    ELSE interval '1 hour'
  END;
  UPDATE list_hub.webhook_deliveries
     SET status = v_next,
         attempt_count = v_attempts,
         last_attempt_at = v_now,
         last_status_code = p_status_code,
         last_ok = p_ok,
         last_error = v_err,
         next_attempt_at = CASE
           WHEN p_ok THEN next_attempt_at
           WHEN v_attempts < 5 THEN v_now + v_delay
           ELSE next_attempt_at
         END
   WHERE id = p_id
   RETURNING * INTO v_row;

  UPDATE list_hub.agent_webhooks
     SET last_attempt_at = v_now,
         last_status_code = p_status_code,
         last_ok = p_ok,
         last_error = v_err,
         updated_at = v_now
   WHERE token_id = v_row.token_id;

  IF v_row.find_request_id IS NOT NULL THEN
    UPDATE list_hub.find_requests r
       SET webhook_last_attempt_at = v_now,
           webhook_last_status_code = p_status_code,
           webhook_last_ok = p_ok,
           webhook_last_error = CASE WHEN p_ok THEN NULL ELSE v_err END,
           updated_at = v_now
     WHERE r.id = v_row.find_request_id;
  END IF;

  RETURN json_build_object(
    'ok', true,
    'id', v_row.id,
    'status', v_row.status,
    'attempt_count', v_row.attempt_count,
    'find_request_id', v_row.find_request_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.lh_claim_find_request(p_request_id uuid, p_token_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_row list_hub.find_requests;
  v_tok list_hub.agent_tokens;
  v_item_list uuid;
  v_token uuid := p_token_id;
BEGIN
  SELECT * INTO v_row FROM list_hub.find_requests WHERE id = p_request_id;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF list_hub.actor_is_service_role() OR current_user IN ('postgres', 'supabase_admin') THEN
    IF v_token IS NULL THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_tok FROM list_hub.agent_tokens t
     WHERE t.id = v_token AND t.revoked_at IS NULL;
    IF v_tok.id IS NULL OR v_tok.group_id IS DISTINCT FROM v_row.group_id THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_tok.list_id IS NOT NULL THEN
      SELECT i.list_id INTO v_item_list FROM list_hub.items i WHERE i.id = v_row.item_id;
      IF v_item_list IS DISTINCT FROM v_tok.list_id THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
      END IF;
    END IF;
    IF v_row.assigned_token_id IS NOT NULL AND v_row.assigned_token_id IS DISTINCT FROM v_tok.id THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    SELECT * INTO v_member FROM list_hub.current_member_row();
    IF v_member.group_id IS NULL OR v_member.group_id <> v_row.group_id THEN
      RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
    END IF;
    v_token := NULL;
  END IF;
  IF v_row.status NOT IN ('pending', 'active') THEN
    RAISE EXCEPTION 'not_runnable' USING ERRCODE = 'P0001';
  END IF;
  UPDATE list_hub.find_requests
     SET fetched_at = coalesce(fetched_at, now()),
         fetched_by_token_id = coalesce(v_token, fetched_by_token_id),
         updated_at = now()
   WHERE id = p_request_id
   RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true,
    'id', v_row.id,
    'status', v_row.status,
    'fetched_at', v_row.fetched_at,
    'fetched_by_token_id', v_row.fetched_by_token_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.lh_claim_find_request(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_claim_find_request(uuid, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 8. List tokens includes webhook status (never the secret)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_list_agent_tokens()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.created_at DESC)
    FROM (
      SELECT tok.id, tok.name, coalesce(tok.label, tok.name) AS label, tok.created_by, tok.created_at,
             tok.last_used_at, tok.revoked_at, coalesce(tok.capability, 'write') AS capability,
             tok.list_id, l.name AS list_name,
             w.url AS webhook_url,
             (w.token_id IS NOT NULL) AS webhook_configured,
             w.last_attempt_at AS webhook_last_attempt_at,
             w.last_status_code AS webhook_last_status_code,
             w.last_ok AS webhook_last_ok,
             w.last_error AS webhook_last_error
        FROM list_hub.agent_tokens tok
        LEFT JOIN list_hub.lists l ON l.id = tok.list_id
        LEFT JOIN list_hub.agent_webhooks w ON w.token_id = tok.id
       WHERE tok.group_id = v_member.group_id
         AND tok.revoked_at IS NULL
    ) t
  ), '[]'::json);
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Views: expose new find-request columns; do not expose webhook secrets
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.find_requests_view_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.find_requests WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.find_requests (
      id, group_id, item_id, requested_by, requested_by_user_id, frequency,
      max_price, condition_pref, notes, status, last_run_at, next_run_at,
      last_summary, created_at, updated_at, assigned_token_id)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.item_id,
      coalesce(NEW.requested_by, 'unknown'), NEW.requested_by_user_id, NEW.frequency,
      NEW.max_price, NEW.condition_pref, NEW.notes, coalesce(NEW.status, 'pending'),
      NEW.last_run_at, NEW.next_run_at, NEW.last_summary,
      coalesce(NEW.created_at, now()), coalesce(NEW.updated_at, now()),
      NEW.assigned_token_id)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  IF NEW.assigned_token_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM list_hub.agent_tokens t
     WHERE t.id = NEW.assigned_token_id AND t.group_id = v_gid AND t.revoked_at IS NULL
  ) THEN
    NEW.assigned_token_id := NULL;
  END IF;
  UPDATE list_hub.find_requests SET
    group_id = v_gid, item_id = NEW.item_id, requested_by = NEW.requested_by,
    requested_by_user_id = NEW.requested_by_user_id, frequency = NEW.frequency,
    max_price = NEW.max_price, condition_pref = NEW.condition_pref, notes = NEW.notes,
    status = NEW.status, last_run_at = NEW.last_run_at, next_run_at = NEW.next_run_at,
    last_summary = NEW.last_summary, updated_at = coalesce(NEW.updated_at, now()),
    assigned_token_id = NEW.assigned_token_id
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END
$$;

DROP VIEW IF EXISTS public.lh_find_requests CASCADE;
CREATE VIEW public.lh_find_requests WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    item_id,
    requested_by,
    requested_by_user_id,
    frequency,
    max_price,
    condition_pref,
    notes,
    status,
    last_run_at,
    next_run_at,
    last_summary,
    created_at,
    updated_at,
    assigned_token_id,
    fetched_at,
    fetched_by_token_id,
    webhook_last_attempt_at,
    webhook_last_status_code,
    webhook_last_ok,
    webhook_last_error
   FROM list_hub.find_requests
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

CREATE TRIGGER lh_find_requests_write
  INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_find_requests
  FOR EACH ROW EXECUTE FUNCTION list_hub.find_requests_view_write();

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_find_requests TO authenticated, service_role;

CREATE OR REPLACE VIEW list_hub.lh_find_requests WITH (security_invoker='true') AS
 SELECT id,
    group_id AS household_id,
    item_id,
    requested_by,
    requested_by_user_id,
    frequency,
    max_price,
    condition_pref,
    notes,
    status,
    last_run_at,
    next_run_at,
    last_summary,
    created_at,
    updated_at,
    assigned_token_id,
    fetched_at,
    fetched_by_token_id,
    webhook_last_attempt_at,
    webhook_last_status_code,
    webhook_last_ok,
    webhook_last_error
   FROM list_hub.find_requests;

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE list_hub.lh_find_requests TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 10. Grants / lockdown
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.lh_webhook_pending(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lh_webhook_record(uuid, boolean, integer, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lh_webhook_pending(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.lh_webhook_record(uuid, boolean, integer, text, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.lh_agent_webhook_status(p_token_id uuid)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_token list_hub.agent_tokens;
  v_hook list_hub.agent_webhooks;
BEGIN
  IF NOT list_hub.actor_is_service_role() AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token FROM list_hub.agent_tokens WHERE id = p_token_id;
  IF v_token.id IS NULL THEN
    RETURN json_build_object('configured', false, 'url', null);
  END IF;
  SELECT * INTO v_hook FROM list_hub.agent_webhooks WHERE token_id = p_token_id;
  RETURN json_build_object(
    'configured', v_hook.token_id IS NOT NULL,
    'url', v_hook.url,
    'last_attempt_at', v_hook.last_attempt_at,
    'last_status_code', v_hook.last_status_code,
    'last_ok', v_hook.last_ok,
    'last_error', v_hook.last_error
  );
END;
$$;

REVOKE ALL ON FUNCTION public.lh_agent_set_webhook(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lh_agent_clear_webhook(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lh_agent_webhook_status(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lh_agent_set_webhook(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.lh_agent_clear_webhook(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.lh_agent_webhook_status(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 11. Automatic due-retry sweep (pg_cron + pg_net, guarded)
-- One-time setup after apply (hosted): store the public agent URL and the
-- service-role JWT in Vault, then the minute cron can POST {sweep:true}.
--   select vault.create_secret(
--     'https://<project-ref>.supabase.co/functions/v1/lh-agent-api/webhooks/deliver',
--     'lh_webhook_sweep_url');
--   select vault.create_secret('<SERVICE_ROLE_JWT>', 'lh_webhook_sweep_key');
-- Optional instead of Vault (weaker): GUCs app.lh_webhook_sweep_url and
-- app.lh_webhook_sweep_key. Optional edge secret LISTHUB_WEBHOOK_SWEEP_SECRET
-- (header X-List-Hub-Sweep) if you do not want to put the service role in Vault.
-- If pg_cron or pg_net is missing, this block is a no-op; group kicks still
-- claim due retries for that group.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.webhook_sweep_kick()
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_url text;
  v_key text;
  v_id bigint;
BEGIN
  BEGIN
    SELECT ds.decrypted_secret INTO v_url
      FROM vault.decrypted_secrets ds
     WHERE ds.name = 'lh_webhook_sweep_url'
     LIMIT 1;
  EXCEPTION WHEN undefined_table THEN
    v_url := NULL;
  WHEN undefined_object THEN
    v_url := NULL;
  END;
  BEGIN
    SELECT ds.decrypted_secret INTO v_key
      FROM vault.decrypted_secrets ds
     WHERE ds.name = 'lh_webhook_sweep_key'
     LIMIT 1;
  EXCEPTION WHEN undefined_table THEN
    v_key := NULL;
  WHEN undefined_object THEN
    v_key := NULL;
  END;
  IF v_url IS NULL OR btrim(v_url) = '' THEN
    v_url := nullif(current_setting('app.lh_webhook_sweep_url', true), '');
  END IF;
  IF v_key IS NULL OR btrim(v_key) = '' THEN
    v_key := nullif(current_setting('app.lh_webhook_sweep_key', true), '');
  END IF;
  IF v_url IS NULL OR btrim(v_url) = '' OR v_key IS NULL OR btrim(v_key) = '' THEN
    RETURN json_build_object('ok', false, 'skipped', 'not_configured');
  END IF;
  BEGIN
    SELECT net.http_post(
      url := btrim(v_url),
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || btrim(v_key),
        'Content-Type', 'application/json'
      ),
      body := jsonb_build_object('sweep', true)
    ) INTO v_id;
  EXCEPTION
    WHEN undefined_function THEN
      RETURN json_build_object('ok', false, 'skipped', 'pg_net_missing');
    WHEN undefined_object THEN
      RETURN json_build_object('ok', false, 'skipped', 'pg_net_missing');
    WHEN OTHERS THEN
      RETURN json_build_object('ok', false, 'error', SQLERRM);
  END;
  RETURN json_build_object('ok', true, 'request_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION list_hub.webhook_sweep_kick() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.webhook_sweep_kick() TO postgres, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION list_hub.webhook_sweep_kick() TO supabase_admin';
  END IF;
END
$$;

DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_net;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_net not available: %', SQLERRM;
  END;
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_cron not available: %', SQLERRM;
  END;
  IF to_regprocedure('cron.schedule(text, text, text)') IS NOT NULL THEN
    BEGIN
      PERFORM cron.unschedule('lh-webhook-retry-sweep');
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
    PERFORM cron.schedule(
      'lh-webhook-retry-sweep',
      '* * * * *',
      $cron$SELECT list_hub.webhook_sweep_kick();$cron$
    );
  ELSE
    RAISE NOTICE 'lh webhook retry cron not scheduled (pg_cron missing)';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'lh webhook retry cron not installed: %', SQLERRM;
END
$$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.proname
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname LIKE 'lh\_agent\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', r.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    IF r.proname = 'lh_agent_token_labels' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig);
    END IF;
  END LOOP;
END
$$;

NOTIFY pgrst, 'reload schema';
