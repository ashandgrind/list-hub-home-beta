-- Agent API parity: service role (lh-agent-api) can see trips the same way it sees finds,
-- list/write group invites without a member JWT, and create lists/areas/stores/invites
-- for the token's group. No token or password management.

CREATE OR REPLACE VIEW public.lh_trips WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    store_id,
    store_name,
    status,
    created_by,
    created_at,
    completed_at,
    export_target,
    export_status,
    export_payload,
    notes
   FROM list_hub.trips
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

CREATE OR REPLACE VIEW public.lh_trip_items WITH (security_invoker='true') AS
 SELECT id,
    trip_id,
    group_id,
    group_id AS household_id,
    item_id,
    name,
    qty,
    category,
    checked,
    checked_at,
    sort_order,
    created_at,
    subsection
   FROM list_hub.trip_items
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

DROP TRIGGER IF EXISTS lh_trips_write ON public.lh_trips;
CREATE TRIGGER lh_trips_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trips FOR EACH ROW EXECUTE FUNCTION list_hub.trips_view_write();
DROP TRIGGER IF EXISTS lh_trip_items_write ON public.lh_trip_items;
CREATE TRIGGER lh_trip_items_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trip_items FOR EACH ROW EXECUTE FUNCTION list_hub.trip_items_view_write();

CREATE VIEW public.lh_group_invites WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    token_hash,
    email,
    display_name,
    role,
    created_by_user,
    created_by_name,
    created_at,
    expires_at,
    used_at,
    used_by,
    used_by_email,
    cancelled_at,
    cancelled_by
   FROM list_hub.group_invites
  WHERE list_hub.actor_is_service_role();

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_group_invites TO service_role;
REVOKE ALL ON TABLE public.lh_group_invites FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.lh_agent_repurchase(p_group_id uuid) RETURNS json
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT coalesce((SELECT json_agg(row_to_json(r)) FROM list_hub.repurchase_stats(p_group_id) r), '[]'::json);
$$;

CREATE FUNCTION public.lh_agent_repurchase_signal(p_group_id uuid, p_name text, p_kind text DEFAULT 'add'::text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  k text := list_hub.purchase_name_key(p_name);
  r list_hub.repurchase_overrides;
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RETURN json_build_object('ok', false); END IF;
  INSERT INTO list_hub.repurchase_overrides AS o (group_id, name_key, factor, signals, last_signal, updated_at)
  VALUES (p_group_id, k, 0.7, 1, left(coalesce(p_kind, 'add'), 32), now())
  ON CONFLICT (group_id, name_key) DO UPDATE
    SET factor = greatest(0.1, round(o.factor * 0.7, 3)), signals = o.signals + 1, last_signal = excluded.last_signal, updated_at = now()
  RETURNING * INTO r;
  RETURN json_build_object('ok', true, 'name_key', r.name_key, 'factor', r.factor, 'signals', r.signals);
END
$$;

CREATE FUNCTION public.lh_agent_create_area(p_group_id uuid, p_name text, p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_slug text;
  v_n int := 2;
  v_count int;
  v_row list_hub.areas;
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023'; END IF;
  SELECT count(*) INTO v_count FROM list_hub.areas a WHERE a.group_id = p_group_id;
  IF v_count >= 20 THEN RAISE EXCEPTION 'too_many_areas' USING ERRCODE = '54000'; END IF;
  v_slug := list_hub.slugify(v_name);
  WHILE EXISTS (SELECT 1 FROM list_hub.areas a WHERE a.group_id = p_group_id AND a.slug = v_slug) LOOP
    v_slug := left(list_hub.slugify(v_name), 44) || '-' || v_n;
    v_n := v_n + 1;
  END LOOP;
  INSERT INTO list_hub.areas (group_id, name, slug, sort_order)
  VALUES (p_group_id, v_name, v_slug, v_count)
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'sort_order', v_row.sort_order, 'created_by', nullif(p_by, ''));
END
$$;

CREATE FUNCTION public.lh_agent_rename_area(p_group_id uuid, p_id uuid, p_name text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.areas;
BEGIN
  IF v_name = '' THEN RAISE EXCEPTION 'area name is required' USING ERRCODE = '22023'; END IF;
  UPDATE list_hub.areas SET name = v_name WHERE id = p_id AND group_id = p_group_id RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug);
END
$$;

CREATE FUNCTION public.lh_agent_create_list(p_group_id uuid, p_name text, p_kind text DEFAULT 'needs', p_area_id uuid DEFAULT NULL, p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_kind text := lower(trim(coalesce(p_kind, 'needs')));
  v_area uuid;
  v_count int;
  v_row list_hub.lists;
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'list name is required' USING ERRCODE = '22023'; END IF;
  IF v_kind = 'grocery' THEN v_kind := 'needs'; END IF;
  IF v_kind NOT IN ('needs', 'wish', 'watch', 'other') THEN
    RAISE EXCEPTION 'kind must be needs, wish, or other' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM list_hub.lists l WHERE l.group_id = p_group_id AND l.status <> 'archived';
  IF v_count >= 30 THEN RAISE EXCEPTION 'too_many_lists' USING ERRCODE = '54000'; END IF;
  IF p_area_id IS NOT NULL THEN
    SELECT a.id INTO v_area FROM list_hub.areas a WHERE a.id = p_area_id AND a.group_id = p_group_id;
    IF v_area IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  ELSE
    v_area := list_hub.home_area(p_group_id);
  END IF;
  INSERT INTO list_hub.lists (group_id, slug, name, kind, status, area_id)
  VALUES (p_group_id, list_hub.unique_list_slug(p_group_id, v_name), v_name, v_kind, 'open', v_area)
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'kind', v_row.kind,
    'area_id', v_row.area_id, 'created_by', nullif(p_by, ''));
END
$$;

CREATE FUNCTION public.lh_agent_create_store(p_group_id uuid, p_name text, p_kind text DEFAULT 'other', p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_kind text := left(trim(coalesce(nullif(p_kind, ''), 'other')), 32);
  v_slug text;
  v_n int := 2;
  v_count int;
  v_row list_hub.stores;
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'store name is required' USING ERRCODE = '22023'; END IF;
  SELECT count(*) INTO v_count FROM list_hub.stores s WHERE s.group_id = p_group_id;
  IF v_count >= 40 THEN RAISE EXCEPTION 'too_many_stores' USING ERRCODE = '54000'; END IF;
  v_slug := list_hub.slugify(v_name);
  IF v_slug = '' THEN v_slug := 'store'; END IF;
  WHILE EXISTS (SELECT 1 FROM list_hub.stores s WHERE s.group_id = p_group_id AND s.slug = v_slug) LOOP
    v_slug := left(list_hub.slugify(v_name), 44) || '-' || v_n;
    v_n := v_n + 1;
  END LOOP;
  INSERT INTO list_hub.stores (group_id, name, slug, kind, sort_order, active)
  VALUES (p_group_id, v_name, v_slug, v_kind, 50, true)
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'kind', v_row.kind, 'created_by', nullif(p_by, ''));
END
$$;

CREATE FUNCTION public.lh_agent_set_aisle_order(p_group_id uuid, p_store_id uuid, p_aisles jsonb, p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_store list_hub.stores;
  v_aisles jsonb;
BEGIN
  SELECT * INTO v_store FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_store.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  IF p_aisles IS NULL OR jsonb_typeof(p_aisles) <> 'array' THEN
    RAISE EXCEPTION 'aisles must be an array' USING ERRCODE = '22023';
  END IF;
  v_aisles := (
    SELECT coalesce(jsonb_agg(to_jsonb(left(trim(value #>> '{}'), 60)) ORDER BY ordinality), '[]'::jsonb)
    FROM jsonb_array_elements(p_aisles) WITH ORDINALITY
    WHERE length(trim(value #>> '{}')) > 0
  );
  IF jsonb_array_length(v_aisles) > 40 THEN RAISE EXCEPTION 'too_many_aisles' USING ERRCODE = '54000'; END IF;
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by)
  VALUES (p_group_id, p_store_id, v_aisles, now(), left(coalesce(p_by, ''), 80))
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN json_build_object('ok', true, 'store_id', p_store_id, 'aisles', v_aisles, 'updated_by', nullif(p_by, ''));
END
$$;

CREATE FUNCTION public.lh_agent_create_invite(p_group_id uuid, p_email text DEFAULT NULL, p_display_name text DEFAULT NULL, p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_email text := list_hub.normalize_email(p_email);
  v_pending int;
  v_raw text;
  v_token text;
  v_row list_hub.group_invites;
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_email IS NOT NULL AND v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'that email does not look right' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NOT NULL AND list_hub.email_is_member_of(v_email, p_group_id) THEN
    RAISE EXCEPTION 'already_member' USING ERRCODE = '23505';
  END IF;
  SELECT count(*) INTO v_pending FROM list_hub.group_invites i
   WHERE i.group_id = p_group_id AND list_hub.invite_status(i) = 'pending';
  IF v_pending >= 20 THEN RAISE EXCEPTION 'too_many_invites' USING ERRCODE = '54000'; END IF;
  IF v_email IS NOT NULL THEN
    UPDATE list_hub.group_invites i SET cancelled_at = now()
     WHERE i.group_id = p_group_id AND i.email = v_email
       AND i.used_at IS NULL AND i.cancelled_at IS NULL;
  END IF;
  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lhi_' || v_raw;
  INSERT INTO list_hub.group_invites (group_id, token_hash, email, display_name, role, created_by_name)
  VALUES (p_group_id, list_hub.agent_token_hash(v_token), v_email,
          nullif(left(trim(coalesce(p_display_name, '')), 80), ''), 'member', left(coalesce(p_by, 'agent'), 80))
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'token', v_token, 'email', v_row.email, 'display_name', v_row.display_name,
    'role', v_row.role, 'expires_at', v_row.expires_at, 'created_by', v_row.created_by_name);
END
$$;

CREATE FUNCTION public.lh_agent_cancel_invite(p_group_id uuid, p_invite_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE v_row list_hub.group_invites;
BEGIN
  UPDATE list_hub.group_invites
     SET cancelled_at = now()
   WHERE id = p_invite_id AND group_id = p_group_id AND cancelled_at IS NULL AND used_at IS NULL
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'status', 'cancelled');
END
$$;

CREATE FUNCTION public.lh_agent_resend_invite(p_group_id uuid, p_invite_id uuid, p_by text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_row list_hub.group_invites;
  v_raw text;
  v_token text;
BEGIN
  SELECT * INTO v_row FROM list_hub.group_invites WHERE id = p_invite_id AND group_id = p_group_id;
  IF v_row.id IS NULL OR v_row.used_at IS NOT NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  v_raw := encode(extensions.gen_random_bytes(32), 'base64');
  v_raw := replace(replace(replace(v_raw, '+', '-'), '/', '_'), '=', '');
  v_token := 'lhi_' || v_raw;
  UPDATE list_hub.group_invites
     SET token_hash = list_hub.agent_token_hash(v_token),
         cancelled_at = NULL,
         expires_at = now() + '7 days'::interval,
         created_by_name = coalesce(nullif(left(trim(coalesce(p_by, '')), 80), ''), created_by_name)
   WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'token', v_token, 'email', v_row.email, 'display_name', v_row.display_name,
    'expires_at', v_row.expires_at, 'created_by', v_row.created_by_name);
END
$$;

REVOKE ALL ON FUNCTION public.lh_agent_repurchase(uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_repurchase(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_repurchase_signal(uuid, text, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_repurchase_signal(uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_create_area(uuid, text, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_create_area(uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_rename_area(uuid, uuid, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_rename_area(uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_create_list(uuid, text, text, uuid, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_create_list(uuid, text, text, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_create_store(uuid, text, text, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_create_store(uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_set_aisle_order(uuid, uuid, jsonb, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_set_aisle_order(uuid, uuid, jsonb, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_create_invite(uuid, text, text, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_create_invite(uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_cancel_invite(uuid, uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_cancel_invite(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_resend_invite(uuid, uuid, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_resend_invite(uuid, uuid, text) TO service_role;

CREATE FUNCTION public.lh_agent_create_trip(p_group_id uuid, p_store_id uuid, p_store_name text, p_by text DEFAULT NULL, p_notes text DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_store list_hub.stores;
  v_row list_hub.trips;
BEGIN
  SELECT * INTO v_store FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_store.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO list_hub.trips (group_id, store_id, store_name, status, created_by, notes)
  VALUES (p_group_id, v_store.id, coalesce(nullif(trim(p_store_name), ''), v_store.name), 'active', left(coalesce(p_by, ''), 80), nullif(left(trim(coalesce(p_notes, '')), 240), ''))
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'id', v_row.id, 'store_id', v_row.store_id, 'store_name', v_row.store_name, 'status', v_row.status,
    'created_by', v_row.created_by, 'created_at', v_row.created_at, 'notes', v_row.notes);
END
$$;

CREATE FUNCTION public.lh_agent_add_trip_item(p_group_id uuid, p_trip_id uuid, p_item_id uuid, p_sort integer DEFAULT 0) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_trip list_hub.trips;
  v_item list_hub.items;
  v_list list_hub.lists;
  v_row list_hub.trip_items;
BEGIN
  SELECT * INTO v_trip FROM list_hub.trips WHERE id = p_trip_id AND group_id = p_group_id;
  IF v_trip.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_trip.status <> 'active' THEN RAISE EXCEPTION 'Trip is not active' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_item FROM list_hub.items WHERE id = p_item_id;
  IF v_item.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO v_list FROM list_hub.lists WHERE id = v_item.list_id AND group_id = p_group_id;
  IF v_list.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  IF EXISTS (SELECT 1 FROM list_hub.trip_items ti WHERE ti.trip_id = p_trip_id AND ti.item_id = p_item_id) THEN
    SELECT * INTO v_row FROM list_hub.trip_items WHERE trip_id = p_trip_id AND item_id = p_item_id;
    RETURN json_build_object('ok', true, 'id', v_row.id, 'item_id', v_row.item_id, 'duplicate', true);
  END IF;
  INSERT INTO list_hub.trip_items (trip_id, group_id, item_id, name, qty, category, subsection, sort_order)
  VALUES (p_trip_id, p_group_id, v_item.id, v_item.name, v_item.qty, v_item.category, v_item.subsection, coalesce(p_sort, 0))
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'item_id', v_row.item_id, 'name', v_row.name);
END
$$;

CREATE FUNCTION public.lh_agent_upsert_pref(p_group_id uuid, p_name text, p_store_id uuid DEFAULT NULL) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  k text := list_hub.purchase_name_key(p_name);
  r list_hub.item_prefs;
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RAISE EXCEPTION 'name is required' USING ERRCODE = '22023'; END IF;
  IF p_store_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM list_hub.stores s WHERE s.id = p_store_id AND s.group_id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at)
  VALUES (p_group_id, k, p_store_id, 1, now())
  ON CONFLICT (group_id, name_key) DO UPDATE
    SET preferred_store_id = EXCLUDED.preferred_store_id, use_count = item_prefs.use_count + 1, last_used_at = now()
  RETURNING * INTO r;
  RETURN json_build_object('ok', true, 'name_key', r.name_key, 'preferred_store_id', r.preferred_store_id, 'use_count', r.use_count, 'last_used_at', r.last_used_at);
END
$$;

REVOKE ALL ON FUNCTION public.lh_agent_create_trip(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_create_trip(uuid, uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_add_trip_item(uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_add_trip_item(uuid, uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.lh_agent_upsert_pref(uuid, text, uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lh_agent_upsert_pref(uuid, text, uuid) TO service_role;
