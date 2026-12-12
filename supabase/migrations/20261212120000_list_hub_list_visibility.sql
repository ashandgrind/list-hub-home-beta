-- Per-list visibility: group (everyone in the group), private (creator only),
-- selected (creator + explicit members). Default is group so existing lists
-- stay shared. Built-in List and Wishlist cannot be restricted.
-- Enforce on RLS, SECURITY DEFINER RPCs (lh_bootstrap), and related rows
-- (items, finds, trip items, recents). Do not apply to production until asked.

-- ---------------------------------------------------------------------------
-- 1. Columns, join table, backfill
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.lists
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS visibility text;

UPDATE list_hub.lists
   SET visibility = 'group'
 WHERE visibility IS NULL;

ALTER TABLE list_hub.lists
  ALTER COLUMN visibility SET DEFAULT 'group',
  ALTER COLUMN visibility SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'lists_visibility_check'
       AND conrelid = 'list_hub.lists'::regclass
  ) THEN
    ALTER TABLE list_hub.lists
      ADD CONSTRAINT lists_visibility_check
      CHECK (visibility = ANY (ARRAY['group'::text, 'private'::text, 'selected'::text]));
  END IF;
END
$$;

COMMENT ON COLUMN list_hub.lists.created_by IS 'auth.users id of the member who created the list. Null on legacy and system-created (built-in) lists.';
COMMENT ON COLUMN list_hub.lists.visibility IS 'group = every group member (default). private = creator only. selected = creator plus list_hub.list_members.';

-- Best-effort owner stamp for custom lists that have no creator yet.
UPDATE list_hub.lists l
   SET created_by = (
     SELECT m.user_id
       FROM list_hub.members m
      WHERE m.group_id = l.group_id
        AND m.role = 'owner'
        AND m.user_id IS NOT NULL
      ORDER BY m.created_at, m.user_id
      LIMIT 1
   )
 WHERE l.created_by IS NULL
   AND l.slug NOT IN ('list', 'wish');

CREATE TABLE IF NOT EXISTS list_hub.list_members (
  list_id uuid NOT NULL REFERENCES list_hub.lists(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY (list_id, user_id)
);

CREATE INDEX IF NOT EXISTS list_members_user_id_idx ON list_hub.list_members (user_id);

COMMENT ON TABLE list_hub.list_members IS 'Extra members for visibility=selected lists. The creator always has access and does not need a row here.';

ALTER TABLE list_hub.list_members ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, DELETE ON TABLE list_hub.list_members TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Access helpers (SECURITY DEFINER so RLS on lists/list_members does not recurse)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.list_is_builtin(p_slug text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT lower(trim(coalesce(p_slug, ''))) IN ('list', 'wish', 'needs');
$$;

CREATE OR REPLACE FUNCTION list_hub.list_visible_to_user(p_list list_hub.lists, p_uid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT p_list.id IS NOT NULL
     AND (
       p_list.visibility = 'group'
       OR (p_uid IS NOT NULL AND p_list.created_by IS NOT DISTINCT FROM p_uid)
       OR (
         p_list.visibility = 'selected'
         AND p_uid IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM list_hub.list_members lm
            WHERE lm.list_id = p_list.id AND lm.user_id = p_uid
         )
       )
     );
$$;

CREATE OR REPLACE FUNCTION list_hub.can_access_list(p_list_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM list_hub.lists l
     WHERE l.id = p_list_id
       AND list_hub.is_member(l.group_id)
       AND list_hub.list_visible_to_user(l, auth.uid())
  );
$$;

-- Membership in any of the caller's groups (for RPCs that take p_group_id).
CREATE OR REPLACE FUNCTION list_hub.member_can_see_list(p_list_id uuid) RETURNS boolean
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

CREATE OR REPLACE FUNCTION list_hub.can_manage_list_access(p_list_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM list_hub.lists l
     WHERE l.id = p_list_id
       AND list_hub.is_any_member(l.group_id)
       AND (
         (auth.uid() IS NOT NULL AND l.created_by IS NOT DISTINCT FROM auth.uid())
         OR (
           l.created_by IS NULL
           AND EXISTS (
             SELECT 1 FROM list_hub.members m
              WHERE m.group_id = l.group_id
                AND m.role = 'owner'
                AND (m.user_id = auth.uid()
                     OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
           )
         )
         OR list_hub.is_admin()
       )
  );
$$;

CREATE OR REPLACE FUNCTION list_hub.replace_list_members(p_list_id uuid, p_member_ids uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_list list_hub.lists;
BEGIN
  SELECT * INTO v_list FROM list_hub.lists WHERE id = p_list_id;
  IF v_list.id IS NULL THEN RETURN; END IF;
  DELETE FROM list_hub.list_members WHERE list_id = p_list_id;
  IF v_list.visibility <> 'selected' THEN RETURN; END IF;
  INSERT INTO list_hub.list_members (list_id, user_id)
  SELECT DISTINCT p_list_id, u
    FROM unnest(coalesce(p_member_ids, ARRAY[]::uuid[])) AS u
    JOIN list_hub.members m ON m.group_id = v_list.group_id AND m.user_id = u
   WHERE u IS NOT NULL
     AND u IS DISTINCT FROM v_list.created_by;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.lists_guard_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF list_hub.list_is_builtin(NEW.slug) THEN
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
    IF list_hub.list_is_builtin(NEW.slug) AND NEW.visibility IS DISTINCT FROM 'group' THEN
      RAISE EXCEPTION 'The shared List and Wishlist stay visible to everyone in the group' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS lists_guard_access ON list_hub.lists;
CREATE TRIGGER lists_guard_access
  BEFORE INSERT OR UPDATE OF visibility, created_by, slug ON list_hub.lists
  FOR EACH ROW EXECUTE FUNCTION list_hub.lists_guard_access();

REVOKE ALL ON FUNCTION list_hub.list_is_builtin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.list_is_builtin(text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.list_visible_to_user(list_hub.lists, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.list_visible_to_user(list_hub.lists, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.can_access_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.can_access_list(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.member_can_see_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.member_can_see_list(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.can_manage_list_access(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.can_manage_list_access(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.replace_list_members(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.replace_list_members(uuid, uuid[]) TO authenticated, service_role;
REVOKE ALL ON FUNCTION list_hub.lists_guard_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_hub.lists_guard_access() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. RLS
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS lists_member ON list_hub.lists;
CREATE POLICY lists_select ON list_hub.lists FOR SELECT TO authenticated
  USING (list_hub.can_access_list(id));
CREATE POLICY lists_insert ON list_hub.lists FOR INSERT TO authenticated
  WITH CHECK (list_hub.is_member(group_id));
CREATE POLICY lists_update ON list_hub.lists FOR UPDATE TO authenticated
  USING (list_hub.can_access_list(id))
  WITH CHECK (list_hub.can_access_list(id) OR list_hub.can_manage_list_access(id));
CREATE POLICY lists_delete ON list_hub.lists FOR DELETE TO authenticated
  USING (list_hub.can_access_list(id));

DROP POLICY IF EXISTS items_member ON list_hub.items;
CREATE POLICY items_member ON list_hub.items TO authenticated
  USING (list_hub.can_access_list(list_id))
  WITH CHECK (list_hub.can_access_list(list_id));

DROP POLICY IF EXISTS list_members_select ON list_hub.list_members;
DROP POLICY IF EXISTS list_members_write ON list_hub.list_members;
CREATE POLICY list_members_select ON list_hub.list_members FOR SELECT TO authenticated
  USING (list_hub.can_access_list(list_id));
CREATE POLICY list_members_insert ON list_hub.list_members FOR INSERT TO authenticated
  WITH CHECK (list_hub.can_manage_list_access(list_id));
CREATE POLICY list_members_delete ON list_hub.list_members FOR DELETE TO authenticated
  USING (list_hub.can_manage_list_access(list_id));

DROP POLICY IF EXISTS finds_member ON list_hub.finds;
CREATE POLICY finds_member ON list_hub.finds TO authenticated
  USING (EXISTS (
    SELECT 1 FROM list_hub.items i WHERE i.id = finds.item_id AND list_hub.can_access_list(i.list_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM list_hub.items i WHERE i.id = finds.item_id AND list_hub.can_access_list(i.list_id)
  ));

DROP POLICY IF EXISTS find_requests_member ON list_hub.find_requests;
CREATE POLICY find_requests_member ON list_hub.find_requests TO authenticated
  USING (EXISTS (
    SELECT 1 FROM list_hub.items i WHERE i.id = find_requests.item_id AND list_hub.can_access_list(i.list_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM list_hub.items i WHERE i.id = find_requests.item_id AND list_hub.can_access_list(i.list_id)
  ));

DROP POLICY IF EXISTS recents_member ON list_hub.recents;
CREATE POLICY recents_member ON list_hub.recents TO authenticated
  USING (
    list_hub.is_member(group_id)
    AND (list_id IS NULL OR list_hub.can_access_list(list_id))
  )
  WITH CHECK (
    list_hub.is_member(group_id)
    AND (list_id IS NULL OR list_hub.can_access_list(list_id))
  );

DROP POLICY IF EXISTS trip_items_member ON list_hub.trip_items;
CREATE POLICY trip_items_member ON list_hub.trip_items TO authenticated
  USING (
    list_hub.is_member(group_id)
    AND (
      item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM list_hub.items i
         WHERE i.id = trip_items.item_id AND list_hub.can_access_list(i.list_id)
      )
    )
  )
  WITH CHECK (
    list_hub.is_member(group_id)
    AND (
      item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM list_hub.items i
         WHERE i.id = trip_items.item_id AND list_hub.can_access_list(i.list_id)
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Views
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.lh_lists WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    slug,
    name,
    kind,
    status,
    notes,
    finalized_at,
    created_at,
    updated_at,
    area_id,
    created_by,
    visibility
   FROM list_hub.lists;

CREATE OR REPLACE VIEW public.lh_list_members WITH (security_invoker='true') AS
 SELECT list_id, user_id, created_at
   FROM list_hub.list_members;

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_lists TO authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE public.lh_list_members TO authenticated, service_role;

CREATE OR REPLACE FUNCTION list_hub.lists_view_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE v_id uuid; v_gid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM list_hub.lists WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  v_gid := list_hub.gid_of(NEW.group_id, NEW.household_id);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO list_hub.lists (
      id, group_id, slug, name, kind, status, notes, finalized_at, created_at, updated_at, area_id,
      created_by, visibility)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.slug, NEW.name, NEW.kind,
      coalesce(NEW.status, 'open'), NEW.notes, NEW.finalized_at,
      coalesce(NEW.created_at, now()), coalesce(NEW.updated_at, now()), NEW.area_id,
      NEW.created_by, coalesce(NEW.visibility, 'group'))
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.lists SET
    group_id = v_gid, slug = coalesce(NEW.slug, slug), name = NEW.name, kind = coalesce(NEW.kind, kind),
    status = coalesce(NEW.status, status), notes = NEW.notes, finalized_at = NEW.finalized_at,
    updated_at = coalesce(NEW.updated_at, now()), area_id = NEW.area_id,
    created_by = coalesce(NEW.created_by, created_by),
    visibility = coalesce(NEW.visibility, visibility)
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- 5. Create / set access / members RPC
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_create_list(text, text, uuid, uuid);

CREATE FUNCTION public.lh_create_list(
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
  IF list_hub.list_is_builtin(v_row.slug) AND v_vis IS DISTINCT FROM 'group' THEN
    RAISE EXCEPTION 'The shared List and Wishlist stay visible to everyone in the group' USING ERRCODE = '22023';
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
    'created_by', v_row.created_by,
    'member_ids', coalesce((
      SELECT json_agg(lm.user_id) FROM list_hub.list_members lm WHERE lm.list_id = v_row.id
    ), '[]'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_group_members(p_group_id uuid DEFAULT NULL::uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_gid uuid := coalesce(p_group_id, list_hub.active_group_id());
BEGIN
  IF v_gid IS NULL OR NOT list_hub.is_any_member(v_gid) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT json_agg(json_build_object(
             'user_id', m.user_id,
             'display_name', m.display_name,
             'role', m.role,
             'email', m.email
           ) ORDER BY m.created_at, m.display_name)
      FROM list_hub.members m
     WHERE m.group_id = v_gid
  ), '[]'::json);
END
$$;

-- Restrict rename/archive/delete of hidden lists; keep group-list behavior.
CREATE OR REPLACE FUNCTION public.lh_rename_list(p_id uuid, p_name text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.lists;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id AND group_id = v_member.group_id;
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
  v_member list_hub.members;
  v_row list_hub.lists;
  v_status text := CASE WHEN coalesce(p_archived, true) THEN 'archived' ELSE 'open' END;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id AND group_id = v_member.group_id;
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
  v_member list_hub.members;
  v_row list_hub.lists;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM list_hub.lists WHERE id = p_id AND group_id = v_member.group_id;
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

CREATE OR REPLACE FUNCTION public.lh_create_agent_token(
  name text,
  p_capability text DEFAULT 'write'::text,
  p_list_id uuid DEFAULT NULL::uuid,
  p_group_id uuid DEFAULT NULL::uuid
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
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
     WHERE l.id = p_list_id AND l.group_id = v_member.group_id AND l.status <> 'archived'
       AND list_hub.member_can_see_list(l.id);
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
$$;

-- ---------------------------------------------------------------------------
-- 6. Bootstrap, recents, trip detail: hide inaccessible lists and items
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
BEGIN
  p_group_id := coalesce(p_group_id, p_household_id);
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
  IF m.group_id IS NULL THEN RETURN json_build_object('member', NULL); END IF;
  hh := m.group_id;
  IF v_uid IS NOT NULL THEN
    PERFORM list_hub.set_user_active_group(v_uid, hh);
  END IF;
  RETURN json_build_object(
    'member', json_build_object('group_id', m.group_id, 'household_id', m.group_id, 'email', m.email, 'display_name', m.display_name, 'role', m.role, 'user_id', m.user_id),
    'group', (SELECT json_build_object('id', h.id, 'name', h.name, 'archived_at', h.archived_at) FROM list_hub.groups h WHERE h.id = hh),
    'household', (SELECT json_build_object('id', h.id, 'name', h.name, 'archived_at', h.archived_at) FROM list_hub.groups h WHERE h.id = hh),
    'groups', coalesce((
      SELECT json_agg(row_to_json(t) ORDER BY t.created_at, t.id)
        FROM (
          SELECT h.id, h.name, mem.role, mem.created_at, (h.id = hh) AS active, h.archived_at
            FROM list_hub.members mem
            JOIN list_hub.groups h ON h.id = mem.group_id
           WHERE mem.user_id = v_uid OR lower(mem.email) = v_email
        ) t
    ), '[]'::json),
    'households', coalesce((
      SELECT json_agg(row_to_json(t) ORDER BY t.created_at, t.id)
        FROM (
          SELECT h.id, h.name, mem.role, mem.created_at, (h.id = hh) AS active, h.archived_at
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
        SELECT id, name, slug, sort_order FROM list_hub.areas WHERE group_id = hh
      ) a), '[]'),
    'stores', coalesce((SELECT json_agg(s ORDER BY s.sort_order, s.name) FROM (
        SELECT id, slug, name, kind, sort_order, app_hint FROM list_hub.stores WHERE group_id = hh AND active
      ) s), '[]'),
    'lists', coalesce((SELECT json_agg(l) FROM (
        SELECT id, slug, name, kind, status, area_id, created_at, visibility, created_by,
               list_hub.list_is_builtin(slug) AS builtin,
               coalesce((
                 SELECT json_agg(lm.user_id) FROM list_hub.list_members lm WHERE lm.list_id = lists.id
               ), '[]'::json) AS member_ids
          FROM list_hub.lists
         WHERE group_id = hh AND list_hub.can_access_list(id)
      ) l), '[]'),
    'items', coalesce((SELECT json_agg(i ORDER BY i.created_at) FROM (
        SELECT it.id, it.list_id, it.name, it.qty, it.notes, it.preferred_store_id, it.status, it.discreet, it.created_by, it.created_at,
               it.category, it.category_source, it.barcode, it.subsection,
               it.checked_at, it.checked_trip_id, it.checked_store_id, it.checked_store_name, it.trip_id
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id = hh AND l.status <> 'archived' AND it.status IN ('needed','have','checked')
           AND list_hub.can_access_list(l.id)
      ) i), '[]'),
    'history', coalesce((SELECT json_agg(h) FROM (
        SELECT min(it.name) AS name, lower(trim(it.name)) AS name_key, max(it.qty) AS qty,
               (array_agg(it.preferred_store_id ORDER BY it.created_at DESC) FILTER (WHERE it.preferred_store_id IS NOT NULL))[1] AS preferred_store_id,
               (array_agg(it.category ORDER BY it.created_at DESC) FILTER (WHERE it.category IS NOT NULL))[1] AS category,
               (array_agg(it.subsection ORDER BY it.created_at DESC) FILTER (WHERE it.subsection IS NOT NULL))[1] AS subsection,
               count(*) AS count, max(it.created_at) AS last_at
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id = hh AND list_hub.can_access_list(l.id)
         GROUP BY lower(trim(it.name))
         ORDER BY count(*) DESC, max(it.created_at) DESC LIMIT 400
      ) h), '[]'),
    'prefs', coalesce((SELECT json_agg(p) FROM (SELECT name_key, preferred_store_id, use_count, last_used_at FROM list_hub.item_prefs WHERE group_id = hh) p), '[]'),
    'cats', coalesce((SELECT json_object_agg(name_key, category) FROM list_hub.category_cache WHERE group_id = hh), '{}'),
    'subcats', coalesce((SELECT json_object_agg(name_key, subsection) FROM list_hub.category_cache WHERE group_id = hh AND subsection IS NOT NULL AND subsection <> ''), '{}'),
    'trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at, tr.export_target, tr.export_status,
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
          FROM list_hub.trips tr WHERE tr.group_id = hh AND tr.status = 'active'
      ) t), '[]'),
    'recent_trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at,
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
          FROM list_hub.trips tr WHERE tr.group_id = hh
         ORDER BY tr.created_at DESC LIMIT 20
      ) t), '[]'),
    'recents', coalesce((
      SELECT json_agg(row_to_json(r) ORDER BY r.checked_at DESC)
        FROM (
          SELECT id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id
            FROM list_hub.recents
           WHERE group_id = hh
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

CREATE OR REPLACE FUNCTION public.lh_recents(p_limit integer DEFAULT 40) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_limit int := greatest(1, least(coalesce(p_limit, 40), 80));
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((
    SELECT json_agg(row_to_json(r) ORDER BY r.checked_at DESC)
      FROM (
        SELECT id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, created_by
          FROM list_hub.recents
         WHERE group_id = v_member.group_id
           AND (list_id IS NULL OR list_hub.can_access_list(list_id))
         ORDER BY checked_at DESC
         LIMIT v_limit
      ) r
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_trip_detail(p_trip uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_trip list_hub.trips;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_trip FROM list_hub.trips WHERE id = p_trip AND group_id = v_member.group_id;
  IF v_trip.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object(
    'id', v_trip.id, 'store_id', v_trip.store_id, 'store_name', v_trip.store_name,
    'status', v_trip.status, 'created_by', v_trip.created_by, 'created_at', v_trip.created_at,
    'completed_at', v_trip.completed_at, 'notes', v_trip.notes,
    'items', coalesce((
      SELECT json_agg(row_to_json(ti) ORDER BY ti.sort_order, ti.created_at)
        FROM (
          SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at,
                 item_removed, (item_id IS NULL AND NOT item_removed) AS one_off
            FROM list_hub.trip_items
           WHERE trip_id = v_trip.id
             AND (
               item_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM list_hub.items i
                  WHERE i.id = trip_items.item_id AND list_hub.can_access_list(i.list_id)
               )
             )
        ) ti
    ), '[]'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION list_hub.due_find_requests() RETURNS TABLE(
  id uuid, group_id uuid, household_id uuid, item_id uuid, item_name text, item_notes text,
  target_price numeric, preferred_source text, product_links jsonb, frequency text, max_price numeric,
  condition_pref text, notes text, status text, requested_by text, last_run_at timestamp with time zone,
  next_run_at timestamp with time zone, created_at timestamp with time zone
)
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT
    r.id, r.group_id, r.group_id AS household_id, r.item_id,
    i.name AS item_name, i.notes AS item_notes, i.target_price, i.preferred_source, i.product_links,
    r.frequency, r.max_price, r.condition_pref, r.notes, r.status, r.requested_by,
    r.last_run_at, r.next_run_at, r.created_at
  FROM list_hub.find_requests r
  JOIN list_hub.items i ON i.id = r.item_id
  JOIN list_hub.lists l ON l.id = i.list_id
  WHERE (
      r.status = 'pending'
      OR (r.status = 'active' AND r.next_run_at IS NOT NULL AND r.next_run_at <= now())
    )
    AND (
      list_hub.actor_is_service_role()
      OR list_hub.is_member(r.group_id)
      OR current_user IN ('postgres', 'supabase_admin')
    )
    AND (
      list_hub.actor_is_service_role()
      OR current_user IN ('postgres', 'supabase_admin')
      OR list_hub.can_access_list(l.id)
    )
  ORDER BY r.next_run_at NULLS FIRST, r.created_at;
$$;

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
  v_list list_hub.lists;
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
  SELECT l.* INTO v_list
    FROM list_hub.items i
    JOIN list_hub.lists l ON l.id = i.list_id
   WHERE i.id = NEW.item_id;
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
    AND (NEW.assigned_token_id IS NULL OR t.id = NEW.assigned_token_id)
    AND (t.list_id IS NOT NULL OR coalesce(v_list.visibility, 'group') = 'group');

  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- 7. Grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lh_create_list(text,text,uuid,uuid,text,uuid[])',
    'public.lh_set_list_access(uuid,text,uuid[])',
    'public.lh_group_members(uuid)',
    'public.lh_rename_list(uuid,text)',
    'public.lh_archive_list(uuid,boolean)',
    'public.lh_delete_list(uuid)',
    'public.lh_create_agent_token(text,text,uuid,uuid)',
    'public.lh_bootstrap(uuid,uuid)',
    'public.lh_recents(integer)',
    'public.lh_trip_detail(uuid)'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
    EXECUTE format('GRANT ALL ON FUNCTION %s TO authenticated', fn);
    EXECUTE format('GRANT ALL ON FUNCTION %s TO service_role', fn);
  END LOOP;
END
$$;

NOTIFY pgrst, 'reload schema';
