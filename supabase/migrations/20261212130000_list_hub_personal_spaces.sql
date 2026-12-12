-- Account-first hierarchy: every user gets a Personal space (single-member
-- is_personal group). Shared groups (Pollock Home, etc.) stay how people
-- share lists. Do not apply to production until the owner says yes.
-- 20261212120000_list_hub_list_visibility.sql is already applied and live.

-- ---------------------------------------------------------------------------
-- 1. Columns, constraints, views
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.groups
  ADD COLUMN IF NOT EXISTS is_personal boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS personal_user_id uuid;

UPDATE list_hub.groups SET is_personal = false WHERE is_personal IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'groups_personal_user_chk'
       AND conrelid = 'list_hub.groups'::regclass
  ) THEN
    ALTER TABLE list_hub.groups
      ADD CONSTRAINT groups_personal_user_chk
      CHECK (
        (NOT is_personal AND personal_user_id IS NULL)
        OR (is_personal AND personal_user_id IS NOT NULL)
      );
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS groups_one_personal_per_user
  ON list_hub.groups (personal_user_id)
  WHERE is_personal AND personal_user_id IS NOT NULL;

COMMENT ON COLUMN list_hub.groups.is_personal IS 'True for the auto-provisioned single-member Personal space. Cannot be joined or invited to.';
COMMENT ON COLUMN list_hub.groups.personal_user_id IS 'auth.users id that owns this Personal space. Null on shared groups.';

CREATE OR REPLACE VIEW public.lh_groups WITH (security_invoker='true') AS
 SELECT id, name, access_code, created_at, kroger_location_id, archived_at, archived_by,
        is_personal, personal_user_id
   FROM list_hub.groups;

CREATE OR REPLACE VIEW public.lh_households WITH (security_invoker='true') AS
 SELECT id, name, access_code, created_at, kroger_location_id, archived_at, archived_by,
        is_personal, personal_user_id
   FROM list_hub.groups;

-- Recents across every group the caller belongs to (unified app view).
CREATE OR REPLACE VIEW public.lh_recents WITH (security_invoker='true') AS
 SELECT id, group_id, group_id AS household_id, item_id, trip_item_id, name, qty, checked_at,
        trip_id, store_id, store_name, list_id, created_by
   FROM list_hub.recents
  WHERE list_hub.is_any_member(group_id) OR list_hub.actor_is_service_role();

-- ---------------------------------------------------------------------------
-- 2. Personal-space helpers and guards
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.group_is_personal(p_group uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT coalesce((SELECT g.is_personal FROM list_hub.groups g WHERE g.id = p_group), false);
$$;

CREATE OR REPLACE FUNCTION list_hub.list_is_shared_builtin(p_list list_hub.lists) RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT p_list.id IS NOT NULL
     AND list_hub.list_is_builtin(p_list.slug)
     AND NOT list_hub.group_is_personal(p_list.group_id);
$$;

CREATE OR REPLACE FUNCTION list_hub.ensure_personal_group(
  p_uid uuid,
  p_email text DEFAULT NULL,
  p_display text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_id uuid;
  v_email text;
  v_display text;
BEGIN
  IF p_uid IS NULL THEN RETURN NULL; END IF;
  SELECT g.id INTO v_id FROM list_hub.groups g
   WHERE g.is_personal AND g.personal_user_id = p_uid;
  IF v_id IS NOT NULL THEN
    SELECT m.group_id INTO v_id FROM list_hub.members m
     WHERE m.group_id = v_id AND m.user_id = p_uid;
    IF v_id IS NULL THEN
      SELECT g.id INTO v_id FROM list_hub.groups g
       WHERE g.is_personal AND g.personal_user_id = p_uid;
      v_email := list_hub.normalize_email(coalesce(p_email, (SELECT u.email FROM auth.users u WHERE u.id = p_uid)));
      v_display := coalesce(
        nullif(left(trim(coalesce(p_display, '')), 80), ''),
        CASE WHEN v_email IS NOT NULL THEN initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')) END,
        'You');
      IF v_email IS NULL THEN
        v_email := lower(p_uid::text) || '@users.listhub';
      END IF;
      INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
      VALUES (v_id, v_email, v_display, 'owner', p_uid)
      ON CONFLICT DO NOTHING;
    ELSE
      SELECT g.id INTO v_id FROM list_hub.groups g
       WHERE g.is_personal AND g.personal_user_id = p_uid;
    END IF;
    RETURN v_id;
  END IF;

  v_email := list_hub.normalize_email(coalesce(p_email, (SELECT u.email FROM auth.users u WHERE u.id = p_uid)));
  IF v_email IS NULL OR v_email = '' THEN
    v_email := lower(p_uid::text) || '@users.listhub';
  END IF;
  v_display := coalesce(
    nullif(left(trim(coalesce(p_display, '')), 80), ''),
    initcap(regexp_replace(split_part(v_email, '@', 1), '[._+-]+', ' ', 'g')),
    'You');

  INSERT INTO list_hub.groups (name, access_code, is_personal, personal_user_id)
  VALUES ('Personal', encode(extensions.gen_random_bytes(6), 'hex'), true, p_uid)
  RETURNING id INTO v_id;

  INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
  VALUES (v_id, v_email, v_display, 'owner', p_uid)
  ON CONFLICT DO NOTHING;

  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  SELECT g.id INTO v_id FROM list_hub.groups g
   WHERE g.is_personal AND g.personal_user_id = p_uid;
  RETURN v_id;
END
$$;

-- Personal is created when someone joins List Hub (membership, invite, or
-- self-serve group), not on every Auth user. Invite-only still refuses
-- people who only have an Auth row.
DROP TRIGGER IF EXISTS on_auth_user_created_personal ON auth.users;
DROP FUNCTION IF EXISTS list_hub.on_auth_user_created();

CREATE OR REPLACE FUNCTION list_hub.active_group_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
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
        JOIN list_hub.groups g ON g.id = m.group_id
       WHERE m.user_id = auth.uid()
          OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
       ORDER BY coalesce(g.is_personal, false),
                (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC,
                m.created_at, m.group_id
       LIMIT 1
    )
  );
$$;

CREATE OR REPLACE FUNCTION list_hub.members_guard_personal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_personal boolean;
  v_uid uuid;
BEGIN
  SELECT g.is_personal, g.personal_user_id INTO v_personal, v_uid
    FROM list_hub.groups g WHERE g.id = NEW.group_id;
  IF coalesce(v_personal, false) THEN
    IF NEW.user_id IS DISTINCT FROM v_uid THEN
      RAISE EXCEPTION 'personal_group: a Personal space cannot have other members' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' AND EXISTS (
      SELECT 1 FROM list_hub.members m WHERE m.group_id = NEW.group_id
    ) THEN
      RAISE EXCEPTION 'personal_group: a Personal space already has its owner' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS members_guard_personal ON list_hub.members;
CREATE TRIGGER members_guard_personal
  BEFORE INSERT OR UPDATE OF user_id, group_id ON list_hub.members
  FOR EACH ROW EXECUTE FUNCTION list_hub.members_guard_personal();

CREATE OR REPLACE FUNCTION list_hub.members_ensure_personal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  IF list_hub.group_is_personal(NEW.group_id) THEN RETURN NEW; END IF;
  PERFORM list_hub.ensure_personal_group(NEW.user_id, NEW.email, NEW.display_name);
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS members_ensure_personal ON list_hub.members;
CREATE TRIGGER members_ensure_personal
  AFTER INSERT OR UPDATE OF user_id ON list_hub.members
  FOR EACH ROW EXECUTE FUNCTION list_hub.members_ensure_personal();

CREATE OR REPLACE FUNCTION list_hub.invites_guard_personal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF list_hub.group_is_personal(NEW.group_id) THEN
    RAISE EXCEPTION 'personal_group: cannot invite anyone to a Personal space' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS invites_guard_personal ON list_hub.group_invites;
CREATE TRIGGER invites_guard_personal
  BEFORE INSERT ON list_hub.group_invites
  FOR EACH ROW EXECUTE FUNCTION list_hub.invites_guard_personal();

CREATE OR REPLACE FUNCTION list_hub.issue_invite(p_household uuid, p_email text, p_display_name text, p_role text, p_by_user uuid, p_by_name text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_raw text;
  v_token text;
  v_row list_hub.group_invites;
BEGIN
  IF NOT (list_hub.is_admin() OR list_hub.is_member(p_household)) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.group_is_personal(p_household) THEN
    RAISE EXCEPTION 'personal_group: cannot invite anyone to a Personal space' USING ERRCODE = '42501';
  END IF;
  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lhi_' || v_raw;
  INSERT INTO list_hub.group_invites (group_id, token_hash, email, display_name, role, created_by_user, created_by_name)
  VALUES (p_household, list_hub.agent_token_hash(v_token), p_email,
          nullif(left(trim(coalesce(p_display_name, '')), 80), ''), p_role, p_by_user, p_by_name)
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'id', v_row.id, 'token', v_token, 'email', v_row.email, 'display_name', v_row.display_name,
    'role', v_row.role, 'expires_at', v_row.expires_at, 'group_id', v_row.group_id);
END
$$;

-- Unified access: membership in the list's group is enough (no active-group gate).
CREATE OR REPLACE FUNCTION list_hub.can_access_list(p_list_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM list_hub.lists l
     WHERE l.id = p_list_id
       AND list_hub.is_any_member(l.group_id)
       AND list_hub.list_visible_to_user(l, auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION list_hub.lists_guard_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF list_hub.list_is_shared_builtin(NEW) THEN
    NEW.visibility := 'group';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.created_by IS NULL AND auth.uid() IS NOT NULL THEN
      NEW.created_by := auth.uid();
    END IF;
    IF NEW.visibility IN ('private', 'selected') AND NEW.created_by IS DISTINCT FROM auth.uid() THEN
      NEW.created_by := auth.uid();
    END IF;
  ELSIF TG_OP = 'UPDATE' AND NEW.visibility IN ('private', 'selected') AND NEW.created_by IS NULL AND auth.uid() IS NOT NULL THEN
    NEW.created_by := auth.uid();
  END IF;
  IF TG_OP = 'UPDATE' AND (
       NEW.visibility IS DISTINCT FROM OLD.visibility
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
  ) THEN
    IF NOT list_hub.can_manage_list_access(OLD.id) THEN
      RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
    END IF;
    IF list_hub.list_is_shared_builtin(NEW) AND NEW.visibility IS DISTINCT FROM 'group' THEN
      RAISE EXCEPTION 'The shared List and Wishlist stay visible to everyone in the group' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- Stores / areas / trips: any membership, so the unified view can read them.
DROP POLICY IF EXISTS stores_member ON list_hub.stores;
CREATE POLICY stores_member ON list_hub.stores TO authenticated
  USING (list_hub.is_any_member(group_id)) WITH CHECK (list_hub.is_any_member(group_id));

DROP POLICY IF EXISTS areas_member ON list_hub.areas;
CREATE POLICY areas_member ON list_hub.areas TO authenticated
  USING (list_hub.is_any_member(group_id)) WITH CHECK (list_hub.is_any_member(group_id));

DROP POLICY IF EXISTS trips_member ON list_hub.trips;
CREATE POLICY trips_member ON list_hub.trips TO authenticated
  USING (list_hub.is_any_member(group_id)) WITH CHECK (list_hub.is_any_member(group_id));

-- ---------------------------------------------------------------------------
-- 3. Backfill existing users (prod members + auth users already in List Hub)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT ON (m.user_id) m.user_id, m.email, m.display_name
      FROM list_hub.members m
     WHERE m.user_id IS NOT NULL
     ORDER BY m.user_id, m.created_at
  LOOP
    PERFORM list_hub.ensure_personal_group(r.user_id, r.email, r.display_name);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Map a store id from one group onto another (same name, else null)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.store_id_in_group(p_store uuid, p_dest uuid) RETURNS uuid
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN p_store IS NULL THEN NULL
    WHEN EXISTS (SELECT 1 FROM list_hub.stores s WHERE s.id = p_store AND s.group_id = p_dest) THEN p_store
    ELSE (
      SELECT d.id FROM list_hub.stores o
      JOIN list_hub.stores d ON d.group_id = p_dest AND d.active
       AND (lower(d.slug) = lower(o.slug) OR lower(d.name) = lower(o.name))
      WHERE o.id = p_store
      ORDER BY (lower(d.slug) = lower(o.slug)) DESC, d.sort_order, d.name
      LIMIT 1
    )
  END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Agent-visible list helper (group-wide tokens: visibility=group only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.list_visible_to_group_token(p_list_id uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT p_list_id IS NULL
      OR EXISTS (
           SELECT 1 FROM list_hub.lists l
            WHERE l.id = p_list_id
              AND coalesce(l.visibility, 'group') = 'group'
         );
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_recents(p_group_id uuid, p_list_id uuid DEFAULT NULL, p_limit integer DEFAULT 40) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_limit int := greatest(1, least(coalesce(p_limit, 40), 80));
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(r) ORDER BY r.checked_at DESC)
      FROM (
        SELECT rec.id, rec.item_id, rec.trip_item_id, rec.name, rec.qty, rec.checked_at,
               rec.trip_id, rec.store_id, rec.store_name, rec.list_id,
               rec.item_id IS NULL AS one_off,
               list_hub.purchase_name_key(rec.name) AS name_key,
               list_hub.canonical_name_key(rec.group_id, rec.name) AS canonical_name_key,
               t.status AS trip_status, t.created_at AS trip_created_at, t.completed_at AS trip_completed_at
          FROM list_hub.recents rec
          LEFT JOIN list_hub.trips t ON t.id = rec.trip_id
         WHERE rec.group_id = p_group_id
           AND (p_list_id IS NULL OR rec.list_id = p_list_id
                OR (rec.item_id IS NOT NULL AND EXISTS (
                      SELECT 1 FROM list_hub.items it WHERE it.id = rec.item_id AND it.list_id = p_list_id)))
           AND (
             p_list_id IS NOT NULL
             OR rec.list_id IS NULL
             OR list_hub.list_visible_to_group_token(rec.list_id)
           )
         ORDER BY rec.checked_at DESC
         LIMIT v_limit
      ) r
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION list_hub.possible_duplicates_for(
  p_household uuid,
  p_name text,
  p_list_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  WITH q AS (
    SELECT list_hub.norm_item_name(p_name) AS nrm,
           list_hub.purchase_name_key(p_name) AS name_key
  ), named AS (
    SELECT DISTINCT ON (s.k) s.name, s.k AS name_key, s.nrm
      FROM (
        SELECT pu.name,
               list_hub.purchase_name_key(pu.name) AS k,
               list_hub.norm_item_name(pu.name) AS nrm
          FROM list_hub.purchases pu
         WHERE pu.group_id = p_household
           AND (
             p_list_id IS NOT NULL
             OR pu.item_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM list_hub.items i
               JOIN list_hub.lists l ON l.id = i.list_id
               WHERE i.id = pu.item_id
                 AND coalesce(l.visibility, 'group') <> 'group'
             )
           )
        UNION ALL
        SELECT i.name,
               list_hub.purchase_name_key(i.name),
               list_hub.norm_item_name(i.name)
          FROM list_hub.items i
          JOIN list_hub.lists l ON l.id = i.list_id
         WHERE l.group_id = p_household
           AND (p_list_id IS NULL OR i.list_id = p_list_id)
           AND (p_list_id IS NOT NULL OR coalesce(l.visibility, 'group') = 'group')
      ) s
  )
  SELECT coalesce(jsonb_agg(x.name ORDER BY x.sim DESC, x.name), '[]'::jsonb)
    FROM (
      SELECT n.name, extensions.similarity(q.nrm, n.nrm) AS sim
        FROM named n CROSS JOIN q
       WHERE n.name_key <> q.name_key
         AND q.nrm <> ''
         AND n.nrm OPERATOR(extensions.%) q.nrm
         AND list_hub.possible_duplicate_pair(p_name, n.name)
       ORDER BY 2 DESC, n.name
       LIMIT 8
    ) x;
$$;

-- ---------------------------------------------------------------------------
-- 6. Signup / invite / own-group: always ensure Personal
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_accept_invite(p_token text, p_display_name text DEFAULT NULL::text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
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
    PERFORM list_hub.ensure_personal_group(v_uid, v_email, v_existing.display_name);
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
  PERFORM list_hub.ensure_personal_group(v_uid, v_email, v_display);
  PERFORM list_hub.set_user_active_group(v_uid, v_inv.group_id);
  RETURN json_build_object('ok', true, 'group_id', v_inv.group_id, 'household_id', v_inv.group_id, 'group_name', v_name, 'household_name', v_name,
                           'display_name', v_display, 'role', v_inv.role);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_create_own_group(p_name text, p_display_name text DEFAULT NULL::text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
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
  PERFORM list_hub.ensure_personal_group(v_uid, v_email, v_display);
  v_hh := list_hub.create_empty_group(v_name);
  INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
  VALUES (v_hh, v_email, v_display, 'owner', v_uid);
  PERFORM list_hub.set_user_active_group(v_uid, v_hh);
  RETURN json_build_object('ok', true, 'group_id', v_hh, 'household_id', v_hh, 'name', v_name, 'display_name', v_display, 'role', 'owner');
END
$$;

CREATE OR REPLACE FUNCTION public.lh_rename_group(p_name text, p_group_id uuid DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.groups;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL OR v_member.role <> 'owner' THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.group_is_personal(v_member.group_id) THEN
    RAISE EXCEPTION 'personal_group: Personal cannot be renamed' USING ERRCODE = '22023';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'group name is required' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.groups SET name = v_name WHERE id = v_member.group_id
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_archive_group(p_archived boolean DEFAULT true, p_group_id uuid DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_row list_hub.groups;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL OR v_member.role <> 'owner' THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.group_is_personal(v_member.group_id) THEN
    RAISE EXCEPTION 'personal_group: Personal cannot be archived' USING ERRCODE = '22023';
  END IF;
  IF coalesce(p_archived, true) THEN
    UPDATE list_hub.groups
       SET archived_at = now(), archived_by = v_member.display_name
     WHERE id = v_member.group_id
    RETURNING * INTO v_row;
  ELSE
    UPDATE list_hub.groups SET archived_at = NULL, archived_by = NULL
     WHERE id = v_member.group_id
    RETURNING * INTO v_row;
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name,
                           'archived', v_row.archived_at IS NOT NULL, 'archived_at', v_row.archived_at);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_delete_group(p_group_id uuid DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_id uuid;
  v_name text;
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL OR v_member.role <> 'owner' THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.group_is_personal(v_member.group_id) THEN
    RAISE EXCEPTION 'personal_group: Personal cannot be deleted' USING ERRCODE = '22023';
  END IF;
  v_id := v_member.group_id;
  SELECT name INTO v_name FROM list_hub.groups WHERE id = v_id;
  DELETE FROM list_hub.groups WHERE id = v_id;
  RETURN json_build_object('ok', true, 'id', v_id, 'name', v_name, 'deleted', true);
END
$$;

-- ---------------------------------------------------------------------------
-- 7. Create list (personal forces group visibility) + move list RPC
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_create_list(
  p_name text,
  p_kind text DEFAULT 'needs'::text,
  p_area_id uuid DEFAULT NULL::uuid,
  p_group_id uuid DEFAULT NULL::uuid,
  p_visibility text DEFAULT 'group'::text,
  p_member_ids uuid[] DEFAULT NULL::uuid[]
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_kind text := lower(trim(coalesce(p_kind, 'needs')));
  v_vis text := lower(trim(coalesce(p_visibility, 'group')));
  v_area uuid;
  v_count int;
  v_row list_hub.lists;
  v_uid uuid := auth.uid();
BEGIN
  SELECT * INTO v_member FROM list_hub.member_row_for(p_group_id);
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023';
  END IF;
  IF v_kind = 'grocery' THEN v_kind := 'needs'; END IF;
  IF v_kind NOT IN ('needs', 'grocery', 'wish', 'watch', 'other') THEN
    RAISE EXCEPTION 'kind must be needs, wish, or other' USING ERRCODE = '22023';
  END IF;
  IF list_hub.group_is_personal(v_member.group_id) THEN
    v_vis := 'group';
    p_member_ids := NULL;
  END IF;
  IF v_vis NOT IN ('group', 'private', 'selected') THEN
    RAISE EXCEPTION 'visibility must be group, private, or selected' USING ERRCODE = '22023';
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
  INSERT INTO list_hub.lists (group_id, slug, name, kind, status, area_id, created_by, visibility)
  VALUES (
    v_member.group_id,
    list_hub.unique_list_slug(v_member.group_id, v_name),
    v_name, v_kind, 'open', v_area,
    coalesce(v_member.user_id, v_uid),
    v_vis
  )
  RETURNING * INTO v_row;
  IF v_row.visibility = 'selected' THEN
    PERFORM list_hub.replace_list_members(v_row.id, p_member_ids);
    IF NOT EXISTS (SELECT 1 FROM list_hub.list_members lm WHERE lm.list_id = v_row.id) THEN
      UPDATE list_hub.lists SET visibility = 'private' WHERE id = v_row.id RETURNING * INTO v_row;
    END IF;
  END IF;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
    'kind', v_row.kind, 'area_id', v_row.area_id, 'status', v_row.status,
    'visibility', v_row.visibility, 'created_by', v_row.created_by,
    'group_id', v_row.group_id,
    'member_ids', coalesce((
      SELECT json_agg(lm.user_id) FROM list_hub.list_members lm WHERE lm.list_id = v_row.id
    ), '[]'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_set_list_access(
  p_id uuid,
  p_visibility text,
  p_member_ids uuid[] DEFAULT NULL::uuid[]
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.lists;
  v_vis text := lower(trim(coalesce(p_visibility, '')));
BEGIN
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id;
  IF v_row.id IS NULL OR NOT list_hub.is_any_member(v_row.group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT list_hub.can_manage_list_access(v_row.id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.list_is_shared_builtin(v_row) AND v_vis IS DISTINCT FROM 'group' THEN
    RAISE EXCEPTION 'The shared List and Wishlist stay visible to everyone in the group' USING ERRCODE = '22023';
  END IF;
  IF list_hub.group_is_personal(v_row.group_id) THEN
    v_vis := 'group';
    p_member_ids := NULL;
  END IF;
  IF v_vis NOT IN ('group', 'private', 'selected') THEN
    RAISE EXCEPTION 'visibility must be group, private, or selected' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.lists SET visibility = v_vis, updated_at = now()
   WHERE id = v_row.id
  RETURNING * INTO v_row;
  PERFORM list_hub.replace_list_members(v_row.id, p_member_ids);
  IF v_row.visibility = 'selected'
     AND NOT EXISTS (SELECT 1 FROM list_hub.list_members lm WHERE lm.list_id = v_row.id) THEN
    UPDATE list_hub.lists SET visibility = 'private' WHERE id = v_row.id RETURNING * INTO v_row;
  END IF;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'visibility', v_row.visibility,
    'created_by', v_row.created_by, 'group_id', v_row.group_id,
    'member_ids', coalesce((
      SELECT json_agg(lm.user_id) FROM list_hub.list_members lm WHERE lm.list_id = v_row.id
    ), '[]'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_rename_list(p_id uuid, p_name text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.lists;
BEGIN
  IF v_name = '' THEN
    RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id;
  IF v_row.id IS NULL OR NOT list_hub.can_access_list(v_row.id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.visibility <> 'group' AND NOT list_hub.can_manage_list_access(v_row.id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE list_hub.lists SET name = v_name, updated_at = now()
   WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'status', v_row.status);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_archive_list(p_id uuid, p_archived boolean DEFAULT true) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.lists;
  v_status text := CASE WHEN coalesce(p_archived, true) THEN 'archived' ELSE 'open' END;
BEGIN
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id;
  IF v_row.id IS NULL OR NOT list_hub.can_access_list(v_row.id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.visibility <> 'group' AND NOT list_hub.can_manage_list_access(v_row.id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE list_hub.lists SET status = v_status, updated_at = now()
   WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'status', v_row.status);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_delete_list(p_id uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.lists;
BEGIN
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id;
  IF v_row.id IS NULL OR NOT list_hub.can_access_list(v_row.id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.visibility <> 'group' AND NOT list_hub.can_manage_list_access(v_row.id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM list_hub.lists WHERE id = v_row.id RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'deleted', true);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_move_list(
  p_id uuid,
  p_group_id uuid,
  p_visibility text DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.lists;
  v_dest uuid := p_group_id;
  v_src uuid;
  v_vis text := lower(trim(coalesce(p_visibility, '')));
  v_area uuid;
  v_count int;
  v_slug text;
BEGIN
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id;
  IF v_row.id IS NULL OR NOT list_hub.is_any_member(v_row.group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT list_hub.can_manage_list_access(v_row.id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF list_hub.list_is_shared_builtin(v_row) THEN
    RAISE EXCEPTION 'The shared List and Wishlist stay in their group' USING ERRCODE = '22023';
  END IF;
  IF v_dest IS NULL OR NOT list_hub.is_any_member(v_dest) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  v_src := v_row.group_id;
  IF v_src = v_dest THEN
    IF v_vis IN ('group', 'private', 'selected') THEN
      RETURN public.lh_set_list_access(p_id, v_vis, NULL);
    END IF;
    RETURN json_build_object(
      'ok', true, 'id', v_row.id, 'name', v_row.name, 'group_id', v_row.group_id,
      'visibility', v_row.visibility, 'moved', false
    );
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.lists l
   WHERE l.group_id = v_dest AND l.status <> 'archived';
  IF v_count >= 30 THEN
    RAISE EXCEPTION 'too_many_lists: this group already has 30 lists' USING ERRCODE = '54000';
  END IF;

  IF list_hub.group_is_personal(v_dest) OR v_vis NOT IN ('group', 'private', 'selected') THEN
    v_vis := 'group';
  END IF;

  v_area := list_hub.home_area(v_dest);
  v_slug := list_hub.unique_list_slug(v_dest, v_row.name);

  UPDATE list_hub.items i
     SET preferred_store_id = list_hub.store_id_in_group(i.preferred_store_id, v_dest),
         checked_store_id = list_hub.store_id_in_group(i.checked_store_id, v_dest),
         trip_id = NULL,
         updated_at = now()
   WHERE i.list_id = v_row.id;

  UPDATE list_hub.recents rec
     SET group_id = v_dest,
         store_id = list_hub.store_id_in_group(rec.store_id, v_dest)
   WHERE rec.list_id = v_row.id
      OR rec.item_id IN (SELECT id FROM list_hub.items WHERE list_id = v_row.id);

  UPDATE list_hub.finds f
     SET group_id = v_dest
   WHERE f.item_id IN (SELECT id FROM list_hub.items WHERE list_id = v_row.id);

  DELETE FROM list_hub.webhook_deliveries wd
   WHERE wd.status = 'queued'
     AND wd.find_request_id IN (
       SELECT r.id FROM list_hub.find_requests r
        WHERE r.item_id IN (SELECT id FROM list_hub.items WHERE list_id = v_row.id)
     );

  UPDATE list_hub.find_requests r
     SET group_id = v_dest, updated_at = now()
   WHERE r.item_id IN (SELECT id FROM list_hub.items WHERE list_id = v_row.id);

  UPDATE list_hub.trip_items ti
     SET item_id = NULL, item_removed = true
   WHERE ti.item_id IN (SELECT id FROM list_hub.items WHERE list_id = v_row.id)
     AND ti.group_id = v_src;

  INSERT INTO list_hub.category_cache (group_id, name_key, category, source, subsection, updated_at)
  SELECT v_dest, c.name_key, c.category, c.source, c.subsection, now()
    FROM list_hub.category_cache c
   WHERE c.group_id = v_src
     AND c.name_key IN (
       SELECT list_hub.purchase_name_key(i.name) FROM list_hub.items i WHERE i.list_id = v_row.id
     )
  ON CONFLICT (group_id, name_key) DO NOTHING;

  INSERT INTO list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at)
  SELECT v_dest, p.name_key, list_hub.store_id_in_group(p.preferred_store_id, v_dest), p.use_count, p.last_used_at
    FROM list_hub.item_prefs p
   WHERE p.group_id = v_src
     AND p.name_key IN (
       SELECT list_hub.purchase_name_key(i.name) FROM list_hub.items i WHERE i.list_id = v_row.id
     )
  ON CONFLICT (group_id, name_key) DO NOTHING;

  UPDATE list_hub.agent_tokens t
     SET group_id = v_dest
   WHERE t.list_id = v_row.id;

  DELETE FROM list_hub.list_members lm
   WHERE lm.list_id = v_row.id
     AND NOT EXISTS (
       SELECT 1 FROM list_hub.members m
        WHERE m.group_id = v_dest AND m.user_id = lm.user_id
     );

  UPDATE list_hub.lists
     SET group_id = v_dest,
         area_id = v_area,
         slug = v_slug,
         visibility = v_vis,
         updated_at = now()
   WHERE id = v_row.id
  RETURNING * INTO v_row;

  IF list_hub.group_is_personal(v_dest) THEN
    DELETE FROM list_hub.list_members WHERE list_id = v_row.id;
  END IF;

  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
    'group_id', v_row.group_id, 'visibility', v_row.visibility,
    'area_id', v_row.area_id, 'moved', true
  );
END
$$;

-- ---------------------------------------------------------------------------
-- 8. Bootstrap: Personal + every shared group in one payload
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_bootstrap(p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  m list_hub.members;
  hh uuid;
  v_uid uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_personal uuid;
BEGIN
  p_group_id := coalesce(p_group_id, p_household_id);
  IF v_uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM list_hub.members mem
     WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
  ) THEN
    v_personal := list_hub.ensure_personal_group(v_uid, v_email, NULL);
  END IF;
  IF p_group_id IS NOT NULL THEN
    IF v_uid IS NULL OR NOT list_hub.is_any_member(p_group_id) THEN
      RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
    END IF;
    PERFORM list_hub.set_user_active_group(v_uid, p_group_id);
  END IF;
  hh := list_hub.active_group_id();
  SELECT * INTO m FROM list_hub.members x
   WHERE x.group_id IS NOT DISTINCT FROM hh
     AND (x.user_id = v_uid OR lower(x.email) = v_email)
   ORDER BY (x.user_id IS NOT DISTINCT FROM v_uid) DESC, x.created_at
   LIMIT 1;
  IF m.group_id IS NULL THEN
    -- Fall back to a shared group, then Personal, so a brand-new user still boots.
    SELECT mem.* INTO m FROM list_hub.members mem
      JOIN list_hub.groups g ON g.id = mem.group_id
     WHERE (mem.user_id = v_uid OR lower(mem.email) = v_email)
       AND NOT coalesce(g.is_personal, false)
     ORDER BY mem.created_at, mem.group_id
     LIMIT 1;
    IF m.group_id IS NULL THEN
      SELECT mem.* INTO m FROM list_hub.members mem
       WHERE (mem.user_id = v_uid OR lower(mem.email) = v_email)
       ORDER BY mem.created_at, mem.group_id
       LIMIT 1;
    END IF;
  END IF;
  IF m.group_id IS NULL THEN RETURN json_build_object('member', NULL); END IF;
  hh := m.group_id;
  IF v_uid IS NOT NULL THEN
    PERFORM list_hub.set_user_active_group(v_uid, hh);
  END IF;
  RETURN json_build_object(
    'member', json_build_object(
      'group_id', m.group_id, 'household_id', m.group_id, 'email', m.email,
      'display_name', m.display_name, 'role', m.role, 'user_id', m.user_id,
      'personal_group_id', v_personal
    ),
    'group', (SELECT json_build_object('id', h.id, 'name', h.name, 'archived_at', h.archived_at, 'is_personal', h.is_personal)
                FROM list_hub.groups h WHERE h.id = hh),
    'household', (SELECT json_build_object('id', h.id, 'name', h.name, 'archived_at', h.archived_at, 'is_personal', h.is_personal)
                    FROM list_hub.groups h WHERE h.id = hh),
    'groups', coalesce((
      SELECT json_agg(row_to_json(t) ORDER BY t.is_personal, t.created_at, t.id)
        FROM (
          SELECT h.id, h.name, mem.role, mem.created_at, (h.id = hh) AS active, h.archived_at,
                 coalesce(h.is_personal, false) AS is_personal
            FROM list_hub.members mem
            JOIN list_hub.groups h ON h.id = mem.group_id
           WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
        ) t
    ), '[]'::json),
    'households', coalesce((
      SELECT json_agg(row_to_json(t) ORDER BY t.is_personal, t.created_at, t.id)
        FROM (
          SELECT h.id, h.name, mem.role, mem.created_at, (h.id = hh) AS active, h.archived_at,
                 coalesce(h.is_personal, false) AS is_personal
            FROM list_hub.members mem
            JOIN list_hub.groups h ON h.id = mem.group_id
           WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
        ) t
    ), '[]'::json),
    'members', coalesce((
      SELECT json_agg(json_build_object(
               'user_id', mem.user_id, 'display_name', mem.display_name, 'role', mem.role, 'email', mem.email
             ) ORDER BY mem.created_at, mem.display_name)
        FROM list_hub.members mem
       WHERE mem.group_id = hh
    ), '[]'::json),
    'areas', coalesce((SELECT json_agg(a ORDER BY a.sort_order, a.name) FROM (
        SELECT id, name, slug, sort_order, group_id FROM list_hub.areas
         WHERE group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
      ) a), '[]'),
    'stores', coalesce((SELECT json_agg(s ORDER BY s.sort_order, s.name) FROM (
        SELECT id, slug, name, kind, sort_order, app_hint, group_id FROM list_hub.stores
         WHERE active AND group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
      ) s), '[]'),
    'lists', coalesce((SELECT json_agg(l) FROM (
        SELECT lists.id, lists.slug, lists.name, lists.kind, lists.status, lists.area_id, lists.created_at,
               lists.visibility, lists.created_by, lists.group_id,
               g.name AS group_name,
               coalesce(g.is_personal, false) AS is_personal,
               list_hub.list_is_shared_builtin(lists) AS builtin,
               coalesce((
                 SELECT json_agg(lm.user_id) FROM list_hub.list_members lm WHERE lm.list_id = lists.id
               ), '[]'::json) AS member_ids
          FROM list_hub.lists
          JOIN list_hub.groups g ON g.id = lists.group_id
         WHERE lists.group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
           AND list_hub.can_access_list(lists.id)
      ) l), '[]'),
    'items', coalesce((SELECT json_agg(i ORDER BY i.created_at) FROM (
        SELECT it.id, it.list_id, it.name, it.qty, it.notes, it.preferred_store_id, it.status, it.discreet, it.created_by, it.created_at,
               it.category, it.category_source, it.barcode, it.subsection,
               it.checked_at, it.checked_trip_id, it.checked_store_id, it.checked_store_name, it.trip_id
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
           AND l.status <> 'archived' AND it.status IN ('needed','have','checked')
           AND list_hub.can_access_list(l.id)
      ) i), '[]'),
    'history', coalesce((SELECT json_agg(h) FROM (
        SELECT min(it.name) AS name, lower(trim(it.name)) AS name_key, max(it.qty) AS qty,
               (array_agg(it.preferred_store_id ORDER BY it.created_at DESC) FILTER (WHERE it.preferred_store_id IS NOT NULL))[1] AS preferred_store_id,
               (array_agg(it.category ORDER BY it.created_at DESC) FILTER (WHERE it.category IS NOT NULL))[1] AS category,
               (array_agg(it.subsection ORDER BY it.created_at DESC) FILTER (WHERE it.subsection IS NOT NULL))[1] AS subsection,
               count(*) AS count, max(it.created_at) AS last_at
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
           AND list_hub.can_access_list(l.id)
         GROUP BY lower(trim(it.name))
         ORDER BY count(*) DESC, max(it.created_at) DESC LIMIT 400
      ) h), '[]'),
    'prefs', coalesce((SELECT json_agg(p) FROM (SELECT name_key, preferred_store_id, use_count, last_used_at FROM list_hub.item_prefs WHERE group_id = hh) p), '[]'),
    'cats', coalesce((SELECT json_object_agg(name_key, category) FROM list_hub.category_cache WHERE group_id = hh), '{}'),
    'subcats', coalesce((SELECT json_object_agg(name_key, subsection) FROM list_hub.category_cache WHERE group_id = hh AND subsection IS NOT NULL AND subsection <> ''), '{}'),
    'trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at, tr.export_target, tr.export_status, tr.group_id,
               coalesce((SELECT json_agg(ti ORDER BY ti.sort_order, ti.created_at) FROM (
                 SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at
                   FROM list_hub.trip_items
                  WHERE trip_id = tr.id
                    AND (
                      item_id IS NULL
                      OR EXISTS (
                        SELECT 1 FROM list_hub.items it
                         WHERE it.id = trip_items.item_id AND list_hub.can_access_list(it.list_id)
                      )
                    )
               ) ti), '[]') AS items
          FROM list_hub.trips tr
         WHERE tr.status = 'active'
           AND tr.group_id IN (
             SELECT mem.group_id FROM list_hub.members mem
              WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
           )
      ) t), '[]'),
    'recent_trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at, tr.group_id,
               coalesce((SELECT json_agg(ti ORDER BY ti.sort_order, ti.created_at) FROM (
                 SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at
                   FROM list_hub.trip_items
                  WHERE trip_id = tr.id
                    AND (
                      item_id IS NULL
                      OR EXISTS (
                        SELECT 1 FROM list_hub.items it
                         WHERE it.id = trip_items.item_id AND list_hub.can_access_list(it.list_id)
                      )
                    )
               ) ti), '[]') AS items
          FROM list_hub.trips tr
         WHERE tr.group_id IN (
           SELECT mem.group_id FROM list_hub.members mem
            WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
         )
         ORDER BY tr.created_at DESC LIMIT 20
      ) t), '[]'),
    'recents', coalesce((
      SELECT json_agg(row_to_json(r) ORDER BY r.checked_at DESC)
        FROM (
          SELECT id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, group_id
            FROM list_hub.recents
           WHERE group_id IN (
             SELECT mem.group_id FROM list_hub.members mem
              WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
           )
             AND (list_id IS NULL OR list_hub.can_access_list(list_id))
           ORDER BY checked_at DESC LIMIT 40
        ) r
    ), '[]'::json),
    'aisle_orders', coalesce((
      SELECT json_object_agg(store_id::text, (list_hub.effective_aisle_order(group_id, store_id) -> 'aisles'))
        FROM (
          SELECT DISTINCT s.id AS store_id, s.group_id
            FROM list_hub.stores s WHERE s.group_id = hh AND s.active
        ) x
    ), '{}'::json),
    'aisle_meta', coalesce((
      SELECT json_object_agg(store_id::text, list_hub.effective_aisle_order(group_id, store_id))
        FROM (
          SELECT DISTINCT s.id AS store_id, s.group_id
            FROM list_hub.stores s WHERE s.group_id = hh AND s.active
        ) x
    ), '{}'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_my_groups() RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text := list_hub.normalize_email(auth.jwt() ->> 'email');
  v_active uuid := list_hub.active_group_id();
BEGIN
  IF v_uid IS NULL AND v_email IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_uid IS NOT NULL AND EXISTS (
    SELECT 1 FROM list_hub.members mem
     WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
  ) THEN
    PERFORM list_hub.ensure_personal_group(v_uid, v_email, NULL);
  END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(t) ORDER BY t.is_personal, t.created_at, t.id)
    FROM (
      SELECT h.id, h.name, m.role, m.display_name, m.created_at,
             (h.id = v_active) AS active,
             coalesce(h.is_personal, false) AS is_personal
        FROM list_hub.members m
        JOIN list_hub.groups h ON h.id = m.group_id
       WHERE (m.user_id = v_uid OR lower(m.email) = v_email)
    ) t
  ), '[]'::json);
END
$$;

-- ---------------------------------------------------------------------------
-- 9. Grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION list_hub.possible_duplicates_for(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.possible_duplicates_for(uuid, text, uuid) TO service_role;

DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'list_hub.active_group_id()',
    'list_hub.group_is_personal(uuid)',
    'list_hub.list_is_shared_builtin(list_hub.lists)',
    'list_hub.ensure_personal_group(uuid,text,text)',
    'list_hub.can_access_list(uuid)',
    'list_hub.store_id_in_group(uuid,uuid)',
    'list_hub.list_visible_to_group_token(uuid)',
    'public.lh_agent_recents(uuid,uuid,integer)',
    'public.lh_accept_invite(text,text)',
    'public.lh_create_own_group(text,text)',
    'public.lh_rename_group(text,uuid)',
    'public.lh_archive_group(boolean,uuid)',
    'public.lh_delete_group(uuid)',
    'public.lh_create_list(text,text,uuid,uuid,text,uuid[])',
    'public.lh_set_list_access(uuid,text,uuid[])',
    'public.lh_rename_list(uuid,text)',
    'public.lh_archive_list(uuid,boolean)',
    'public.lh_delete_list(uuid)',
    'public.lh_move_list(uuid,uuid,text)',
    'public.lh_bootstrap(uuid,uuid)',
    'public.lh_my_groups()'
  ]
  LOOP
    BEGIN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
      IF fn LIKE 'public.lh_agent_%' THEN
        EXECUTE format('GRANT ALL ON FUNCTION %s TO service_role', fn);
      ELSE
        EXECUTE format('GRANT ALL ON FUNCTION %s TO authenticated', fn);
        EXECUTE format('GRANT ALL ON FUNCTION %s TO service_role', fn);
      END IF;
    EXCEPTION WHEN undefined_function THEN
      NULL;
    END;
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION list_hub.members_guard_personal() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.members_guard_personal() TO postgres, service_role;
REVOKE ALL ON FUNCTION list_hub.members_ensure_personal() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.members_ensure_personal() TO postgres, service_role;
REVOKE ALL ON FUNCTION list_hub.invites_guard_personal() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.invites_guard_personal() TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
