-- List Hub public API: lh_* RPCs, views, and INSTEAD OF write triggers.
-- Apply after 20261209120000_list_hub_schema.sql.

--
-- PostgreSQL database dump
--

-- Dumped from database version 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
--

--
--

--
-- Name: lh_accept_invite(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_accept_invite(p_token text, p_display_name text DEFAULT NULL::text) RETURNS json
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
$$;

--
-- Name: lh_admin_create_group(text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_admin_create_group(p_name text, p_owner_email text, p_owner_name text DEFAULT NULL::text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
$_$;

--
-- Name: lh_admin_create_household(text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_admin_create_household(p_name text, p_owner_email text, p_owner_name text DEFAULT NULL::text) RETURNS json
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT public.lh_admin_create_group(p_name, p_owner_email, p_owner_name);
$$;

--
-- Name: lh_agent_remove_item(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_agent_remove_item(p_item_id uuid, p_token_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_agent_token_labels(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_agent_token_labels() RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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
    SELECT json_object_agg(id, coalesce(nullif(trim(label), ''), name))
    FROM list_hub.agent_tokens
    WHERE group_id = v_member.group_id
  ), '{}'::json);
END
$$;

--
-- Name: lh_auth_hint(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_auth_hint(p_email text, p_invite text DEFAULT NULL::text) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_bootstrap(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_bootstrap(p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_cancel_invite(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_cancel_invite(p_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_member list_hub.members;
  v_row list_hub.group_invites;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE list_hub.group_invites i SET cancelled_at = now(), cancelled_by = auth.uid()
   WHERE i.id = p_id AND i.group_id = v_member.group_id
     AND i.used_at IS NULL AND i.cancelled_at IS NULL
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_found');
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id);
END
$$;

--
-- Name: lh_claim_member(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_claim_member() RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  update list_hub.members set user_id = auth.uid()
  where user_id is null and auth.uid() is not null and lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

--
-- Name: lh_complete_find_run(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_complete_find_run(p_request_id uuid, p_summary text DEFAULT NULL::text) RETURNS TABLE(id uuid, group_id uuid, household_id uuid, item_id uuid, requested_by text, requested_by_user_id uuid, frequency text, max_price numeric, condition_pref text, notes text, status text, last_run_at timestamp with time zone, next_run_at timestamp with time zone, last_summary text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_create_agent_token(text, text, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_agent_token(name text, p_capability text DEFAULT 'write'::text, p_list_id uuid DEFAULT NULL::uuid, p_group_id uuid DEFAULT NULL::uuid) RETURNS json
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
$$;

--
-- Name: lh_create_area(text, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_area(p_name text, p_group_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_create_embed_token(text, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_embed_token(p_label text, p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_create_invite(text, text, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_invite(p_email text DEFAULT NULL::text, p_display_name text DEFAULT NULL::text, p_group_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
$_$;

--
-- Name: lh_create_list(text, text, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_list(p_name text, p_kind text DEFAULT 'needs'::text, p_area_id uuid DEFAULT NULL::uuid, p_group_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_create_own_group(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_own_group(p_name text, p_display_name text DEFAULT NULL::text) RETURNS json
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
  v_hh := list_hub.create_empty_group(v_name);
  INSERT INTO list_hub.members (group_id, email, display_name, role, user_id)
  VALUES (v_hh, v_email, v_display, 'owner', v_uid);
  PERFORM list_hub.set_user_active_group(v_uid, v_hh);
  RETURN json_build_object('ok', true, 'group_id', v_hh, 'household_id', v_hh, 'name', v_name, 'display_name', v_display, 'role', 'owner');
END
$$;

--
-- Name: lh_create_own_household(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_create_own_household(p_name text, p_display_name text DEFAULT NULL::text) RETURNS json
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT public.lh_create_own_group(p_name, p_display_name);
$$;

--
-- Name: lh_due_find_requests(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_due_find_requests() RETURNS TABLE(id uuid, group_id uuid, household_id uuid, item_id uuid, item_name text, item_notes text, target_price numeric, preferred_source text, product_links jsonb, frequency text, max_price numeric, condition_pref text, notes text, status text, requested_by text, last_run_at timestamp with time zone, next_run_at timestamp with time zone, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT * FROM list_hub.due_find_requests();
$$;

--
-- Name: lh_embed_list(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_embed_list(p_token text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_invite_preview(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_invite_preview(p_token text) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_is_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT auth.uid() IS NOT NULL AND list_hub.is_admin();
$$;

--
-- Name: lh_item_removals(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_item_removals(p_limit integer DEFAULT 50) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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
    SELECT json_agg(row_to_json(t) ORDER BY t.removed_at DESC)
    FROM (
      SELECT id, item_id, item_name, item_qty, list_kind, list_name, item_status,
             removed_by_kind, removed_by_label, removed_by_token_id, removed_at
      FROM list_hub.item_removals
      WHERE group_id = v_member.group_id
      ORDER BY removed_at DESC
      LIMIT greatest(1, least(coalesce(p_limit, 50), 500))
    ) t
  ), '[]'::json);
END
$$;

--
-- Name: lh_kroger_aisles(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_kroger_aisles(p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_list_agent_tokens(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_list_agent_tokens() RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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
             tok.list_id, l.name AS list_name
        FROM list_hub.agent_tokens tok
        LEFT JOIN list_hub.lists l ON l.id = tok.list_id
       WHERE tok.group_id = v_member.group_id
         AND tok.revoked_at IS NULL
    ) t
  ), '[]'::json);
END
$$;

--
-- Name: lh_list_areas(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_list_areas() RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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
    SELECT json_agg(row_to_json(t) ORDER BY t.sort_order, t.name)
    FROM (
      SELECT a.id, a.name, a.slug, a.sort_order, a.created_at
        FROM list_hub.areas a
       WHERE a.group_id = v_member.group_id
    ) t
  ), '[]'::json);
END
$$;

--
-- Name: lh_list_embed_tokens(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_list_embed_tokens(p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_list_invites(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_list_invites() RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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
      SELECT i.id, i.email, i.display_name, i.role, i.created_by_name, i.created_at, i.expires_at,
             i.used_at, i.used_by_email, i.cancelled_at, list_hub.invite_status(i) AS status
        FROM list_hub.group_invites i
       WHERE i.group_id = v_member.group_id
         AND (list_hub.invite_status(i) = 'pending' OR i.created_at > now() - interval '30 days')
       ORDER BY i.created_at DESC
       LIMIT 50
    ) t
  ), '[]'::json);
END
$$;

--
-- Name: lh_my_groups(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_my_groups() RETURNS json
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
$$;

--
-- Name: lh_my_households(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_my_households() RETURNS json
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT public.lh_my_groups();
$$;

--
-- Name: lh_rename_agent_token(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_rename_agent_token(id uuid, label text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_member list_hub.members;
  v_label text := left(trim(coalesce(label, '')), 80);
  v_row list_hub.agent_tokens;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_label = '' THEN
    RAISE EXCEPTION 'label is required' USING ERRCODE = '22023';
  END IF;
  UPDATE list_hub.agent_tokens tok
     SET label = v_label
   WHERE tok.id = lh_rename_agent_token.id
     AND tok.group_id = v_member.group_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'label', v_row.label);
END
$$;

--
-- Name: lh_rename_area(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_rename_area(p_id uuid, p_name text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_repurchase(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_repurchase() RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((SELECT json_agg(r) FROM list_hub.repurchase_stats(hh) r), '[]'::json);
END $$;

--
-- Name: lh_repurchase_signal(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_repurchase_signal(p_name text, p_kind text DEFAULT 'add'::text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE hh uuid; k text := list_hub.purchase_name_key(p_name); r list_hub.repurchase_overrides;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RETURN json_build_object('ok', false); END IF;
  INSERT INTO list_hub.repurchase_overrides AS o (group_id, name_key, factor, signals, last_signal, updated_at)
  VALUES (hh, k, 0.7, 1, left(coalesce(p_kind, 'add'), 32), now())
  ON CONFLICT (group_id, name_key) DO UPDATE
    SET factor = greatest(0.1, round(o.factor * 0.7, 3)), signals = o.signals + 1, last_signal = excluded.last_signal, updated_at = now()
  RETURNING * INTO r;
  RETURN json_build_object('ok', true, 'name_key', r.name_key, 'factor', r.factor, 'signals', r.signals);
END $$;

--
-- Name: lh_resend_invite(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_resend_invite(p_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_revoke_agent_token(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_revoke_agent_token(id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_member list_hub.members;
  v_row list_hub.agent_tokens;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE list_hub.agent_tokens tok
     SET revoked_at = now()
   WHERE tok.id = lh_revoke_agent_token.id
     AND tok.group_id = v_member.group_id
     AND tok.revoked_at IS NULL
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'revoked_at', v_row.revoked_at);
END
$$;

--
-- Name: lh_revoke_embed_token(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_revoke_embed_token(p_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_member list_hub.members;
  v_row list_hub.embed_tokens;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  SELECT * INTO v_row FROM list_hub.embed_tokens t WHERE t.id = p_id AND t.revoked_at IS NULL;
  -- coalesce: a caller with no member row must not slip through on a NULL comparison
  IF v_row.id IS NULL OR NOT (coalesce(v_row.group_id = v_member.group_id, false) OR coalesce(list_hub.is_admin(), false)) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE list_hub.embed_tokens t
     SET revoked_at = now(),
         revoked_by = coalesce(v_member.display_name, 'admin')
   WHERE t.id = v_row.id
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'revoked_at', v_row.revoked_at);
END
$$;

--
-- Name: lh_self_serve_signup(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_self_serve_signup() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT list_hub.self_serve_signup();
$$;

--
-- Name: lh_set_active_group(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_active_group(p_group_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_set_active_household(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_active_household(p_household_id uuid) RETURNS json
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT public.lh_set_active_group(p_household_id);
$$;

--
-- Name: lh_set_kroger_location(text, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_kroger_location(p_location_id text DEFAULT NULL::text, p_group_id uuid DEFAULT NULL::uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
$_$;

--
-- Name: lh_set_list_area(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_list_area(p_list_id uuid, p_area_id uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_set_self_serve_signup(boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_self_serve_signup(p_on boolean) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NOT list_hub.is_admin() THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO list_hub.app_settings (key, value, updated_at)
  VALUES ('self_serve_signup', to_jsonb(coalesce(p_on, false)), now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN json_build_object('ok', true, 'self_serve_signup', list_hub.self_serve_signup());
END
$$;

--
-- Name: lh_set_store_aisle_order(uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_set_store_aisle_order(p_store_id uuid, p_aisles jsonb) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_store_aisle_order(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_store_aisle_order(p_store_id uuid) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: lh_stt_key_get(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_stt_key_get() RETURNS text
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select decrypted_secret from vault.decrypted_secrets where name = 'lh_xai_api_key' limit 1
$$;

--
-- Name: lh_stt_key_set(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_stt_key_set(p_key text, p_nonce text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_id uuid;
begin
  if p_key is null or length(p_key) < 20 or length(p_key) > 400 then raise exception 'bad key'; end if;
  perform 1 from lh_private.setup_tokens where purpose = 'xai_api_key' and used_at is null and token_sha256 = encode(extensions.digest(p_nonce, 'sha256'), 'hex');
  if not found then raise exception 'invalid or used setup token'; end if;
  select id into v_id from vault.secrets where name = 'lh_xai_api_key';
  if v_id is null then perform vault.create_secret(p_key, 'lh_xai_api_key', 'List Hub xAI key for categorize and recipe import');
  else perform vault.update_secret(v_id, p_key); end if;
  update lh_private.setup_tokens set used_at = now() where purpose = 'xai_api_key';
  return 'stored';
end $$;

--
-- Name: lh_trip_complete(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lh_trip_complete(p_trip uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare t list_hub.trips; n_bought int; n_left int;
begin
  select * into t from list_hub.trips where id = p_trip;
  if t.id is null or not list_hub.is_member(t.group_id) then raise exception 'not_allowed' using errcode = '42501'; end if;
  if t.status <> 'active' then return json_build_object('ok', false, 'reason', 'not_active'); end if;
  update list_hub.items i set status = 'bought', bought_at = now(), trip_id = t.id, updated_at = now()
    from list_hub.trip_items ti where ti.trip_id = t.id and ti.checked and ti.item_id = i.id and i.status <> 'bought';
  get diagnostics n_bought = row_count;
  select count(*) into n_left from list_hub.trip_items where trip_id = t.id and not checked;
  update list_hub.trips set status = 'done', completed_at = now() where id = t.id;
  return json_build_object('ok', true, 'bought', n_bought, 'left_on_list', n_left);
end $$;

--
-- Name: lh_agent_tokens; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_agent_tokens WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    name,
    token_hash,
    created_by,
    created_at,
    last_used_at,
    revoked_at,
    label,
    capability,
    list_id
   FROM list_hub.agent_tokens;

--
-- Name: lh_areas; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_areas WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    name,
    slug,
    sort_order,
    created_at
   FROM list_hub.areas;

--
-- Name: lh_category_cache; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_category_cache WITH (security_invoker='true') AS
 SELECT group_id,
    group_id AS household_id,
    name_key,
    category,
    source,
    updated_at,
    subsection
   FROM list_hub.category_cache
  WHERE (list_hub.is_member(group_id) OR (COALESCE((auth.jwt() ->> 'role'::text), ''::text) = 'service_role'::text));

--
-- Name: lh_find_requests; Type: VIEW; Schema: public; Owner: -
--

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
    updated_at
   FROM list_hub.find_requests
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

--
-- Name: lh_finds; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_finds WITH (security_invoker='true') AS
 SELECT id,
    item_id,
    group_id,
    group_id AS household_id,
    title,
    price,
    source,
    url,
    condition,
    notes,
    found_at,
    found_by,
    found_by_kind,
    found_by_user_id,
    created_at
   FROM list_hub.finds
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

--
-- Name: lh_groups; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_groups WITH (security_invoker='true') AS
 SELECT id,
    name,
    access_code,
    created_at,
    kroger_location_id
   FROM list_hub.groups;

--
-- Name: lh_households; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_households WITH (security_invoker='true') AS
 SELECT id,
    name,
    access_code,
    created_at,
    kroger_location_id
   FROM list_hub.groups;

--
-- Name: lh_item_prefs; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_item_prefs WITH (security_invoker='true') AS
 SELECT group_id,
    group_id AS household_id,
    name_key,
    preferred_store_id,
    use_count,
    last_used_at
   FROM list_hub.item_prefs;

--
-- Name: lh_items; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_items WITH (security_invoker='true') AS
 SELECT id,
    list_id,
    name,
    qty,
    notes,
    preferred_store_id,
    status,
    discreet,
    sort_order,
    created_by,
    created_at,
    updated_at,
    category,
    category_source,
    barcode,
    bought_at,
    trip_id,
    target_price,
    preferred_source,
    product_links,
    added_by_user_id,
    added_by_kind,
    subsection,
    agent_state,
    agent_note,
    added_by_token_id,
    agent_by_token_id
   FROM list_hub.items;

--
-- Name: lh_lists; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_lists WITH (security_invoker='true') AS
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
    area_id
   FROM list_hub.lists;

--
-- Name: lh_members; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_members WITH (security_invoker='true') AS
 SELECT group_id,
    group_id AS household_id,
    email,
    display_name,
    role,
    user_id,
    created_at
   FROM list_hub.members;

--
-- Name: lh_purchases; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_purchases WITH (security_invoker='true') AS
 SELECT id,
    group_id,
    group_id AS household_id,
    name,
    name_key,
    purchased_at,
    source,
    store_id,
    store_name,
    qty,
    category,
    subsection,
    item_id,
    trip_id,
    external_ref,
    created_by,
    created_at
   FROM list_hub.purchases;

--
-- Name: lh_store_aisle_orders; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_store_aisle_orders WITH (security_invoker='true') AS
 SELECT group_id,
    group_id AS household_id,
    store_id,
    aisles,
    updated_at,
    updated_by
   FROM list_hub.store_aisle_orders;

--
-- Name: lh_stores; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_stores WITH (security_invoker='true') AS
 SELECT id,
    slug,
    name,
    kind,
    sort_order,
    active,
    group_id,
    group_id AS household_id,
    app_hint
   FROM list_hub.stores;

--
-- Name: lh_trip_items; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_trip_items WITH (security_invoker='true') AS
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
  WHERE list_hub.is_member(group_id);

--
-- Name: lh_trips; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lh_trips WITH (security_invoker='true') AS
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
  WHERE list_hub.is_member(group_id);

--
-- Name: lh_category_cache lh_category_cache_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_category_cache_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_category_cache FOR EACH ROW EXECUTE FUNCTION list_hub.category_cache_view_write();

--
-- Name: lh_find_requests lh_find_requests_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_find_requests_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_find_requests FOR EACH ROW EXECUTE FUNCTION list_hub.find_requests_view_write();

--
-- Name: lh_finds lh_finds_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_finds_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_finds FOR EACH ROW EXECUTE FUNCTION list_hub.finds_view_write();

--
-- Name: lh_item_prefs lh_item_prefs_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_item_prefs_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_item_prefs FOR EACH ROW EXECUTE FUNCTION list_hub.item_prefs_view_write();

--
-- Name: lh_lists lh_lists_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_lists_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_lists FOR EACH ROW EXECUTE FUNCTION list_hub.lists_view_write();

--
-- Name: lh_purchases lh_purchases_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_purchases_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_purchases FOR EACH ROW EXECUTE FUNCTION list_hub.purchases_view_write();

--
-- Name: lh_stores lh_stores_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_stores_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_stores FOR EACH ROW EXECUTE FUNCTION list_hub.stores_view_write();

--
-- Name: lh_trip_items lh_trip_items_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_trip_items_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trip_items FOR EACH ROW EXECUTE FUNCTION list_hub.trip_items_view_write();

--
-- Name: lh_trips lh_trips_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lh_trips_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trips FOR EACH ROW EXECUTE FUNCTION list_hub.trips_view_write();

--
-- PostgreSQL database dump complete
--
