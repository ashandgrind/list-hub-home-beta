-- List Hub phase one: groups (was households), self-serve signup, several
-- groups per person, list areas, store aisle order, scoped agent tokens.
--
-- Additive. Scope: list_hub plus public lh_* wrappers/views. Does not touch
-- Auth settings, the Site URL, any schema other than list_hub and public lh_* wrappers.
--
-- Rename: list_hub.households -> list_hub.groups, household_id -> group_id,
-- household_invites -> group_invites. Done in place with ALTER ... RENAME so
-- existing rows stay. Compatibility views and deprecated JSON/RPC names keep
-- the house portal and Shopping Buddy working on deploy day.
--
-- No owned/joined group caps in this build (testing needs unlimited groups).
-- Future plan limits are documented in docs/PRODUCT_DECISIONS.md, not enforced.
--
-- Do NOT apply this to the live project from this PR. Review first.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- several groups per person (drop the one-group unique indexes)
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS list_hub.members_one_household_email_uq;
DROP INDEX IF EXISTS list_hub.members_one_household_user_uq;

-- ---------------------------------------------------------------------------
-- rename household -> group in place (live schema as of the embed migration)
-- ---------------------------------------------------------------------------
DO $rename$
BEGIN
  IF to_regclass('list_hub.households') IS NOT NULL AND to_regclass('list_hub.groups') IS NULL THEN
    ALTER TABLE list_hub.households RENAME TO groups;
  END IF;
  IF to_regclass('list_hub.household_invites') IS NOT NULL AND to_regclass('list_hub.group_invites') IS NULL THEN
    ALTER TABLE list_hub.household_invites RENAME TO group_invites;
  END IF;
END
$rename$;

DO $cols$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT format('%I.%I', n.nspname, c.relname)
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE a.attname = 'household_id' AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relkind = 'r' AND n.nspname = 'list_hub'
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME COLUMN household_id TO group_id', t);
  END LOOP;
END
$cols$;

-- Rewrite plpgsql/sql function bodies that still mention household_*.
-- Function names stay; wrappers with old public names are added later.
DO $rewrite$
DECLARE
  r record;
  def text;
  newdef text;
BEGIN
  FOR r IN
    SELECT p.oid, pg_get_functiondef(p.oid) AS def
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('list_hub', 'public')
       AND p.prokind = 'f'
       AND p.proname NOT IN ('due_find_requests', 'lh_due_find_requests')
       AND pg_get_functiondef(p.oid) LIKE '%household%'
  LOOP
    def := r.def;
    newdef := replace(def, 'CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
    -- Keep argument names (CREATE OR REPLACE cannot rename them). Protect
    -- p_household_id / p_household so the household_id column rewrite does
    -- not change the signature.
    newdef := replace(newdef, 'p_household_id', '__P_HH_ID__');
    newdef := replace(newdef, 'p_household', '__P_HH__');
    newdef := replace(newdef, 'household_invites', 'group_invites');
    newdef := replace(newdef, 'list_hub.households', 'list_hub.groups');
    newdef := replace(newdef, 'household_id', 'group_id');
    newdef := replace(newdef, 'household_name', 'group_name');
    newdef := replace(newdef, '__P_HH_ID__', 'p_household_id');
    newdef := replace(newdef, '__P_HH__', 'p_household');
    IF newdef IS DISTINCT FROM replace(def, 'CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
       OR newdef IS DISTINCT FROM def THEN
      BEGIN
        EXECUTE newdef;
      EXCEPTION WHEN OTHERS THEN
        -- OUT-column rename (household_id -> group_id) needs DROP, not REPLACE.
        -- No CASCADE: keep RLS policies that depend on is_member.
        BEGIN
          EXECUTE format('DROP FUNCTION IF EXISTS %s', r.oid::regprocedure);
          EXECUTE newdef;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'skip rewrite %: %', r.oid::text, SQLERRM;
        END;
      END;
    END IF;
  END LOOP;
END
$rewrite$;

-- Compatibility views under the old table names (simple, auto-updatable).
DROP VIEW IF EXISTS list_hub.households CASCADE;
CREATE VIEW list_hub.households AS
  SELECT id, name, access_code, created_at FROM list_hub.groups;
GRANT SELECT ON list_hub.households TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.households TO service_role;

DROP VIEW IF EXISTS list_hub.household_invites CASCADE;
CREATE VIEW list_hub.household_invites AS
  SELECT id, group_id AS household_id, token_hash, email, display_name, role,
         created_by_user, created_by_name, created_at, expires_at,
         used_at, used_by, used_by_email, cancelled_at, cancelled_by
    FROM list_hub.group_invites;
GRANT SELECT ON list_hub.household_invites TO service_role;

-- Public views: canonical group_id plus deprecated household_id alias (reads).
-- DROP first: CREATE OR REPLACE cannot rename household_id to group_id.
DROP VIEW IF EXISTS public.lh_groups CASCADE;
DROP VIEW IF EXISTS public.lh_households CASCADE;
DROP VIEW IF EXISTS public.lh_members CASCADE;
DROP VIEW IF EXISTS public.lh_lists CASCADE;
DROP VIEW IF EXISTS public.lh_stores CASCADE;
DROP VIEW IF EXISTS public.lh_item_prefs CASCADE;
DROP VIEW IF EXISTS public.lh_category_cache CASCADE;
DROP VIEW IF EXISTS public.lh_finds CASCADE;
DROP VIEW IF EXISTS public.lh_find_requests CASCADE;
DROP VIEW IF EXISTS public.lh_purchases CASCADE;
DROP VIEW IF EXISTS public.lh_trips CASCADE;
DROP VIEW IF EXISTS public.lh_trip_items CASCADE;
DROP VIEW IF EXISTS public.lh_agent_tokens CASCADE;

CREATE OR REPLACE VIEW public.lh_groups
WITH (security_invoker = true) AS
SELECT id, name, access_code, created_at FROM list_hub.groups;
GRANT SELECT ON public.lh_groups TO authenticated, service_role;

CREATE OR REPLACE VIEW public.lh_households
WITH (security_invoker = true) AS
SELECT id, name, access_code, created_at FROM list_hub.groups;
GRANT SELECT ON public.lh_households TO authenticated, service_role;

CREATE OR REPLACE VIEW public.lh_members
WITH (security_invoker = true) AS
SELECT group_id, group_id AS household_id, email, display_name, role, user_id, created_at
  FROM list_hub.members;
GRANT SELECT ON public.lh_members TO authenticated, service_role;

CREATE OR REPLACE VIEW public.lh_lists
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, slug, name, kind, status, notes,
       finalized_at, created_at, updated_at
  FROM list_hub.lists;
GRANT SELECT ON public.lh_lists TO authenticated, service_role;

CREATE OR REPLACE VIEW public.lh_stores
WITH (security_invoker = true) AS
SELECT id, slug, name, kind, sort_order, active, group_id, group_id AS household_id, app_hint
  FROM list_hub.stores;

CREATE OR REPLACE VIEW public.lh_item_prefs
WITH (security_invoker = true) AS
SELECT group_id, group_id AS household_id, name_key, preferred_store_id, use_count, last_used_at
  FROM list_hub.item_prefs;

CREATE OR REPLACE VIEW public.lh_category_cache
WITH (security_invoker = true) AS
SELECT group_id, group_id AS household_id, name_key, category, source, updated_at, subsection
  FROM list_hub.category_cache
 WHERE list_hub.is_member(group_id)
    OR coalesce(auth.jwt() ->> 'role', '') = 'service_role';

CREATE OR REPLACE VIEW public.lh_finds
WITH (security_invoker = true) AS
SELECT id, item_id, group_id, group_id AS household_id, title, price, source, url,
       condition, notes, found_at, found_by, found_by_kind, found_by_user_id, created_at
  FROM list_hub.finds
 WHERE list_hub.is_member(group_id) OR list_hub.actor_is_service_role();

CREATE OR REPLACE VIEW public.lh_find_requests
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, item_id, requested_by, requested_by_user_id,
       frequency, max_price, condition_pref, notes, status, last_run_at, next_run_at,
       last_summary, created_at, updated_at
  FROM list_hub.find_requests
 WHERE list_hub.is_member(group_id) OR list_hub.actor_is_service_role();

CREATE OR REPLACE VIEW public.lh_purchases
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, name, name_key, purchased_at, source,
       store_id, store_name, qty, category, subsection, item_id, trip_id,
       external_ref, created_by, created_at
  FROM list_hub.purchases;

CREATE OR REPLACE VIEW public.lh_trips
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, store_id, store_name, status, created_by,
       created_at, completed_at, export_target, export_status, export_payload, notes
  FROM list_hub.trips
 WHERE list_hub.is_member(group_id);

CREATE OR REPLACE VIEW public.lh_trip_items
WITH (security_invoker = true) AS
SELECT id, trip_id, group_id, group_id AS household_id, item_id, name, qty, category,
       checked, checked_at, sort_order, created_at, subsection
  FROM list_hub.trip_items
 WHERE list_hub.is_member(group_id);

GRANT SELECT ON public.lh_stores, public.lh_item_prefs, public.lh_category_cache,
  public.lh_finds, public.lh_find_requests, public.lh_purchases, public.lh_trips, public.lh_trip_items
  TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_stores, public.lh_item_prefs, public.lh_category_cache,
  public.lh_finds, public.lh_find_requests, public.lh_purchases, public.lh_trips, public.lh_trip_items
  TO service_role;

CREATE OR REPLACE VIEW public.lh_agent_tokens
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, name, token_hash, created_by, created_at, last_used_at, revoked_at, label
  FROM list_hub.agent_tokens;
REVOKE ALL ON public.lh_agent_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.lh_agent_tokens TO service_role;

-- due_find_requests: keep household_id as a deprecated output column for Shopping Buddy
DROP FUNCTION IF EXISTS list_hub.due_find_requests();
CREATE FUNCTION list_hub.due_find_requests()
RETURNS TABLE (
  id uuid,
  group_id uuid,
  household_id uuid,
  item_id uuid,
  item_name text,
  item_notes text,
  target_price numeric,
  preferred_source text,
  product_links jsonb,
  frequency text,
  max_price numeric,
  condition_pref text,
  notes text,
  status text,
  requested_by text,
  last_run_at timestamptz,
  next_run_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
  SELECT
    r.id,
    r.group_id,
    r.group_id AS household_id,
    r.item_id,
    i.name AS item_name,
    i.notes AS item_notes,
    i.target_price,
    i.preferred_source,
    i.product_links,
    r.frequency,
    r.max_price,
    r.condition_pref,
    r.notes,
    r.status,
    r.requested_by,
    r.last_run_at,
    r.next_run_at,
    r.created_at
  FROM list_hub.find_requests r
  JOIN list_hub.items i ON i.id = r.item_id
  WHERE (
      r.status = 'pending'
      OR (r.status = 'active' AND r.next_run_at IS NOT NULL AND r.next_run_at <= now())
    )
    AND (
      list_hub.actor_is_service_role()
      OR list_hub.is_member(r.group_id)
      OR current_user IN ('postgres', 'supabase_admin')
    )
  ORDER BY r.next_run_at NULLS FIRST, r.created_at;
$function$;
GRANT EXECUTE ON FUNCTION list_hub.due_find_requests() TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.lh_due_find_requests();
CREATE FUNCTION public.lh_due_find_requests()
RETURNS TABLE (
  id uuid,
  group_id uuid,
  household_id uuid,
  item_id uuid,
  item_name text,
  item_notes text,
  target_price numeric,
  preferred_source text,
  product_links jsonb,
  frequency text,
  max_price numeric,
  condition_pref text,
  notes text,
  status text,
  requested_by text,
  last_run_at timestamptz,
  next_run_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT * FROM list_hub.due_find_requests();
$function$;
REVOKE ALL ON FUNCTION public.lh_due_find_requests() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_due_find_requests() TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.lh_complete_find_run(uuid, text);
CREATE FUNCTION public.lh_complete_find_run(p_request_id uuid, p_summary text DEFAULT NULL)
RETURNS TABLE (
  id uuid,
  group_id uuid,
  household_id uuid,
  item_id uuid,
  requested_by text,
  requested_by_user_id uuid,
  frequency text,
  max_price numeric,
  condition_pref text,
  notes text,
  status text,
  last_run_at timestamptz,
  next_run_at timestamptz,
  last_summary text,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_row list_hub.find_requests;
BEGIN
  v_row := list_hub.complete_find_run(p_request_id, p_summary);
  RETURN QUERY SELECT
    v_row.id,
    v_row.group_id,
    v_row.group_id,
    v_row.item_id,
    v_row.requested_by,
    v_row.requested_by_user_id,
    v_row.frequency,
    v_row.max_price,
    v_row.condition_pref,
    v_row.notes,
    v_row.status,
    v_row.last_run_at,
    v_row.next_run_at,
    v_row.last_summary,
    v_row.created_at,
    v_row.updated_at;
END;
$function$;
GRANT EXECUTE ON FUNCTION public.lh_complete_find_run(uuid, text) TO authenticated, service_role;

-- lh_embed_list: canonical group key plus deprecated household key
CREATE OR REPLACE FUNCTION public.lh_embed_list(p_token text)
RETURNS json
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_tok list_hub.embed_tokens;
  v_list uuid;
  v_name text;
  v_items json;
BEGIN
  IF p_token IS NULL OR left(p_token, 4) <> 'lhe_' OR char_length(p_token) < 24 OR char_length(p_token) > 200 THEN
    RETURN json_build_object('status', 'invalid');
  END IF;
  SELECT * INTO v_tok FROM list_hub.embed_tokens t WHERE t.token_hash = list_hub.agent_token_hash(p_token);
  IF v_tok.id IS NULL OR v_tok.revoked_at IS NOT NULL THEN
    RETURN json_build_object('status', 'invalid');
  END IF;
  IF v_tok.last_used_at IS NULL OR v_tok.last_used_at < now() - interval '10 minutes' THEN
    UPDATE list_hub.embed_tokens t SET last_used_at = now() WHERE t.id = v_tok.id;
  END IF;
  SELECT h.name INTO v_name FROM list_hub.groups h WHERE h.id = v_tok.group_id;
  SELECT l.id INTO v_list
    FROM list_hub.lists l
   WHERE l.group_id = v_tok.group_id
     AND l.status <> 'archived'
     AND l.kind IN ('needs', 'grocery')
   ORDER BY (l.kind = 'needs') DESC, l.created_at
   LIMIT 1;
  SELECT coalesce(json_agg(json_build_object(
           'name', x.name,
           'quantity', x.quantity,
           'store', x.store,
           'section', x.section,
           'subsection', x.subsection,
           'pinned', x.pinned) ORDER BY x.created_at, x.name), '[]'::json)
    INTO v_items
    FROM (
      SELECT i.name,
             nullif(trim(coalesce(i.qty, '')), '') AS quantity,
             s.name AS store,
             coalesce(nullif(i.category, ''), cc.category) AS section,
             coalesce(nullif(i.subsection, ''), nullif(cc.subsection, '')) AS subsection,
             coalesce(i.category_source = 'user', false) AS pinned,
             i.created_at
        FROM list_hub.items i
        LEFT JOIN list_hub.stores s
               ON s.id = i.preferred_store_id AND s.group_id = v_tok.group_id
        LEFT JOIN list_hub.category_cache cc
               ON cc.group_id = v_tok.group_id
              AND cc.name_key = left(regexp_replace(lower(btrim(i.name)), '\s+', ' ', 'g'), 120)
       WHERE i.list_id = v_list
         AND i.status = 'needed'
         AND NOT i.discreet
       ORDER BY i.created_at
       LIMIT 500
    ) x;
  RETURN json_build_object(
    'status', 'ok',
    'group', v_name,
    'household', v_name,
    'list', 'List',
    'generated_at', now(),
    'items', v_items);
END
$function$;

-- Embed RPCs: p_group_id canonical, p_household_id deprecated alias
CREATE OR REPLACE FUNCTION list_hub.embed_target_group(p_group_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF p_group_id IS NULL THEN
    IF v_member.group_id IS NULL THEN
      RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
    END IF;
    RETURN v_member.group_id;
  END IF;
  IF coalesce(v_member.group_id = p_group_id, false)
     OR EXISTS (
          SELECT 1 FROM list_hub.members m
           WHERE m.group_id = p_group_id
             AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
        )
     OR coalesce(list_hub.is_admin(), false) THEN
    IF NOT EXISTS (SELECT 1 FROM list_hub.groups h WHERE h.id = p_group_id) THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    RETURN p_group_id;
  END IF;
  RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
END
$function$;
REVOKE ALL ON FUNCTION list_hub.embed_target_group(uuid) FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION list_hub.embed_target_household(p_household_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT list_hub.embed_target_group(p_household_id);
$function$;
REVOKE ALL ON FUNCTION list_hub.embed_target_household(uuid) FROM PUBLIC, anon;

DROP FUNCTION IF EXISTS public.lh_create_embed_token(text, uuid);
CREATE FUNCTION public.lh_create_embed_token(p_label text, p_group_id uuid DEFAULT NULL, p_household_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_hh uuid := list_hub.embed_target_group(coalesce(p_group_id, p_household_id));
  v_member list_hub.members;
  v_label text := left(trim(coalesce(p_label, '')), 80);
  v_raw text;
  v_token text;
  v_row list_hub.embed_tokens;
BEGIN
  IF v_label = '' THEN
    RAISE EXCEPTION 'label is required' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM list_hub.embed_tokens t WHERE t.group_id = v_hh AND t.revoked_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'too_many_tokens' USING ERRCODE = '54000';
  END IF;
  SELECT * INTO v_member FROM list_hub.current_member_row();
  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lhe_' || v_raw;
  INSERT INTO list_hub.embed_tokens (group_id, label, token_hash, created_by_user, created_by)
  VALUES (v_hh, v_label, list_hub.agent_token_hash(v_token), auth.uid(),
          coalesce(v_member.display_name, CASE WHEN auth.uid() IS NULL THEN 'admin (SQL)' ELSE 'admin' END))
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'id', v_row.id, 'label', v_row.label, 'token', v_token,
    'created_at', v_row.created_at, 'created_by', v_row.created_by);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_embed_token(text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_embed_token(text, uuid, uuid) TO authenticated;

DROP FUNCTION IF EXISTS public.lh_list_embed_tokens(uuid);
CREATE FUNCTION public.lh_list_embed_tokens(p_group_id uuid DEFAULT NULL, p_household_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_hh uuid := list_hub.embed_target_group(coalesce(p_group_id, p_household_id));
BEGIN
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.created_at DESC)
    FROM (
      SELECT id, label, created_by, created_at, last_used_at
      FROM list_hub.embed_tokens
      WHERE group_id = v_hh AND revoked_at IS NULL
    ) t
  ), '[]'::json);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_list_embed_tokens(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_list_embed_tokens(uuid, uuid) TO authenticated;


-- ---------------------------------------------------------------------------
-- phase-one objects (group names)
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS members_group_user_uq
  ON list_hub.members (group_id, user_id)
  WHERE user_id IS NOT NULL;
COMMENT ON INDEX list_hub.members_group_user_uq IS
  'A person may belong to several groups, but only once per group.';

-- user_state: which group the signed-in user is currently looking at
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.user_state (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  active_group_id uuid REFERENCES list_hub.groups(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE list_hub.user_state IS
  'Active group for a signed-in user. RPC only; clients have no grants.';
ALTER TABLE list_hub.user_state ENABLE ROW LEVEL SECURITY; -- no policies on purpose
REVOKE ALL ON list_hub.user_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.user_state TO service_role;

-- ---------------------------------------------------------------------------
-- areas: group lists by area of life (Home, Work, Just us, ...)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES list_hub.groups(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT areas_name_check CHECK (char_length(trim(name)) >= 1 AND char_length(name) <= 80),
  CONSTRAINT areas_slug_check CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) <= 48)
);
CREATE UNIQUE INDEX IF NOT EXISTS areas_group_slug_uq ON list_hub.areas (group_id, slug);
CREATE INDEX IF NOT EXISTS areas_group_idx ON list_hub.areas (group_id, sort_order, name);
COMMENT ON TABLE list_hub.areas IS
  'Groups lists inside a group by area of life (Home, Work, a two-person list).';
ALTER TABLE list_hub.areas ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS areas_member ON list_hub.areas;
CREATE POLICY areas_member ON list_hub.areas
  FOR ALL TO authenticated
  USING (list_hub.is_member(group_id))
  WITH CHECK (list_hub.is_member(group_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.areas TO authenticated, service_role;

ALTER TABLE list_hub.lists
  ADD COLUMN IF NOT EXISTS area_id uuid REFERENCES list_hub.areas(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS lists_area_idx ON list_hub.lists (area_id) WHERE area_id IS NOT NULL;
COMMENT ON COLUMN list_hub.lists.area_id IS
  'Optional area of life this list belongs to. Null lists still show; the app groups them under Home.';

-- ---------------------------------------------------------------------------
-- store aisle order (household-entered walk order per store)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.store_aisle_orders (
  group_id uuid NOT NULL REFERENCES list_hub.groups(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES list_hub.stores(id) ON DELETE CASCADE,
  aisles jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (group_id, store_id),
  CONSTRAINT store_aisle_orders_aisles_check CHECK (jsonb_typeof(aisles) = 'array')
);
COMMENT ON TABLE list_hub.store_aisle_orders IS
  'Group walk order at a store. Array of aisle names (Produce, Dairy & Eggs, ...). Used as the store-list order when set; otherwise the app default section/subsection order.';
ALTER TABLE list_hub.store_aisle_orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS store_aisle_orders_member ON list_hub.store_aisle_orders;
CREATE POLICY store_aisle_orders_member ON list_hub.store_aisle_orders
  FOR ALL TO authenticated
  USING (list_hub.is_member(group_id))
  WITH CHECK (list_hub.is_member(group_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.store_aisle_orders TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- agent token scope: read vs write, household vs one list
-- Existing rows: capability write, list_id null (full group access).
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.agent_tokens
  ADD COLUMN IF NOT EXISTS capability text,
  ADD COLUMN IF NOT EXISTS list_id uuid REFERENCES list_hub.lists(id) ON DELETE CASCADE;
UPDATE list_hub.agent_tokens SET capability = 'write' WHERE capability IS NULL;
ALTER TABLE list_hub.agent_tokens
  ALTER COLUMN capability SET DEFAULT 'write';
ALTER TABLE list_hub.agent_tokens
  ALTER COLUMN capability SET NOT NULL;
ALTER TABLE list_hub.agent_tokens
  DROP CONSTRAINT IF EXISTS agent_tokens_capability_check;
ALTER TABLE list_hub.agent_tokens
  ADD CONSTRAINT agent_tokens_capability_check
  CHECK (capability = ANY (ARRAY['read'::text, 'write'::text]));
CREATE INDEX IF NOT EXISTS agent_tokens_list_idx ON list_hub.agent_tokens (list_id) WHERE list_id IS NOT NULL;
COMMENT ON COLUMN list_hub.agent_tokens.capability IS
  'read = GET only. write = read plus add/remove/status. Existing tokens are write.';
COMMENT ON COLUMN list_hub.agent_tokens.list_id IS
  'When set, the token may only see and change this list. Null = every list in the group.';

-- ---------------------------------------------------------------------------
-- seed a Home area on every existing household and attach existing lists
-- ---------------------------------------------------------------------------
INSERT INTO list_hub.areas (group_id, name, slug, sort_order)
SELECT h.id, 'Home', 'home', 0
  FROM list_hub.groups h
 WHERE NOT EXISTS (SELECT 1 FROM list_hub.areas a WHERE a.group_id = h.id AND a.slug = 'home');
UPDATE list_hub.lists l
   SET area_id = a.id
  FROM list_hub.areas a
 WHERE a.group_id = l.group_id AND a.slug = 'home' AND l.area_id IS NULL;

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.slugify(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
  SELECT coalesce(nullif(left(regexp_replace(regexp_replace(lower(trim(coalesce(p, ''))), '[^a-z0-9]+', '-', 'g'), '(^-+|-+$)', '', 'g'), 48), ''), 'item');
$function$;


CREATE TABLE IF NOT EXISTS list_hub.app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE list_hub.app_settings IS
  'RPC-only flags. self_serve_signup default false = invite-only.';
ALTER TABLE list_hub.app_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON list_hub.app_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.app_settings TO service_role;
INSERT INTO list_hub.app_settings (key, value) VALUES ('self_serve_signup', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION list_hub.self_serve_signup()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT coalesce(
    (SELECT value = 'true'::jsonb FROM list_hub.app_settings WHERE key = 'self_serve_signup'),
    false);
$function$;
REVOKE ALL ON FUNCTION list_hub.self_serve_signup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.self_serve_signup() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.lh_self_serve_signup()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT list_hub.self_serve_signup();
$function$;
REVOKE ALL ON FUNCTION public.lh_self_serve_signup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lh_self_serve_signup() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.lh_set_self_serve_signup(p_on boolean)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NOT list_hub.is_admin() THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO list_hub.app_settings (key, value, updated_at)
  VALUES ('self_serve_signup', to_jsonb(coalesce(p_on, false)), now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN json_build_object('ok', true, 'self_serve_signup', list_hub.self_serve_signup());
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_self_serve_signup(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_self_serve_signup(boolean) TO authenticated;

CREATE OR REPLACE FUNCTION list_hub.is_any_member(p_household uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.group_id = p_household
       AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  );
$function$;
REVOKE ALL ON FUNCTION list_hub.is_any_member(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION list_hub.is_any_member(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION list_hub.email_is_member_of(p_email text, p_household uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.group_id = p_household
       AND lower(m.email) = list_hub.normalize_email(p_email)
  );
$function$;
REVOKE ALL ON FUNCTION list_hub.email_is_member_of(text, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.active_group_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT COALESCE(
    (
      SELECT us.active_group_id
        FROM list_hub.user_state us
       WHERE us.user_id = auth.uid()
         AND us.active_group_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM list_hub.members m
            WHERE m.group_id = us.active_group_id
              AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
         )
    ),
    (
      SELECT m.group_id
        FROM list_hub.members m
       WHERE m.user_id = auth.uid()
          OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
       ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at, m.group_id
       LIMIT 1
    )
  );
$function$;
REVOKE ALL ON FUNCTION list_hub.active_group_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION list_hub.active_group_id() TO authenticated, service_role;

-- RLS helper: member of THIS household, and it is the active one.
-- Single-household users (Chris, Ellen today) keep seeing exactly their household.
-- Multi-household users see one group at a time; switch with lh_set_active_group.
CREATE OR REPLACE FUNCTION list_hub.is_member(p_household uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT p_household IS NOT NULL
     AND p_household = list_hub.active_group_id()
     AND EXISTS (
       SELECT 1 FROM list_hub.members m
        WHERE m.group_id = p_household
          AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
     );
$function$;

CREATE OR REPLACE FUNCTION list_hub.set_user_active_group(p_user uuid, p_household uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_user IS NULL OR p_household IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO list_hub.user_state (user_id, active_group_id, updated_at)
  VALUES (p_user, p_household, now())
  ON CONFLICT (user_id) DO UPDATE
    SET active_group_id = EXCLUDED.active_group_id, updated_at = now();
END
$function$;
REVOKE ALL ON FUNCTION list_hub.set_user_active_group(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.current_member_row()
RETURNS list_hub.members
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
  SELECT m.*
    FROM list_hub.members m
   WHERE m.group_id = list_hub.active_group_id()
     AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
   ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at
   LIMIT 1;
$function$;


CREATE OR REPLACE FUNCTION list_hub.member_row_for(p_group uuid)
RETURNS list_hub.members
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
  SELECT m.*
    FROM list_hub.members m
   WHERE m.group_id = coalesce(p_group, list_hub.active_group_id())
     AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
   ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at
   LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION list_hub.member_row_for(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION list_hub.member_row_for(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION list_hub.home_area(p_household uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  SELECT a.id INTO v_id FROM list_hub.areas a WHERE a.group_id = p_household AND a.slug = 'home';
  IF v_id IS NULL THEN
    INSERT INTO list_hub.areas (group_id, name, slug, sort_order)
    VALUES (p_household, 'Home', 'home', 0)
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.home_area(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.groups_ensure_home_area()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  PERFORM list_hub.home_area(NEW.id);
  RETURN NEW;
END
$function$;
DROP TRIGGER IF EXISTS groups_home_area ON list_hub.groups;
CREATE TRIGGER groups_home_area
  AFTER INSERT ON list_hub.groups
  FOR EACH ROW
  EXECUTE FUNCTION list_hub.groups_ensure_home_area();

CREATE OR REPLACE FUNCTION list_hub.lists_default_area()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.area_id IS NULL THEN
    NEW.area_id := list_hub.home_area(NEW.group_id);
  END IF;
  RETURN NEW;
END
$function$;
DROP TRIGGER IF EXISTS lists_default_area ON list_hub.lists;
CREATE TRIGGER lists_default_area
  BEFORE INSERT OR UPDATE OF area_id, group_id ON list_hub.lists
  FOR EACH ROW
  EXECUTE FUNCTION list_hub.lists_default_area();

-- Households inserted before this trigger (the live project, and this migration's
-- earlier seed) already have a Home area from the INSERT above. Attach any lists
-- that still have a null area_id.
UPDATE list_hub.lists l
   SET area_id = list_hub.home_area(l.group_id)
 WHERE l.area_id IS NULL;

CREATE OR REPLACE FUNCTION list_hub.create_empty_group(p_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_hh uuid;
  v_area uuid;
BEGIN
  INSERT INTO list_hub.groups (name, access_code)
  VALUES (p_name, encode(extensions.gen_random_bytes(6), 'hex'))
  RETURNING id INTO v_hh;
  v_area := list_hub.home_area(v_hh);
  INSERT INTO list_hub.lists (group_id, slug, name, kind, status, area_id) VALUES
    (v_hh, 'list', 'List', 'needs', 'open', v_area),
    (v_hh, 'wish', 'Wishlist', 'wish', 'open', v_area);
  RETURN v_hh;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.create_empty_group(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.unique_list_slug(p_household uuid, p_base text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_base text := list_hub.slugify(p_base);
  v_slug text := v_base;
  v_n int := 2;
BEGIN
  WHILE EXISTS (SELECT 1 FROM list_hub.lists l WHERE l.group_id = p_household AND l.slug = v_slug) LOOP
    v_slug := left(v_base, 44) || '-' || v_n;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_slug;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.unique_list_slug(uuid, text) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- views (append columns only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.lh_lists
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, slug, name, kind, status, notes, finalized_at, created_at, updated_at, area_id
  FROM list_hub.lists;

CREATE OR REPLACE VIEW public.lh_areas
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, name, slug, sort_order, created_at
  FROM list_hub.areas;
GRANT SELECT ON public.lh_areas TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_areas TO service_role;

CREATE OR REPLACE VIEW public.lh_store_aisle_orders
WITH (security_invoker = true) AS
SELECT group_id, group_id AS household_id, store_id, aisles, updated_at, updated_by
  FROM list_hub.store_aisle_orders;
GRANT SELECT ON public.lh_store_aisle_orders TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_store_aisle_orders TO service_role;

CREATE OR REPLACE VIEW public.lh_agent_tokens
WITH (security_invoker = true) AS
SELECT id, group_id, group_id AS household_id, name, token_hash, created_by, created_at, last_used_at, revoked_at, label, capability, list_id
  FROM list_hub.agent_tokens;
REVOKE ALL ON public.lh_agent_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.lh_agent_tokens TO service_role;

-- ---------------------------------------------------------------------------
-- membership RPCs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_my_groups()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_email text := list_hub.normalize_email(auth.jwt() ->> 'email');
  v_active uuid := list_hub.active_group_id();
BEGIN
  IF v_uid IS NULL AND v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.created_at, t.id)
    FROM (
      SELECT h.id, h.name, m.role, m.display_name, m.created_at,
             (h.id = v_active) AS active
        FROM list_hub.members m
        JOIN list_hub.groups h ON h.id = m.group_id
       WHERE (m.user_id = v_uid OR lower(m.email) = v_email)
    ) t
  ), '[]'::json);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_my_groups() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_my_groups() TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_set_active_group(p_group_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_name text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT list_hub.is_any_member(p_group_id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM list_hub.set_user_active_group(v_uid, p_group_id);
  SELECT h.name INTO v_name FROM list_hub.groups h WHERE h.id = p_group_id;
  RETURN json_build_object('ok', true, 'group_id', p_group_id, 'household_id', p_group_id, 'name', v_name);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_active_group(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_active_group(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_create_own_group(p_name text, p_display_name text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_email text := list_hub.normalize_email(auth.jwt() ->> 'email');
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_display text;
  v_hh uuid;
  v_already boolean;
BEGIN
  IF v_uid IS NULL OR v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'group name is required' USING ERRCODE = '22023';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.user_id = v_uid OR lower(m.email) = v_email
  ) INTO v_already;
  IF NOT v_already AND NOT list_hub.self_serve_signup() THEN
    RAISE EXCEPTION 'invite_only: ask someone to invite you, or wait until self-serve signup is on' USING ERRCODE = '42501';
  END IF;
  v_display := coalesce(
    nullif(left(trim(coalesce(p_display_name, '')), 80), ''),
    initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')));
  v_hh := list_hub.create_empty_group(v_name);
  INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
  VALUES (v_hh, v_email, v_display, 'owner', v_uid);
  PERFORM list_hub.set_user_active_group(v_uid, v_hh);
  RETURN json_build_object('ok', true, 'group_id', v_hh, 'household_id', v_hh, 'name', v_name, 'display_name', v_display, 'role', 'owner');
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_own_group(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_own_group(text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- areas + extra lists
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_list_areas()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.sort_order, t.name)
    FROM (
      SELECT a.id, a.name, a.slug, a.sort_order, a.created_at
        FROM list_hub.areas a
       WHERE a.group_id = v_member.group_id
    ) t
  ), '[]'::json);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_list_areas() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_list_areas() TO authenticated;

DROP FUNCTION IF EXISTS public.lh_create_area(text);
CREATE FUNCTION public.lh_create_area(p_name text, p_group_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_slug text;
  v_n int := 2;
  v_count int;
  v_row list_hub.areas;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.areas a WHERE a.group_id = v_member.group_id;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'too_many_areas: this group already has 20 areas' USING ERRCODE = '54000';
  END IF;
  v_slug := list_hub.slugify(v_name);
  WHILE EXISTS (SELECT 1 FROM list_hub.areas a WHERE a.group_id = v_member.group_id AND a.slug = v_slug) LOOP
    v_slug := left(list_hub.slugify(v_name), 44) || '-' || v_n;
    v_n := v_n + 1;
  END LOOP;
  INSERT INTO list_hub.areas (group_id, name, slug, sort_order)
  VALUES (v_member.group_id, v_name, v_slug, v_count)
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'sort_order', v_row.sort_order);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_area(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_area(text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_rename_area(p_id uuid, p_name text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.areas;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.areas a SET name = v_name
   WHERE a.id = p_id AND a.group_id = v_member.group_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_rename_area(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_rename_area(uuid, text) TO authenticated;

DROP FUNCTION IF EXISTS public.lh_create_list(text, text, uuid);
CREATE FUNCTION public.lh_create_list(p_name text, p_kind text DEFAULT 'needs', p_area_id uuid DEFAULT NULL, p_group_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_kind text := lower(trim(coalesce(p_kind, 'needs')));
  v_area uuid;
  v_count int;
  v_row list_hub.lists;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023';
  END IF;
  IF v_kind NOT IN ('needs', 'grocery', 'wish', 'watch', 'other') THEN
    RAISE EXCEPTION 'kind must be needs, wish, or other' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.lists l
   WHERE l.group_id = v_member.group_id AND l.status <> 'archived';
  IF v_count >= 30 THEN
    RAISE EXCEPTION 'too_many_lists: this group already has 30 lists' USING ERRCODE = '54000';
  END IF;
  IF p_area_id IS NOT NULL THEN
    SELECT a.id INTO v_area FROM list_hub.areas a
     WHERE a.id = p_area_id AND a.group_id = v_member.group_id;
    IF v_area IS NULL THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    v_area := list_hub.home_area(v_member.group_id);
  END IF;
  INSERT INTO list_hub.lists (group_id, slug, name, kind, status, area_id)
  VALUES (v_member.group_id, list_hub.unique_list_slug(v_member.group_id, v_name), v_name, v_kind, 'open', v_area)
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
                           'kind', v_row.kind, 'area_id', v_row.area_id, 'status', v_row.status);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_list(text, text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_list(text, text, uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_set_list_area(p_list_id uuid, p_area_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_list list_hub.lists;
  v_area uuid;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT l.* INTO v_list FROM list_hub.lists l
   WHERE l.id = p_list_id AND l.group_id = v_member.group_id;
  IF v_list.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT a.id INTO v_area FROM list_hub.areas a
   WHERE a.id = p_area_id AND a.group_id = v_member.group_id;
  IF v_area IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE list_hub.lists SET area_id = v_area, updated_at = now() WHERE id = v_list.id;
  RETURN json_build_object('ok', true, 'id', v_list.id, 'area_id', v_area);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_list_area(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_list_area(uuid, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- store aisle order RPCs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.normalize_aisles(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $function$
DECLARE
  v jsonb := '[]'::jsonb;
  e text;
  t text;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'array' THEN
    RAISE EXCEPTION 'aisles must be an array of names' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p) > 80 THEN
    RAISE EXCEPTION 'aisles must have 80 names or fewer' USING ERRCODE = '22023';
  END IF;
  FOR e IN SELECT jsonb_array_elements_text(p)
  LOOP
    t := left(trim(coalesce(e, '')), 80);
    IF t <> '' THEN
      v := v || to_jsonb(t);
    END IF;
  END LOOP;
  RETURN v;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.normalize_aisles(jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.lh_store_aisle_order(p_store_id uuid)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_store list_hub.stores;
  v_aisles jsonb;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT s.* INTO v_store FROM list_hub.stores s
   WHERE s.id = p_store_id AND s.group_id = v_member.group_id;
  IF v_store.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT o.aisles INTO v_aisles FROM list_hub.store_aisle_orders o
   WHERE o.group_id = v_member.group_id AND o.store_id = v_store.id;
  RETURN json_build_object('store_id', v_store.id, 'store', v_store.name,
                           'aisles', coalesce(v_aisles, '[]'::jsonb),
                           'custom', v_aisles IS NOT NULL);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_store_aisle_order(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_store_aisle_order(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_set_store_aisle_order(p_store_id uuid, p_aisles jsonb)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_store list_hub.stores;
  v_aisles jsonb;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT s.* INTO v_store FROM list_hub.stores s
   WHERE s.id = p_store_id AND s.group_id = v_member.group_id;
  IF v_store.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  v_aisles := list_hub.normalize_aisles(p_aisles);
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by)
  VALUES (v_member.group_id, v_store.id, v_aisles, now(), v_member.display_name)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN json_build_object('ok', true, 'store_id', v_store.id, 'store', v_store.name, 'aisles', v_aisles);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_store_aisle_order(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_store_aisle_order(uuid, jsonb) TO authenticated;

-- ---------------------------------------------------------------------------
-- admin create household: empty Home area + List + Wishlist; no global already_member
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_admin_create_group(p_name text, p_owner_email text, p_owner_name text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_email text := list_hub.normalize_email(p_owner_email);
  v_hh uuid;
  v_by text;
  v_invite json;
BEGIN
  IF NOT list_hub.is_admin() THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'household name is required' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'a valid owner email is required' USING ERRCODE = '22023';
  END IF;
  v_hh := list_hub.create_empty_group(v_name);
  SELECT m.display_name INTO v_by FROM list_hub.current_member_row() m;
  v_invite := list_hub.issue_invite(v_hh, v_email, p_owner_name, 'owner', auth.uid(), coalesce(v_by, 'Admin'));
  RETURN json_build_object('ok', true, 'group_id', v_hh, 'household_id', v_hh, 'name', v_name, 'invite', v_invite);
END
$function$;

-- ---------------------------------------------------------------------------
-- invites: already_member means already in THIS household
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_create_invite(text, text);
CREATE FUNCTION public.lh_create_invite(p_email text DEFAULT NULL, p_display_name text DEFAULT NULL, p_group_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_email text := list_hub.normalize_email(p_email);
  v_pending int;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_email IS NOT NULL AND v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'that email doesn''t look right' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NOT NULL AND list_hub.email_is_member_of(v_email, v_member.group_id) THEN
    RAISE EXCEPTION 'already_member: that email already belongs to this group' USING ERRCODE = '23505';
  END IF;
  SELECT count(*) INTO v_pending FROM list_hub.group_invites i
   WHERE i.group_id = v_member.group_id AND list_hub.invite_status(i) = 'pending';
  IF v_pending >= 20 THEN
    RAISE EXCEPTION 'too_many_invites: cancel some pending invites first' USING ERRCODE = '54000';
  END IF;
  IF v_email IS NOT NULL THEN
    UPDATE list_hub.group_invites i SET cancelled_at = now(), cancelled_by = auth.uid()
     WHERE i.group_id = v_member.group_id AND i.email = v_email
       AND i.used_at IS NULL AND i.cancelled_at IS NULL;
  END IF;
  RETURN list_hub.issue_invite(v_member.group_id, v_email, p_display_name, 'member',
                               coalesce(v_member.user_id, auth.uid()), v_member.display_name);
END
$function$;

CREATE OR REPLACE FUNCTION public.lh_resend_invite(p_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_old list_hub.group_invites;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_old FROM list_hub.group_invites i
   WHERE i.id = p_id AND i.group_id = v_member.group_id FOR UPDATE;
  IF v_old.id IS NULL OR v_old.used_at IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'error', CASE WHEN v_old.id IS NULL THEN 'not_found' ELSE 'used' END);
  END IF;
  IF v_old.email IS NOT NULL AND list_hub.email_is_member_of(v_old.email, v_member.group_id) THEN
    RETURN json_build_object('ok', false, 'error', 'already_member');
  END IF;
  UPDATE list_hub.group_invites
     SET cancelled_at = coalesce(cancelled_at, now()), cancelled_by = coalesce(cancelled_by, auth.uid())
   WHERE id = v_old.id;
  RETURN (list_hub.issue_invite(v_member.group_id, v_old.email, v_old.display_name, v_old.role,
                                coalesce(v_member.user_id, auth.uid()), v_member.display_name)::jsonb
          || jsonb_build_object('ok', true, 'replaces', v_old.id))::json;
END
$function$;

CREATE OR REPLACE FUNCTION public.lh_accept_invite(p_token text, p_display_name text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_email text := list_hub.normalize_email(auth.jwt() ->> 'email');
  v_inv list_hub.group_invites;
  v_status text;
  v_name text;
  v_display text;
  v_existing list_hub.members;
BEGIN
  IF v_uid IS NULL OR v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR char_length(p_token) < 20 OR char_length(p_token) > 200 THEN
    RETURN json_build_object('ok', false, 'error', 'not_found');
  END IF;
  SELECT * INTO v_inv FROM list_hub.group_invites
   WHERE token_hash = list_hub.agent_token_hash(p_token) FOR UPDATE;
  v_status := list_hub.invite_status(v_inv);
  SELECT h.name INTO v_name FROM list_hub.groups h WHERE h.id = v_inv.group_id;

  SELECT m.* INTO v_existing FROM list_hub.members m
   WHERE m.group_id = v_inv.group_id
     AND (m.user_id = v_uid OR lower(m.email) = v_email)
   LIMIT 1;
  IF v_existing.group_id IS NOT NULL THEN
    PERFORM list_hub.set_user_active_group(v_uid, v_inv.group_id);
    RETURN json_build_object('ok', true, 'already', true, 'group_id', v_inv.group_id, 'household_id', v_inv.group_id, 'group_name', v_name, 'household_name', v_name);
  END IF;

  IF v_status <> 'pending' THEN
    RETURN json_build_object('ok', false, 'error', v_status, 'group_name', v_name, 'household_name', v_name);
  END IF;
  IF v_inv.email IS NOT NULL AND v_inv.email <> v_email THEN
    RETURN json_build_object('ok', false, 'error', 'wrong_email', 'email_hint', list_hub.mask_email(v_inv.email), 'group_name', v_name, 'household_name', v_name);
  END IF;

  v_display := coalesce(
    nullif(left(trim(coalesce(p_display_name, '')), 80), ''),
    v_inv.display_name,
    initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')));
  BEGIN
    INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
    VALUES (v_inv.group_id, v_email, v_display, v_inv.role, v_uid);
  EXCEPTION WHEN unique_violation THEN
    RETURN json_build_object('ok', false, 'error', 'already_member');
  END;
  UPDATE list_hub.group_invites SET used_at = now(), used_by = v_uid, used_by_email = v_email WHERE id = v_inv.id;
  PERFORM list_hub.set_user_active_group(v_uid, v_inv.group_id);
  RETURN json_build_object('ok', true, 'group_id', v_inv.group_id, 'household_id', v_inv.group_id, 'group_name', v_name, 'household_name', v_name,
                           'display_name', v_display, 'role', v_inv.role);
END
$function$;

-- ---------------------------------------------------------------------------
-- lh_auth_hint: can_signup so the app can offer "Start a group"
-- member still means "this email may sign in as a member or invitee"
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_auth_hint(text);
CREATE OR REPLACE FUNCTION public.lh_auth_hint(p_email text, p_invite text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  e text := lower(trim(coalesce(p_email, '')));
  u auth.users;
  v_member boolean;
  v_invited boolean := false;
  v_inv list_hub.group_invites;
BEGIN
  v_member := e <> '' AND EXISTS (SELECT 1 FROM list_hub.members WHERE lower(email) = e);
  IF NOT v_member AND e <> '' THEN
    v_invited := EXISTS (SELECT 1 FROM list_hub.group_invites i WHERE i.email = e AND list_hub.invite_status(i) = 'pending');
    IF NOT v_invited AND p_invite IS NOT NULL AND char_length(p_invite) BETWEEN 20 AND 200 THEN
      SELECT * INTO v_inv FROM list_hub.group_invites WHERE token_hash = list_hub.agent_token_hash(p_invite);
      v_invited := list_hub.invite_status(v_inv) = 'pending' AND (v_inv.email IS NULL OR v_inv.email = e);
    END IF;
  END IF;
  SELECT * INTO u FROM auth.users WHERE lower(email) = e AND deleted_at IS NULL LIMIT 1;
  IF NOT v_member AND NOT v_invited THEN
    RETURN json_build_object('member', false, 'can_signup', list_hub.self_serve_signup(), 'account', u.id IS NOT NULL,
      'password_set', coalesce((u.raw_user_meta_data ->> 'has_password')::boolean, false));
  END IF;
  RETURN json_build_object('member', true, 'invited', v_invited, 'account', u.id IS NOT NULL,
    'password_set', coalesce((u.raw_user_meta_data ->> 'has_password')::boolean, false), 'can_signup', list_hub.self_serve_signup());
END
$function$;
REVOKE ALL ON FUNCTION public.lh_auth_hint(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lh_auth_hint(text, text) TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- lh_bootstrap: optional household; extra groups + areas keys
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_bootstrap();
DROP FUNCTION IF EXISTS public.lh_bootstrap(uuid);
CREATE FUNCTION public.lh_bootstrap(p_group_id uuid DEFAULT NULL, p_household_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  m list_hub.members;
  hh uuid;
  v_uid uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  p_group_id := coalesce(p_group_id, p_household_id);
  if p_group_id is not null then
    if v_uid is null or not list_hub.is_any_member(p_group_id) then
      raise exception 'not_allowed' using errcode = '42501';
    end if;
    perform list_hub.set_user_active_group(v_uid, p_group_id);
  end if;
  hh := list_hub.active_group_id();
  select * into m from list_hub.members x
    where x.group_id is not distinct from hh
      and (x.user_id = v_uid or lower(x.email) = v_email)
    order by (x.user_id is not distinct from v_uid) desc, x.created_at
    limit 1;
  if m.group_id is null then return json_build_object('member', null); end if;
  hh := m.group_id;
  if v_uid is not null then
    perform list_hub.set_user_active_group(v_uid, hh);
  end if;
  return json_build_object(
    'member', json_build_object('group_id', m.group_id, 'household_id', m.group_id, 'email', m.email, 'display_name', m.display_name, 'role', m.role, 'user_id', m.user_id),
    'group', (select json_build_object('id', h.id, 'name', h.name) from list_hub.groups h where h.id = hh),
    'household', (select json_build_object('id', h.id, 'name', h.name) from list_hub.groups h where h.id = hh),
    'groups', coalesce((
      select json_agg(row_to_json(t) order by t.created_at, t.id)
      from (
        select h.id, h.name, mem.role, mem.created_at, (h.id = hh) as active
          from list_hub.members mem
          join list_hub.groups h on h.id = mem.group_id
         where mem.user_id = v_uid or lower(mem.email) = v_email
      ) t
    ), '[]'::json),
    'households', coalesce((
      select json_agg(row_to_json(t) order by t.created_at, t.id)
      from (
        select h.id, h.name, mem.role, mem.created_at, (h.id = hh) as active
          from list_hub.members mem
          join list_hub.groups h on h.id = mem.group_id
         where mem.user_id = v_uid or lower(mem.email) = v_email
      ) t
    ), '[]'::json),
    'areas', coalesce((select json_agg(a order by a.sort_order, a.name) from (
        select id, name, slug, sort_order from list_hub.areas where group_id = hh
      ) a), '[]'),
    'stores', coalesce((select json_agg(s order by s.sort_order, s.name) from (select id, slug, name, kind, sort_order, app_hint from list_hub.stores where group_id = hh and active) s), '[]'),
    'lists', coalesce((select json_agg(l) from (select id, slug, name, kind, status, area_id from list_hub.lists where group_id = hh and status <> 'archived') l), '[]'),
    'items', coalesce((select json_agg(i order by i.created_at) from (
        select it.id, it.list_id, it.name, it.qty, it.notes, it.preferred_store_id, it.status, it.discreet, it.created_by, it.created_at,
               it.category, it.category_source, it.barcode, it.subsection
        from list_hub.items it join list_hub.lists l on l.id = it.list_id
        where l.group_id = hh and l.status <> 'archived' and it.status in ('needed','have','checked')) i), '[]'),
    'history', coalesce((select json_agg(h) from (
        select min(it.name) as name, lower(trim(it.name)) as name_key, max(it.qty) as qty, (array_agg(it.preferred_store_id order by it.created_at desc) filter (where it.preferred_store_id is not null))[1] as preferred_store_id,
               (array_agg(it.category order by it.created_at desc) filter (where it.category is not null))[1] as category,
               (array_agg(it.subsection order by it.created_at desc) filter (where it.subsection is not null))[1] as subsection,
               count(*) as count, max(it.created_at) as last_at
        from list_hub.items it join list_hub.lists l on l.id = it.list_id
        where l.group_id = hh group by lower(trim(it.name)) order by count(*) desc, max(it.created_at) desc limit 400) h), '[]'),
    'prefs', coalesce((select json_agg(p) from (select name_key, preferred_store_id, use_count, last_used_at from list_hub.item_prefs where group_id = hh) p), '[]'),
    'cats', coalesce((select json_object_agg(name_key, category) from list_hub.category_cache where group_id = hh), '{}'),
    'subcats', coalesce((select json_object_agg(name_key, subsection) from list_hub.category_cache where group_id = hh and subsection is not null and subsection <> ''), '{}'),
    'trips', coalesce((select json_agg(t order by t.created_at desc) from (
        select tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.export_target, tr.export_status,
               coalesce((select json_agg(ti order by ti.sort_order, ti.created_at) from (select id, item_id, name, qty, category, subsection, checked, sort_order, created_at from list_hub.trip_items where trip_id = tr.id) ti), '[]') as items
        from list_hub.trips tr where tr.group_id = hh and tr.status = 'active') t), '[]'),
    'aisle_orders', coalesce((
      select json_object_agg(store_id::text, aisles)
        from list_hub.store_aisle_orders
       where group_id = hh
    ), '{}'::json)
  );
end
$function$;
REVOKE ALL ON FUNCTION public.lh_bootstrap(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_bootstrap(uuid, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- agent tokens: optional capability + list_id; old one-arg call still works
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_create_agent_token(text);
DROP FUNCTION IF EXISTS public.lh_create_agent_token(text, text, uuid);
CREATE FUNCTION public.lh_create_agent_token(name text, p_capability text DEFAULT 'write', p_list_id uuid DEFAULT NULL, p_group_id uuid DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(name, '')), 80);
  v_cap text := lower(trim(coalesce(p_capability, 'write')));
  v_list uuid;
  v_raw text;
  v_token text;
  v_hash text;
  v_row list_hub.agent_tokens;
  v_count int;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'name is required' USING ERRCODE = '22023';
  END IF;
  IF v_cap NOT IN ('read', 'write') THEN
    RAISE EXCEPTION 'capability must be read or write' USING ERRCODE = '22023';
  END IF;
  IF p_list_id IS NOT NULL THEN
    SELECT l.id INTO v_list FROM list_hub.lists l
     WHERE l.id = p_list_id AND l.group_id = v_member.group_id AND l.status <> 'archived';
    IF v_list IS NULL THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.agent_tokens t
   WHERE t.group_id = v_member.group_id AND t.revoked_at IS NULL;
  IF v_count >= 40 THEN
    RAISE EXCEPTION 'too_many_tokens: this group already has 40 active tokens' USING ERRCODE = '54000';
  END IF;

  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lh_' || v_raw;
  v_hash := list_hub.agent_token_hash(v_token);

  INSERT INTO list_hub.agent_tokens (group_id, name, label, token_hash, created_by, capability, list_id)
  VALUES (v_member.group_id, v_name, v_name, v_hash, coalesce(v_member.display_name, v_member.email, 'member'), v_cap, v_list)
  RETURNING * INTO v_row;

  RETURN json_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'label', v_row.label,
    'token', v_token,
    'capability', v_row.capability,
    'list_id', v_row.list_id,
    'created_at', v_row.created_at,
    'created_by', v_row.created_by
  );
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_agent_token(text, text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_agent_token(text, text, uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_list_agent_tokens()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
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
             tok.list_id, l.name AS list_name
        FROM list_hub.agent_tokens tok
        LEFT JOIN list_hub.lists l ON l.id = tok.list_id
       WHERE tok.group_id = v_member.group_id
         AND tok.revoked_at IS NULL
    ) t
  ), '[]'::json);
END
$function$;

CREATE OR REPLACE FUNCTION public.lh_agent_remove_item(p_item_id uuid, p_token_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_token list_hub.agent_tokens;
  v_item list_hub.items;
  v_hh uuid;
BEGIN
  IF NOT list_hub.actor_is_service_role() THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_token FROM list_hub.agent_tokens WHERE id = p_token_id AND revoked_at IS NULL;
  IF v_token.id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF coalesce(v_token.capability, 'write') <> 'write' THEN
    RETURN json_build_object('ok', false, 'error', 'forbidden');
  END IF;
  SELECT it.* INTO v_item FROM list_hub.items it WHERE it.id = p_item_id;
  SELECT l.group_id INTO v_hh FROM list_hub.lists l WHERE l.id = v_item.list_id;
  IF v_item.id IS NULL OR v_hh IS DISTINCT FROM v_token.group_id THEN
    RETURN json_build_object('ok', false, 'error', 'not_found');
  END IF;
  IF v_token.list_id IS NOT NULL AND v_item.list_id IS DISTINCT FROM v_token.list_id THEN
    RETURN json_build_object('ok', false, 'error', 'not_found');
  END IF;
  PERFORM set_config('list_hub.actor_token_id', v_token.id::text, true);
  DELETE FROM list_hub.items WHERE id = v_item.id;
  PERFORM set_config('list_hub.actor_token_id', '', true);
  RETURN json_build_object('ok', true, 'id', v_item.id, 'name', v_item.name, 'removed', 'deleted',
                           'removed_by', coalesce(nullif(trim(v_token.label), ''), v_token.name));
END
$function$;
REVOKE ALL ON FUNCTION public.lh_agent_remove_item(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lh_agent_remove_item(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.lh_create_invite(text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_invite(text, text, uuid) TO authenticated;


-- ---------------------------------------------------------------------------
-- Deprecated household-named RPCs (aliases). Same signatures where possible.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_create_own_household(p_name text, p_display_name text DEFAULT NULL)
RETURNS json LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT public.lh_create_own_group(p_name, p_display_name);
$function$;
REVOKE ALL ON FUNCTION public.lh_create_own_household(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_own_household(text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_set_active_household(p_household_id uuid)
RETURNS json LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT public.lh_set_active_group(p_household_id);
$function$;
REVOKE ALL ON FUNCTION public.lh_set_active_household(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_active_household(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_my_households()
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT public.lh_my_groups();
$function$;
REVOKE ALL ON FUNCTION public.lh_my_households() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_my_households() TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_admin_create_household(p_name text, p_owner_email text, p_owner_name text DEFAULT NULL)
RETURNS json LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT public.lh_admin_create_group(p_name, p_owner_email, p_owner_name);
$function$;
REVOKE ALL ON FUNCTION public.lh_admin_create_household(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_admin_create_household(text, text, text) TO authenticated;


-- ---------------------------------------------------------------------------
-- Kroger aisle setting: locationId per group. No aisle rows are stored.
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.groups ADD COLUMN IF NOT EXISTS kroger_location_id text;
COMMENT ON COLUMN list_hub.groups.kroger_location_id IS
  'Kroger Products API locationId. Null means aisle info is not set up. Aisle data is fetched at request time and is not stored.';

CREATE OR REPLACE VIEW public.lh_groups
WITH (security_invoker = true) AS
SELECT id, name, access_code, created_at, kroger_location_id FROM list_hub.groups;
GRANT SELECT ON public.lh_groups TO authenticated, service_role;
GRANT SELECT, UPDATE ON public.lh_groups TO service_role;

CREATE OR REPLACE VIEW public.lh_households
WITH (security_invoker = true) AS
SELECT id, name, access_code, created_at, kroger_location_id FROM list_hub.groups;
GRANT SELECT ON public.lh_households TO authenticated, service_role;
GRANT SELECT, UPDATE ON public.lh_households TO service_role;

DROP VIEW IF EXISTS list_hub.households CASCADE;
CREATE VIEW list_hub.households AS
  SELECT id, name, access_code, created_at, kroger_location_id FROM list_hub.groups;
GRANT SELECT ON list_hub.households TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.households TO service_role;

CREATE OR REPLACE FUNCTION public.lh_set_kroger_location(
  p_location_id text DEFAULT NULL,
  p_group_id uuid DEFAULT NULL,
  p_household_id uuid DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_loc text := nullif(left(trim(coalesce(p_location_id, '')), 32), '');
  v_hh uuid := coalesce(p_group_id, p_household_id);
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(v_hh);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_member.role IS DISTINCT FROM 'owner' AND NOT coalesce(list_hub.is_admin(), false) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_loc IS NOT NULL AND v_loc !~ '^[A-Za-z0-9_-]{4,32}$' THEN
    RAISE EXCEPTION 'bad_location' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.groups SET kroger_location_id = v_loc WHERE id = v_member.group_id;
  RETURN json_build_object(
    'ok', true,
    'group_id', v_member.group_id,
    'household_id', v_member.group_id,
    'enabled', v_loc IS NOT NULL,
    'location_id', v_loc
  );
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_kroger_location(text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_kroger_location(text, uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_kroger_aisles(
  p_group_id uuid DEFAULT NULL,
  p_household_id uuid DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_member list_hub.members;
  v_loc text;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(coalesce(p_group_id, p_household_id));
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT g.kroger_location_id INTO v_loc FROM list_hub.groups g WHERE g.id = v_member.group_id;
  RETURN json_build_object(
    'enabled', v_loc IS NOT NULL,
    'location_id', v_loc,
    'group_id', v_member.group_id,
    'household_id', v_member.group_id
  );
END
$function$;
REVOKE ALL ON FUNCTION public.lh_kroger_aisles(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_kroger_aisles(uuid, uuid) TO authenticated, service_role;

-- Dual-key public views are not auto-updatable (group_id appears twice). INSTEAD OF
-- keeps lh-categorize and similar writers working with household_id or group_id.
CREATE OR REPLACE FUNCTION list_hub.category_cache_view_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.category_cache
     WHERE group_id = coalesce(OLD.group_id, OLD.household_id) AND name_key = OLD.name_key;
    RETURN OLD;
  END IF;
  INSERT INTO list_hub.category_cache (group_id, name_key, category, source, updated_at, subsection)
  VALUES (
    coalesce(NEW.group_id, NEW.household_id),
    NEW.name_key,
    NEW.category,
    coalesce(NEW.source, 'user'),
    coalesce(NEW.updated_at, now()),
    NEW.subsection
  )
  ON CONFLICT (group_id, name_key) DO UPDATE
    SET category = EXCLUDED.category,
        source = EXCLUDED.source,
        updated_at = EXCLUDED.updated_at,
        subsection = COALESCE(EXCLUDED.subsection, list_hub.category_cache.subsection);
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS lh_category_cache_write ON public.lh_category_cache;
CREATE TRIGGER lh_category_cache_write
INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_category_cache
FOR EACH ROW EXECUTE FUNCTION list_hub.category_cache_view_write();

-- Dual-key public views are not auto-updatable. INSTEAD OF keeps the app and
-- Shopping Buddy writing with group_id or the deprecated household_id alias.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_stores, public.lh_item_prefs,
  public.lh_category_cache, public.lh_finds, public.lh_find_requests,
  public.lh_purchases, public.lh_trips, public.lh_trip_items
  TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_lists TO authenticated, service_role;
GRANT SELECT, UPDATE ON list_hub.groups TO service_role;

CREATE OR REPLACE FUNCTION list_hub.gid_of(p_group uuid, p_household uuid)
RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(p_group, p_household) $$;

CREATE OR REPLACE FUNCTION list_hub.stores_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.stores WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.stores (id, slug, name, kind, sort_order, active, group_id, app_hint)
    VALUES (coalesce(NEW.id, gen_random_uuid()), NEW.slug, NEW.name, NEW.kind,
            coalesce(NEW.sort_order, 0), coalesce(NEW.active, true), v_gid, NEW.app_hint)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.stores SET
    slug = NEW.slug, name = NEW.name, kind = NEW.kind,
    sort_order = NEW.sort_order, active = NEW.active,
    group_id = v_gid, app_hint = NEW.app_hint
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_stores_write ON public.lh_stores;
CREATE TRIGGER lh_stores_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_stores
FOR EACH ROW EXECUTE FUNCTION list_hub.stores_view_write();

CREATE OR REPLACE FUNCTION list_hub.item_prefs_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.item_prefs
     WHERE group_id = list_hub.gid_of(OLD.group_id, OLD.household_id) AND name_key = OLD.name_key;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  INSERT INTO list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at)
  VALUES (v_gid, NEW.name_key, NEW.preferred_store_id, coalesce(NEW.use_count, 1), coalesce(NEW.last_used_at, now()))
  ON CONFLICT (group_id, name_key) DO UPDATE SET
    preferred_store_id = EXCLUDED.preferred_store_id,
    use_count = EXCLUDED.use_count,
    last_used_at = EXCLUDED.last_used_at;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_item_prefs_write ON public.lh_item_prefs;
CREATE TRIGGER lh_item_prefs_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_item_prefs
FOR EACH ROW EXECUTE FUNCTION list_hub.item_prefs_view_write();

CREATE OR REPLACE FUNCTION list_hub.finds_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.finds WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.finds (
      id, item_id, group_id, title, price, source, url, condition, notes,
      found_at, found_by, found_by_kind, found_by_user_id, created_at)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), NEW.item_id, v_gid, NEW.title, NEW.price,
      NEW.source, NEW.url, NEW.condition, NEW.notes, coalesce(NEW.found_at, now()),
      coalesce(NEW.found_by, 'unknown'), coalesce(NEW.found_by_kind, 'unknown'),
      NEW.found_by_user_id, coalesce(NEW.created_at, now()))
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.finds SET
    item_id = NEW.item_id, group_id = v_gid, title = NEW.title, price = NEW.price,
    source = NEW.source, url = NEW.url, condition = NEW.condition, notes = NEW.notes,
    found_at = NEW.found_at, found_by = NEW.found_by, found_by_kind = NEW.found_by_kind,
    found_by_user_id = NEW.found_by_user_id
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_finds_write ON public.lh_finds;
CREATE TRIGGER lh_finds_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_finds
FOR EACH ROW EXECUTE FUNCTION list_hub.finds_view_write();

CREATE OR REPLACE FUNCTION list_hub.find_requests_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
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
      last_summary, created_at, updated_at)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.item_id,
      coalesce(NEW.requested_by, 'unknown'), NEW.requested_by_user_id, NEW.frequency,
      NEW.max_price, NEW.condition_pref, NEW.notes, coalesce(NEW.status, 'pending'),
      NEW.last_run_at, NEW.next_run_at, NEW.last_summary,
      coalesce(NEW.created_at, now()), coalesce(NEW.updated_at, now()))
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.find_requests SET
    group_id = v_gid, item_id = NEW.item_id, requested_by = NEW.requested_by,
    requested_by_user_id = NEW.requested_by_user_id, frequency = NEW.frequency,
    max_price = NEW.max_price, condition_pref = NEW.condition_pref, notes = NEW.notes,
    status = NEW.status, last_run_at = NEW.last_run_at, next_run_at = NEW.next_run_at,
    last_summary = NEW.last_summary, updated_at = coalesce(NEW.updated_at, now())
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_find_requests_write ON public.lh_find_requests;
CREATE TRIGGER lh_find_requests_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_find_requests
FOR EACH ROW EXECUTE FUNCTION list_hub.find_requests_view_write();

CREATE OR REPLACE FUNCTION list_hub.purchases_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.purchases WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.purchases (
      id, group_id, name, name_key, purchased_at, source, store_id, store_name,
      qty, category, subsection, item_id, trip_id, external_ref, created_by, created_at)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.name, NEW.name_key,
      coalesce(NEW.purchased_at, now()), coalesce(NEW.source, 'checkoff'),
      NEW.store_id, NEW.store_name, NEW.qty, NEW.category, NEW.subsection,
      NEW.item_id, NEW.trip_id, NEW.external_ref, NEW.created_by, coalesce(NEW.created_at, now()))
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.purchases SET
    group_id = v_gid, name = NEW.name, name_key = NEW.name_key,
    purchased_at = NEW.purchased_at, source = NEW.source, store_id = NEW.store_id,
    store_name = NEW.store_name, qty = NEW.qty, category = NEW.category,
    subsection = NEW.subsection, item_id = NEW.item_id, trip_id = NEW.trip_id,
    external_ref = NEW.external_ref, created_by = NEW.created_by
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_purchases_write ON public.lh_purchases;
CREATE TRIGGER lh_purchases_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_purchases
FOR EACH ROW EXECUTE FUNCTION list_hub.purchases_view_write();

CREATE OR REPLACE FUNCTION list_hub.trips_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.trips WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.trips (
      id, group_id, store_id, store_name, status, created_by, created_at,
      completed_at, export_target, export_status, export_payload, notes)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.store_id, NEW.store_name,
      coalesce(NEW.status, 'active'), NEW.created_by, coalesce(NEW.created_at, now()),
      NEW.completed_at, NEW.export_target, NEW.export_status, NEW.export_payload, NEW.notes)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.trips SET
    group_id = v_gid, store_id = NEW.store_id, store_name = NEW.store_name,
    status = NEW.status, created_by = NEW.created_by, completed_at = NEW.completed_at,
    export_target = NEW.export_target, export_status = NEW.export_status,
    export_payload = NEW.export_payload, notes = NEW.notes
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_trips_write ON public.lh_trips;
CREATE TRIGGER lh_trips_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_trips
FOR EACH ROW EXECUTE FUNCTION list_hub.trips_view_write();

CREATE OR REPLACE FUNCTION list_hub.trip_items_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.trip_items WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.trip_items (
      id, trip_id, group_id, item_id, name, qty, category, checked, checked_at,
      sort_order, created_at, subsection)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), NEW.trip_id, v_gid, NEW.item_id, NEW.name,
      NEW.qty, NEW.category, coalesce(NEW.checked, false), NEW.checked_at,
      coalesce(NEW.sort_order, 0), coalesce(NEW.created_at, now()), NEW.subsection)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.trip_items SET
    trip_id = NEW.trip_id, group_id = v_gid, item_id = NEW.item_id, name = NEW.name,
    qty = NEW.qty, category = NEW.category, checked = NEW.checked,
    checked_at = NEW.checked_at, sort_order = NEW.sort_order, subsection = NEW.subsection
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_trip_items_write ON public.lh_trip_items;
CREATE TRIGGER lh_trip_items_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_trip_items
FOR EACH ROW EXECUTE FUNCTION list_hub.trip_items_view_write();

CREATE OR REPLACE FUNCTION list_hub.lists_view_write()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.lists WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.lists (
      id, group_id, slug, name, kind, status, notes, finalized_at, created_at, updated_at, area_id)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.slug, NEW.name, NEW.kind,
      coalesce(NEW.status, 'open'), NEW.notes, NEW.finalized_at,
      coalesce(NEW.created_at, now()), coalesce(NEW.updated_at, now()), NEW.area_id)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.lists SET
    group_id = v_gid, slug = NEW.slug, name = NEW.name, kind = NEW.kind,
    status = NEW.status, notes = NEW.notes, finalized_at = NEW.finalized_at,
    updated_at = coalesce(NEW.updated_at, now()), area_id = NEW.area_id
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END $function$;
DROP TRIGGER IF EXISTS lh_lists_write ON public.lh_lists;
CREATE TRIGGER lh_lists_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.lh_lists
FOR EACH ROW EXECUTE FUNCTION list_hub.lists_view_write();

-- Invite rows stay RPC-only (same as the original household_invites revoke).
REVOKE ALL ON list_hub.group_invites FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.group_invites TO service_role;
REVOKE ALL ON list_hub.household_invites FROM PUBLIC, anon, authenticated;
GRANT SELECT ON list_hub.household_invites TO service_role;

CREATE OR REPLACE FUNCTION public.lh_invite_preview(p_token text)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_inv list_hub.group_invites;
  v_name text;
BEGIN
  IF p_token IS NULL OR char_length(p_token) < 20 OR char_length(p_token) > 200 THEN
    RETURN json_build_object('status', 'not_found');
  END IF;
  SELECT * INTO v_inv FROM list_hub.group_invites WHERE token_hash = list_hub.agent_token_hash(p_token);
  IF v_inv.id IS NULL THEN
    RETURN json_build_object('status', 'not_found');
  END IF;
  SELECT h.name INTO v_name FROM list_hub.groups h WHERE h.id = v_inv.group_id;
  RETURN json_build_object(
    'status', list_hub.invite_status(v_inv),
    'group_name', v_name,
    'household_name', v_name,
    'invited_by', v_inv.created_by_name,
    'role', v_inv.role,
    'email_hint', list_hub.mask_email(v_inv.email),
    'email_required', v_inv.email IS NOT NULL,
    'expires_at', v_inv.expires_at);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_invite_preview(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lh_invite_preview(text) TO anon, authenticated, service_role;

