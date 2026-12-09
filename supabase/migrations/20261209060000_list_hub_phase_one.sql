-- List Hub phase one: self-serve signup, several households per person,
-- list areas, store aisle order, scoped agent tokens.
--
-- Additive. Scope: list_hub plus public lh_* wrappers/views. Does not touch
-- Auth settings, the Site URL, tattoo-shop tables, or any non-List-Hub table.
--
-- Back-compat:
--   * Existing households, members, lists, items, stores, and lh_ tokens keep
--     working. Existing tokens stay household-wide write (the house portal
--     token included).
--   * lh_bootstrap still returns member, household, stores, lists, items, and
--     the rest of its old keys. New keys (households, areas) are extra.
--   * lh_create_agent_token(name) still works; capability and list_id are
--     optional. lh_auth_hint still answers a one-argument call.
--   * RLS on list_hub rows is the signed-in user's *active* household, so the
--     current one-household app keeps seeing one household at a time.
--
-- Later MCP/OAuth can mint rows in list_hub.agent_tokens with the same
-- capability + list_id shape (read vs write, household vs one list).
--
-- Do NOT apply this to the live project from this PR. Review first.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- several households per person
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS list_hub.members_one_household_email_uq;
DROP INDEX IF EXISTS list_hub.members_one_household_user_uq;
CREATE UNIQUE INDEX IF NOT EXISTS members_household_user_uq
  ON list_hub.members (household_id, user_id)
  WHERE user_id IS NOT NULL;
COMMENT ON INDEX list_hub.members_household_user_uq IS
  'A person may belong to several households, but only once per household.';

-- ---------------------------------------------------------------------------
-- user_state: which household the signed-in user is currently looking at
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.user_state (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  active_household_id uuid REFERENCES list_hub.households(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE list_hub.user_state IS
  'Active household for a signed-in user. RPC only; clients have no grants.';
ALTER TABLE list_hub.user_state ENABLE ROW LEVEL SECURITY; -- no policies on purpose
REVOKE ALL ON list_hub.user_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.user_state TO service_role;

-- ---------------------------------------------------------------------------
-- areas: group lists by area of life (Home, Work, Just us, ...)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS list_hub.areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL REFERENCES list_hub.households(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT areas_name_check CHECK (char_length(trim(name)) >= 1 AND char_length(name) <= 80),
  CONSTRAINT areas_slug_check CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) <= 48)
);
CREATE UNIQUE INDEX IF NOT EXISTS areas_household_slug_uq ON list_hub.areas (household_id, slug);
CREATE INDEX IF NOT EXISTS areas_household_idx ON list_hub.areas (household_id, sort_order, name);
COMMENT ON TABLE list_hub.areas IS
  'Groups lists inside a household by area of life (Home, Work, a two-person list).';
ALTER TABLE list_hub.areas ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS areas_member ON list_hub.areas;
CREATE POLICY areas_member ON list_hub.areas
  FOR ALL TO authenticated
  USING (list_hub.is_member(household_id))
  WITH CHECK (list_hub.is_member(household_id));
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
  household_id uuid NOT NULL REFERENCES list_hub.households(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES list_hub.stores(id) ON DELETE CASCADE,
  aisles jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (household_id, store_id),
  CONSTRAINT store_aisle_orders_aisles_check CHECK (jsonb_typeof(aisles) = 'array')
);
COMMENT ON TABLE list_hub.store_aisle_orders IS
  'Household walk order at a store. Array of aisle names (Produce, Dairy & Eggs, ...). Used as the store-list order when set; otherwise the app default section/subsection order.';
ALTER TABLE list_hub.store_aisle_orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS store_aisle_orders_member ON list_hub.store_aisle_orders;
CREATE POLICY store_aisle_orders_member ON list_hub.store_aisle_orders
  FOR ALL TO authenticated
  USING (list_hub.is_member(household_id))
  WITH CHECK (list_hub.is_member(household_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.store_aisle_orders TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- agent token scope: read vs write, household vs one list
-- Existing rows: capability write, list_id null (full household access).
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
  'When set, the token may only see and change this list. Null = every list in the household.';

-- ---------------------------------------------------------------------------
-- seed a Home area on every existing household and attach existing lists
-- ---------------------------------------------------------------------------
INSERT INTO list_hub.areas (household_id, name, slug, sort_order)
SELECT h.id, 'Home', 'home', 0
  FROM list_hub.households h
 WHERE NOT EXISTS (SELECT 1 FROM list_hub.areas a WHERE a.household_id = h.id AND a.slug = 'home');
UPDATE list_hub.lists l
   SET area_id = a.id
  FROM list_hub.areas a
 WHERE a.household_id = l.household_id AND a.slug = 'home' AND l.area_id IS NULL;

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

CREATE OR REPLACE FUNCTION list_hub.is_any_member(p_household uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.household_id = p_household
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
     WHERE m.household_id = p_household
       AND lower(m.email) = list_hub.normalize_email(p_email)
  );
$function$;
REVOKE ALL ON FUNCTION list_hub.email_is_member_of(text, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.active_household_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT COALESCE(
    (
      SELECT us.active_household_id
        FROM list_hub.user_state us
       WHERE us.user_id = auth.uid()
         AND us.active_household_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM list_hub.members m
            WHERE m.household_id = us.active_household_id
              AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
         )
    ),
    (
      SELECT m.household_id
        FROM list_hub.members m
       WHERE m.user_id = auth.uid()
          OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
       ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at, m.household_id
       LIMIT 1
    )
  );
$function$;
REVOKE ALL ON FUNCTION list_hub.active_household_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION list_hub.active_household_id() TO authenticated, service_role;

-- RLS helper: member of THIS household, and it is the active one.
-- Single-household users (Chris, Ellen today) keep seeing exactly their household.
-- Multi-household users see one household at a time; switch with lh_set_active_household.
CREATE OR REPLACE FUNCTION list_hub.is_member(p_household uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT p_household IS NOT NULL
     AND p_household = list_hub.active_household_id()
     AND EXISTS (
       SELECT 1 FROM list_hub.members m
        WHERE m.household_id = p_household
          AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
     );
$function$;

CREATE OR REPLACE FUNCTION list_hub.set_user_active_household(p_user uuid, p_household uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_user IS NULL OR p_household IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO list_hub.user_state (user_id, active_household_id, updated_at)
  VALUES (p_user, p_household, now())
  ON CONFLICT (user_id) DO UPDATE
    SET active_household_id = EXCLUDED.active_household_id, updated_at = now();
END
$function$;
REVOKE ALL ON FUNCTION list_hub.set_user_active_household(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.current_member_row()
RETURNS list_hub.members
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
  SELECT m.*
    FROM list_hub.members m
   WHERE m.household_id = list_hub.active_household_id()
     AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
   ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at
   LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION list_hub.home_area(p_household uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  SELECT a.id INTO v_id FROM list_hub.areas a WHERE a.household_id = p_household AND a.slug = 'home';
  IF v_id IS NULL THEN
    INSERT INTO list_hub.areas (household_id, name, slug, sort_order)
    VALUES (p_household, 'Home', 'home', 0)
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.home_area(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION list_hub.households_ensure_home_area()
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
DROP TRIGGER IF EXISTS households_home_area ON list_hub.households;
CREATE TRIGGER households_home_area
  AFTER INSERT ON list_hub.households
  FOR EACH ROW
  EXECUTE FUNCTION list_hub.households_ensure_home_area();

CREATE OR REPLACE FUNCTION list_hub.lists_default_area()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.area_id IS NULL THEN
    NEW.area_id := list_hub.home_area(NEW.household_id);
  END IF;
  RETURN NEW;
END
$function$;
DROP TRIGGER IF EXISTS lists_default_area ON list_hub.lists;
CREATE TRIGGER lists_default_area
  BEFORE INSERT OR UPDATE OF area_id, household_id ON list_hub.lists
  FOR EACH ROW
  EXECUTE FUNCTION list_hub.lists_default_area();

-- Households inserted before this trigger (the live project, and this migration's
-- earlier seed) already have a Home area from the INSERT above. Attach any lists
-- that still have a null area_id.
UPDATE list_hub.lists l
   SET area_id = list_hub.home_area(l.household_id)
 WHERE l.area_id IS NULL;

CREATE OR REPLACE FUNCTION list_hub.create_empty_household(p_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_hh uuid;
  v_area uuid;
BEGIN
  INSERT INTO list_hub.households (name, access_code)
  VALUES (p_name, encode(extensions.gen_random_bytes(6), 'hex'))
  RETURNING id INTO v_hh;
  v_area := list_hub.home_area(v_hh);
  INSERT INTO list_hub.lists (household_id, slug, name, kind, status, area_id) VALUES
    (v_hh, 'list', 'List', 'needs', 'open', v_area),
    (v_hh, 'wish', 'Wishlist', 'wish', 'open', v_area);
  RETURN v_hh;
END
$function$;
REVOKE ALL ON FUNCTION list_hub.create_empty_household(text) FROM PUBLIC, anon, authenticated;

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
  WHILE EXISTS (SELECT 1 FROM list_hub.lists l WHERE l.household_id = p_household AND l.slug = v_slug) LOOP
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
SELECT id, household_id, slug, name, kind, status, notes, finalized_at, created_at, updated_at, area_id
  FROM list_hub.lists;

CREATE OR REPLACE VIEW public.lh_areas
WITH (security_invoker = true) AS
SELECT id, household_id, name, slug, sort_order, created_at
  FROM list_hub.areas;
GRANT SELECT ON public.lh_areas TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_areas TO service_role;

CREATE OR REPLACE VIEW public.lh_store_aisle_orders
WITH (security_invoker = true) AS
SELECT household_id, store_id, aisles, updated_at, updated_by
  FROM list_hub.store_aisle_orders;
GRANT SELECT ON public.lh_store_aisle_orders TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lh_store_aisle_orders TO service_role;

CREATE OR REPLACE VIEW public.lh_agent_tokens
WITH (security_invoker = true) AS
SELECT id, household_id, name, token_hash, created_by, created_at, last_used_at, revoked_at, label, capability, list_id
  FROM list_hub.agent_tokens;
REVOKE ALL ON public.lh_agent_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.lh_agent_tokens TO service_role;

-- ---------------------------------------------------------------------------
-- membership RPCs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_my_households()
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_email text := list_hub.normalize_email(auth.jwt() ->> 'email');
  v_active uuid := list_hub.active_household_id();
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
        JOIN list_hub.households h ON h.id = m.household_id
       WHERE (m.user_id = v_uid OR lower(m.email) = v_email)
    ) t
  ), '[]'::json);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_my_households() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_my_households() TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_set_active_household(p_household_id uuid)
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
  IF NOT list_hub.is_any_member(p_household_id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM list_hub.set_user_active_household(v_uid, p_household_id);
  SELECT h.name INTO v_name FROM list_hub.households h WHERE h.id = p_household_id;
  RETURN json_build_object('ok', true, 'household_id', p_household_id, 'name', v_name);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_active_household(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_active_household(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_create_own_household(p_name text, p_display_name text DEFAULT NULL)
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
  v_owned int;
  v_member int;
BEGIN
  IF v_uid IS NULL OR v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'household name is required' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_member FROM list_hub.members m
   WHERE m.user_id = v_uid OR lower(m.email) = v_email;
  IF v_member >= 20 THEN
    RAISE EXCEPTION 'too_many_households: you already belong to 20 households' USING ERRCODE = '54000';
  END IF;
  SELECT count(*) INTO v_owned FROM list_hub.members m
   WHERE (m.user_id = v_uid OR lower(m.email) = v_email) AND m.role = 'owner';
  IF v_owned >= 10 THEN
    RAISE EXCEPTION 'too_many_households: you already own 10 households' USING ERRCODE = '54000';
  END IF;
  v_display := coalesce(
    nullif(left(trim(coalesce(p_display_name, '')), 80), ''),
    initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')));
  v_hh := list_hub.create_empty_household(v_name);
  INSERT INTO list_hub.members (household_id, email, display_name, role, user_id)
  VALUES (v_hh, v_email, v_display, 'owner', v_uid);
  PERFORM list_hub.set_user_active_household(v_uid, v_hh);
  RETURN json_build_object('ok', true, 'household_id', v_hh, 'name', v_name, 'display_name', v_display, 'role', 'owner');
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_own_household(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_own_household(text, text) TO authenticated;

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
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.sort_order, t.name)
    FROM (
      SELECT a.id, a.name, a.slug, a.sort_order, a.created_at
        FROM list_hub.areas a
       WHERE a.household_id = v_member.household_id
    ) t
  ), '[]'::json);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_list_areas() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_list_areas() TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_create_area(p_name text)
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
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.areas a WHERE a.household_id = v_member.household_id;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'too_many_areas: this household already has 20 areas' USING ERRCODE = '54000';
  END IF;
  v_slug := list_hub.slugify(v_name);
  WHILE EXISTS (SELECT 1 FROM list_hub.areas a WHERE a.household_id = v_member.household_id AND a.slug = v_slug) LOOP
    v_slug := left(list_hub.slugify(v_name), 44) || '-' || v_n;
    v_n := v_n + 1;
  END LOOP;
  INSERT INTO list_hub.areas (household_id, name, slug, sort_order)
  VALUES (v_member.household_id, v_name, v_slug, v_count)
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'sort_order', v_row.sort_order);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_area(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_area(text) TO authenticated;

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
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.areas a SET name = v_name
   WHERE a.id = p_id AND a.household_id = v_member.household_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_rename_area(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_rename_area(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.lh_create_list(p_name text, p_kind text DEFAULT 'needs', p_area_id uuid DEFAULT NULL)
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
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023';
  END IF;
  IF v_kind NOT IN ('needs', 'grocery', 'wish', 'watch', 'other') THEN
    RAISE EXCEPTION 'kind must be needs, wish, or other' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.lists l
   WHERE l.household_id = v_member.household_id AND l.status <> 'archived';
  IF v_count >= 30 THEN
    RAISE EXCEPTION 'too_many_lists: this household already has 30 lists' USING ERRCODE = '54000';
  END IF;
  IF p_area_id IS NOT NULL THEN
    SELECT a.id INTO v_area FROM list_hub.areas a
     WHERE a.id = p_area_id AND a.household_id = v_member.household_id;
    IF v_area IS NULL THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    v_area := list_hub.home_area(v_member.household_id);
  END IF;
  INSERT INTO list_hub.lists (household_id, slug, name, kind, status, area_id)
  VALUES (v_member.household_id, list_hub.unique_list_slug(v_member.household_id, v_name), v_name, v_kind, 'open', v_area)
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
                           'kind', v_row.kind, 'area_id', v_row.area_id, 'status', v_row.status);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_create_list(text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_create_list(text, text, uuid) TO authenticated;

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
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT l.* INTO v_list FROM list_hub.lists l
   WHERE l.id = p_list_id AND l.household_id = v_member.household_id;
  IF v_list.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT a.id INTO v_area FROM list_hub.areas a
   WHERE a.id = p_area_id AND a.household_id = v_member.household_id;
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
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT s.* INTO v_store FROM list_hub.stores s
   WHERE s.id = p_store_id AND s.household_id = v_member.household_id;
  IF v_store.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT o.aisles INTO v_aisles FROM list_hub.store_aisle_orders o
   WHERE o.household_id = v_member.household_id AND o.store_id = v_store.id;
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
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT s.* INTO v_store FROM list_hub.stores s
   WHERE s.id = p_store_id AND s.household_id = v_member.household_id;
  IF v_store.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  v_aisles := list_hub.normalize_aisles(p_aisles);
  INSERT INTO list_hub.store_aisle_orders (household_id, store_id, aisles, updated_at, updated_by)
  VALUES (v_member.household_id, v_store.id, v_aisles, now(), v_member.display_name)
  ON CONFLICT (household_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN json_build_object('ok', true, 'store_id', v_store.id, 'store', v_store.name, 'aisles', v_aisles);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_set_store_aisle_order(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_set_store_aisle_order(uuid, jsonb) TO authenticated;

-- ---------------------------------------------------------------------------
-- admin create household: empty Home area + List + Wishlist; no global already_member
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_admin_create_household(p_name text, p_owner_email text, p_owner_name text DEFAULT NULL)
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
  v_hh := list_hub.create_empty_household(v_name);
  SELECT m.display_name INTO v_by FROM list_hub.current_member_row() m;
  v_invite := list_hub.issue_invite(v_hh, v_email, p_owner_name, 'owner', auth.uid(), coalesce(v_by, 'Admin'));
  RETURN json_build_object('ok', true, 'household_id', v_hh, 'name', v_name, 'invite', v_invite);
END
$function$;

-- ---------------------------------------------------------------------------
-- invites: already_member means already in THIS household
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_create_invite(p_email text DEFAULT NULL, p_display_name text DEFAULT NULL)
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
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_email IS NOT NULL AND v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'that email doesn''t look right' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NOT NULL AND list_hub.email_is_member_of(v_email, v_member.household_id) THEN
    RAISE EXCEPTION 'already_member: that email already belongs to this household' USING ERRCODE = '23505';
  END IF;
  SELECT count(*) INTO v_pending FROM list_hub.household_invites i
   WHERE i.household_id = v_member.household_id AND list_hub.invite_status(i) = 'pending';
  IF v_pending >= 20 THEN
    RAISE EXCEPTION 'too_many_invites: cancel some pending invites first' USING ERRCODE = '54000';
  END IF;
  IF v_email IS NOT NULL THEN
    UPDATE list_hub.household_invites i SET cancelled_at = now(), cancelled_by = auth.uid()
     WHERE i.household_id = v_member.household_id AND i.email = v_email
       AND i.used_at IS NULL AND i.cancelled_at IS NULL;
  END IF;
  RETURN list_hub.issue_invite(v_member.household_id, v_email, p_display_name, 'member',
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
  v_old list_hub.household_invites;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_old FROM list_hub.household_invites i
   WHERE i.id = p_id AND i.household_id = v_member.household_id FOR UPDATE;
  IF v_old.id IS NULL OR v_old.used_at IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'error', CASE WHEN v_old.id IS NULL THEN 'not_found' ELSE 'used' END);
  END IF;
  IF v_old.email IS NOT NULL AND list_hub.email_is_member_of(v_old.email, v_member.household_id) THEN
    RETURN json_build_object('ok', false, 'error', 'already_member');
  END IF;
  UPDATE list_hub.household_invites
     SET cancelled_at = coalesce(cancelled_at, now()), cancelled_by = coalesce(cancelled_by, auth.uid())
   WHERE id = v_old.id;
  RETURN (list_hub.issue_invite(v_member.household_id, v_old.email, v_old.display_name, v_old.role,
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
  v_inv list_hub.household_invites;
  v_status text;
  v_name text;
  v_display text;
  v_existing list_hub.members;
  v_member_count int;
BEGIN
  IF v_uid IS NULL OR v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR char_length(p_token) < 20 OR char_length(p_token) > 200 THEN
    RETURN json_build_object('ok', false, 'error', 'not_found');
  END IF;
  SELECT * INTO v_inv FROM list_hub.household_invites
   WHERE token_hash = list_hub.agent_token_hash(p_token) FOR UPDATE;
  v_status := list_hub.invite_status(v_inv);
  SELECT h.name INTO v_name FROM list_hub.households h WHERE h.id = v_inv.household_id;

  SELECT m.* INTO v_existing FROM list_hub.members m
   WHERE m.household_id = v_inv.household_id
     AND (m.user_id = v_uid OR lower(m.email) = v_email)
   LIMIT 1;
  IF v_existing.household_id IS NOT NULL THEN
    PERFORM list_hub.set_user_active_household(v_uid, v_inv.household_id);
    RETURN json_build_object('ok', true, 'already', true, 'household_id', v_inv.household_id, 'household_name', v_name);
  END IF;

  IF v_status <> 'pending' THEN
    RETURN json_build_object('ok', false, 'error', v_status, 'household_name', v_name);
  END IF;
  IF v_inv.email IS NOT NULL AND v_inv.email <> v_email THEN
    RETURN json_build_object('ok', false, 'error', 'wrong_email', 'email_hint', list_hub.mask_email(v_inv.email), 'household_name', v_name);
  END IF;

  SELECT count(*) INTO v_member_count FROM list_hub.members m
   WHERE m.user_id = v_uid OR lower(m.email) = v_email;
  IF v_member_count >= 20 THEN
    RETURN json_build_object('ok', false, 'error', 'too_many_households', 'household_name', v_name);
  END IF;

  v_display := coalesce(
    nullif(left(trim(coalesce(p_display_name, '')), 80), ''),
    v_inv.display_name,
    initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')));
  BEGIN
    INSERT INTO list_hub.members (household_id, email, display_name, role, user_id)
    VALUES (v_inv.household_id, v_email, v_display, v_inv.role, v_uid);
  EXCEPTION WHEN unique_violation THEN
    RETURN json_build_object('ok', false, 'error', 'already_member');
  END;
  UPDATE list_hub.household_invites SET used_at = now(), used_by = v_uid, used_by_email = v_email WHERE id = v_inv.id;
  PERFORM list_hub.set_user_active_household(v_uid, v_inv.household_id);
  RETURN json_build_object('ok', true, 'household_id', v_inv.household_id, 'household_name', v_name,
                           'display_name', v_display, 'role', v_inv.role);
END
$function$;

-- ---------------------------------------------------------------------------
-- lh_auth_hint: can_signup so the app can offer "Start a household"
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
  v_inv list_hub.household_invites;
BEGIN
  v_member := e <> '' AND EXISTS (SELECT 1 FROM list_hub.members WHERE lower(email) = e);
  IF NOT v_member AND e <> '' THEN
    v_invited := EXISTS (SELECT 1 FROM list_hub.household_invites i WHERE i.email = e AND list_hub.invite_status(i) = 'pending');
    IF NOT v_invited AND p_invite IS NOT NULL AND char_length(p_invite) BETWEEN 20 AND 200 THEN
      SELECT * INTO v_inv FROM list_hub.household_invites WHERE token_hash = list_hub.agent_token_hash(p_invite);
      v_invited := list_hub.invite_status(v_inv) = 'pending' AND (v_inv.email IS NULL OR v_inv.email = e);
    END IF;
  END IF;
  SELECT * INTO u FROM auth.users WHERE lower(email) = e AND deleted_at IS NULL LIMIT 1;
  IF NOT v_member AND NOT v_invited THEN
    RETURN json_build_object('member', false, 'can_signup', true, 'account', u.id IS NOT NULL,
      'password_set', coalesce((u.raw_user_meta_data ->> 'has_password')::boolean, false));
  END IF;
  RETURN json_build_object('member', true, 'invited', v_invited, 'account', u.id IS NOT NULL,
    'password_set', coalesce((u.raw_user_meta_data ->> 'has_password')::boolean, false), 'can_signup', true);
END
$function$;
REVOKE ALL ON FUNCTION public.lh_auth_hint(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lh_auth_hint(text, text) TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- lh_bootstrap: optional household; extra households + areas keys
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_bootstrap();
CREATE OR REPLACE FUNCTION public.lh_bootstrap(p_household_id uuid DEFAULT NULL)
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
  if p_household_id is not null then
    if v_uid is null or not list_hub.is_any_member(p_household_id) then
      raise exception 'not_allowed' using errcode = '42501';
    end if;
    perform list_hub.set_user_active_household(v_uid, p_household_id);
  end if;
  hh := list_hub.active_household_id();
  select * into m from list_hub.members x
    where x.household_id is not distinct from hh
      and (x.user_id = v_uid or lower(x.email) = v_email)
    order by (x.user_id is not distinct from v_uid) desc, x.created_at
    limit 1;
  if m.household_id is null then return json_build_object('member', null); end if;
  hh := m.household_id;
  if v_uid is not null then
    perform list_hub.set_user_active_household(v_uid, hh);
  end if;
  return json_build_object(
    'member', json_build_object('household_id', m.household_id, 'email', m.email, 'display_name', m.display_name, 'role', m.role, 'user_id', m.user_id),
    'household', (select json_build_object('id', h.id, 'name', h.name) from list_hub.households h where h.id = hh),
    'households', coalesce((
      select json_agg(row_to_json(t) order by t.created_at, t.id)
      from (
        select h.id, h.name, mem.role, mem.created_at, (h.id = hh) as active
          from list_hub.members mem
          join list_hub.households h on h.id = mem.household_id
         where mem.user_id = v_uid or lower(mem.email) = v_email
      ) t
    ), '[]'::json),
    'areas', coalesce((select json_agg(a order by a.sort_order, a.name) from (
        select id, name, slug, sort_order from list_hub.areas where household_id = hh
      ) a), '[]'),
    'stores', coalesce((select json_agg(s order by s.sort_order, s.name) from (select id, slug, name, kind, sort_order, app_hint from list_hub.stores where household_id = hh and active) s), '[]'),
    'lists', coalesce((select json_agg(l) from (select id, slug, name, kind, status, area_id from list_hub.lists where household_id = hh and status <> 'archived') l), '[]'),
    'items', coalesce((select json_agg(i order by i.created_at) from (
        select it.id, it.list_id, it.name, it.qty, it.notes, it.preferred_store_id, it.status, it.discreet, it.created_by, it.created_at,
               it.category, it.category_source, it.barcode, it.subsection
        from list_hub.items it join list_hub.lists l on l.id = it.list_id
        where l.household_id = hh and l.status <> 'archived' and it.status in ('needed','have','checked')) i), '[]'),
    'history', coalesce((select json_agg(h) from (
        select min(it.name) as name, lower(trim(it.name)) as name_key, max(it.qty) as qty, (array_agg(it.preferred_store_id order by it.created_at desc) filter (where it.preferred_store_id is not null))[1] as preferred_store_id,
               (array_agg(it.category order by it.created_at desc) filter (where it.category is not null))[1] as category,
               (array_agg(it.subsection order by it.created_at desc) filter (where it.subsection is not null))[1] as subsection,
               count(*) as count, max(it.created_at) as last_at
        from list_hub.items it join list_hub.lists l on l.id = it.list_id
        where l.household_id = hh group by lower(trim(it.name)) order by count(*) desc, max(it.created_at) desc limit 400) h), '[]'),
    'prefs', coalesce((select json_agg(p) from (select name_key, preferred_store_id, use_count, last_used_at from list_hub.item_prefs where household_id = hh) p), '[]'),
    'cats', coalesce((select json_object_agg(name_key, category) from list_hub.category_cache where household_id = hh), '{}'),
    'subcats', coalesce((select json_object_agg(name_key, subsection) from list_hub.category_cache where household_id = hh and subsection is not null and subsection <> ''), '{}'),
    'trips', coalesce((select json_agg(t order by t.created_at desc) from (
        select tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.export_target, tr.export_status,
               coalesce((select json_agg(ti order by ti.sort_order, ti.created_at) from (select id, item_id, name, qty, category, subsection, checked, sort_order, created_at from list_hub.trip_items where trip_id = tr.id) ti), '[]') as items
        from list_hub.trips tr where tr.household_id = hh and tr.status = 'active') t), '[]'),
    'aisle_orders', coalesce((
      select json_object_agg(store_id::text, aisles)
        from list_hub.store_aisle_orders
       where household_id = hh
    ), '{}'::json)
  );
end
$function$;
REVOKE ALL ON FUNCTION public.lh_bootstrap(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lh_bootstrap(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- agent tokens: optional capability + list_id; old one-arg call still works
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_create_agent_token(text);
CREATE OR REPLACE FUNCTION public.lh_create_agent_token(name text, p_capability text DEFAULT 'write', p_list_id uuid DEFAULT NULL)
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
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.household_id IS NULL THEN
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
     WHERE l.id = p_list_id AND l.household_id = v_member.household_id AND l.status <> 'archived';
    IF v_list IS NULL THEN
      RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.agent_tokens t
   WHERE t.household_id = v_member.household_id AND t.revoked_at IS NULL;
  IF v_count >= 40 THEN
    RAISE EXCEPTION 'too_many_tokens: this household already has 40 active tokens' USING ERRCODE = '54000';
  END IF;

  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lh_' || v_raw;
  v_hash := list_hub.agent_token_hash(v_token);

  INSERT INTO list_hub.agent_tokens (household_id, name, label, token_hash, created_by, capability, list_id)
  VALUES (v_member.household_id, v_name, v_name, v_hash, coalesce(v_member.display_name, v_member.email, 'member'), v_cap, v_list)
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
GRANT EXECUTE ON FUNCTION public.lh_create_agent_token(text, text, uuid) TO authenticated;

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
  IF v_member.household_id IS NULL THEN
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
       WHERE tok.household_id = v_member.household_id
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
  SELECT l.household_id INTO v_hh FROM list_hub.lists l WHERE l.id = v_item.list_id;
  IF v_item.id IS NULL OR v_hh IS DISTINCT FROM v_token.household_id THEN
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
