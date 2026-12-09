-- List Hub internal schema (tables, functions, RLS).
-- Generated from the phase-one final shape. Safe on an empty project.

-- List Hub complete schema for an empty Supabase project.
-- Apply with: supabase db push
-- Creates schema list_hub, RLS, functions, and public lh_* wrappers/views.
-- Does not touch Auth settings or any schema other than list_hub, public, and lh_private.

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE SCHEMA IF NOT EXISTS list_hub;
GRANT USAGE ON SCHEMA list_hub TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;

-- Optional vault helper used by voice-add (lh-transcribe). Secrets themselves
-- come from function env vars (XAI_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, DEEPGRAM_API_KEY).
CREATE SCHEMA IF NOT EXISTS lh_private;
REVOKE ALL ON SCHEMA lh_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA lh_private TO service_role;
CREATE TABLE IF NOT EXISTS lh_private.setup_tokens (
  purpose text PRIMARY KEY,
  token_sha256 text NOT NULL,
  used_at timestamptz
);
REVOKE ALL ON TABLE lh_private.setup_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE lh_private.setup_tokens TO service_role;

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
-- Name: active_group_id(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.active_group_id() RETURNS uuid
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
       WHERE m.user_id = auth.uid()
          OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
       ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at, m.group_id
       LIMIT 1
    )
  );
$$;

--
-- Name: actor_is_service_role(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.actor_is_service_role() RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT coalesce(auth.role(), '') = 'service_role'
      OR coalesce(auth.jwt() ->> 'role', '') = 'service_role';
$$;

--
-- Name: agent_token_hash(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.agent_token_hash(p_token text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');
$$;

--
-- Name: agent_token_label_default(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.agent_token_label_default() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.label IS NULL OR trim(NEW.label) = '' THEN
    NEW.label := NEW.name;
  ELSE
    NEW.label := left(trim(NEW.label), 80);
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: cancel_prior_find_requests(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.cancel_prior_find_requests() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  UPDATE list_hub.find_requests
  SET status = 'cancelled', updated_at = now()
  WHERE item_id = NEW.item_id
    AND id IS DISTINCT FROM NEW.id
    AND status = ANY (ARRAY['pending'::text, 'active'::text, 'paused'::text]);
  RETURN NEW;
END;
$$;

--
-- Name: category_cache_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.category_cache_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: find_requests; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.find_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    item_id uuid NOT NULL,
    requested_by text DEFAULT 'unknown'::text NOT NULL,
    requested_by_user_id uuid,
    frequency text NOT NULL,
    max_price numeric(12,2),
    condition_pref text,
    notes text,
    status text DEFAULT 'pending'::text NOT NULL,
    last_run_at timestamp with time zone,
    next_run_at timestamp with time zone,
    last_summary text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT find_requests_condition_pref_check CHECK (((condition_pref IS NULL) OR (condition_pref = ANY (ARRAY['new'::text, 'used'::text, 'any'::text])))),
    CONSTRAINT find_requests_frequency_check CHECK ((frequency = ANY (ARRAY['once'::text, 'daily'::text, 'weekly'::text]))),
    CONSTRAINT find_requests_max_price_check CHECK (((max_price IS NULL) OR (max_price >= (0)::numeric))),
    CONSTRAINT find_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'paused'::text, 'done'::text, 'cancelled'::text])))
);

--
-- Name: TABLE find_requests; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.find_requests IS 'Household research jobs for Shopping Buddy. Poll with list_hub.due_find_requests(); finish a run with list_hub.complete_find_run().';

--
-- Name: complete_find_run(uuid, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.complete_find_run(p_request_id uuid, p_summary text DEFAULT NULL::text) RETURNS list_hub.find_requests
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
  v_row list_hub.find_requests;
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_row FROM list_hub.find_requests WHERE id = p_request_id;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'request_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT list_hub.actor_is_service_role()
     AND NOT list_hub.is_member(v_row.group_id)
     AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;

  IF v_row.status NOT IN ('pending', 'active') THEN
    RAISE EXCEPTION 'not_runnable' USING ERRCODE = 'P0001';
  END IF;

  UPDATE list_hub.find_requests
  SET
    last_run_at = v_now,
    last_summary = nullif(trim(p_summary), ''),
    status = CASE WHEN frequency = 'once' THEN 'done' ELSE 'active' END,
    next_run_at = list_hub.next_find_run_at(frequency, v_now),
    updated_at = v_now
  WHERE id = p_request_id
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

--
-- Name: FUNCTION complete_find_run(p_request_id uuid, p_summary text); Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON FUNCTION list_hub.complete_find_run(p_request_id uuid, p_summary text) IS 'Mark a research run finished. once → done; daily/weekly stay active with next_run_at set.';

--
-- Name: create_empty_group(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.create_empty_group(p_name text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: members; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.members (
    group_id uuid NOT NULL,
    email text NOT NULL,
    display_name text NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'member'::text])))
);

--
-- Name: current_member_for_item(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.current_member_for_item(p_list_id uuid) RETURNS list_hub.members
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT m.*
  FROM list_hub.members m
  JOIN list_hub.lists l ON l.id = p_list_id AND l.group_id = m.group_id
  WHERE m.user_id = auth.uid()
     OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  LIMIT 1;
$$;

--
-- Name: current_member_row(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.current_member_row() RETURNS list_hub.members
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT m.*
    FROM list_hub.members m
   WHERE m.group_id = list_hub.active_group_id()
     AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
   ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at
   LIMIT 1;
$$;

--
-- Name: due_find_requests(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.due_find_requests() RETURNS TABLE(id uuid, group_id uuid, household_id uuid, item_id uuid, item_name text, item_notes text, target_price numeric, preferred_source text, product_links jsonb, frequency text, max_price numeric, condition_pref text, notes text, status text, requested_by text, last_run_at timestamp with time zone, next_run_at timestamp with time zone, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: email_is_member(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.email_is_member(p_email text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT EXISTS (SELECT 1 FROM list_hub.members m WHERE lower(m.email) = list_hub.normalize_email(p_email));
$$;

--
-- Name: email_is_member_of(text, uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.email_is_member_of(p_email text, p_household uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.group_id = p_household
       AND lower(m.email) = list_hub.normalize_email(p_email)
  );
$$;

--
-- Name: embed_target_group(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.embed_target_group(p_group_id uuid) RETURNS uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: embed_target_household(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.embed_target_household(p_household_id uuid) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT list_hub.embed_target_group(p_household_id);
$$;

--
-- Name: find_requests_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.find_requests_view_write() RETURNS trigger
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
END $$;

--
-- Name: finds_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.finds_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: gid_of(uuid, uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.gid_of(p_group uuid, p_household uuid) RETURNS uuid
    LANGUAGE sql IMMUTABLE
    AS $$ SELECT coalesce(p_group, p_household) $$;

--
-- Name: groups_ensure_home_area(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.groups_ensure_home_area() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  PERFORM list_hub.home_area(NEW.id);
  RETURN NEW;
END
$$;

--
-- Name: guess_aisle(text, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.guess_aisle(p_name text, p_category text DEFAULT NULL::text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $$
DECLARE
  t text := ' ' || lower(trim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'))) || ' ';
BEGIN
  IF t ~* '\m(dog|dogs|puppy|puppies|cat food|cat litter|kitten|kitty|pet|pets|litter|kibble|purina|friskies|pedigree|cats?)\M' THEN
    RETURN '';
  END IF;
  IF t ~* '\m(baby|babies|diaper|diapers|wipes|formula|pacifier|infant|toddler|pampers|huggies)\M' THEN
    RETURN 'Baby';
  END IF;
  IF t ~* '\m(medicine|meds|tylenol|advil|ibuprofen|vitamin|band-?aid|first aid|nyquil|melatonin)\M' THEN
    RETURN 'Health & Medicine';
  END IF;
  IF t ~* '\m(makeup|mascara|lipstick|moisturizer|sunscreen|perfume|cologne|serum)\M' THEN
    RETURN 'Beauty';
  END IF;
  IF t ~* '\m(shampoo|conditioner|toothpaste|toothbrush|deodorant|razor|body wash|floss|lotion|dove|colgate|crest)\M' THEN
    RETURN 'Hygiene';
  END IF;
  IF t ~* '\m(pc|laptop|desktop|macbook|computer|nvidia|gpu|dgx|monitor|keyboard)\M' THEN
    RETURN 'Computers';
  END IF;
  IF t ~* '\m(headphones|earbuds|airpods|speaker|soundbar|\ytv\y|hdmi|roku)\M' THEN
    RETURN 'Audio & Video';
  END IF;
  IF t ~* '\m(smart plug|alexa|echo dot|google nest|thermostat|smart home)\M' THEN
    RETURN 'Smart Home';
  END IF;
  IF t ~* '\m(batter(y|ies)|charger|cable|usb|phone case|duracell|energizer)\M' THEN
    RETURN 'Accessories & Cables';
  END IF;
  IF t ~* '\m(motor oil|wiper|antifreeze|coolant|car wash|tire|automotive)\M' THEN
    RETURN 'Auto';
  END IF;
  IF t ~* '\m(traeger|weber|grill|smoker|camping|tent|kayak|bike|bicycle|yoga|soccer)\M' THEN
    RETURN 'Outdoor & Sports';
  END IF;
  IF t ~* '\m(laundry|detergent|fabric softener|dryer sheets|tide|downy|bleach)\M' THEN
    RETURN 'Laundry';
  END IF;
  IF t ~* '\m(cleaner|lysol|clorox|windex|sponge|mop|dish soap|dishwasher|dawn|cascade)\M' THEN
    RETURN 'Cleaning';
  END IF;
  IF t ~* '\m(paper towel|toilet paper|tissue|kleenex|napkin|trash bag|foil|ziploc|bounty|charmin|glad)\M' THEN
    RETURN 'Paper & Plastic';
  END IF;
  IF t ~* '\m(light ?bulb|cutting board|air fryer|coffee maker|skillet)\M' THEN
    RETURN 'Kitchen';
  END IF;
  IF t ~* '\m(hose|mulch|fertilizer|potting soil|weed killer|lawn|garden|candle)\M' THEN
    RETURN 'Home & Garden';
  END IF;
  IF t ~* '\m(screw|nail|bolt|drill|hammer|wrench|screwdriver|duct tape|wd-?40)\M' THEN
    RETURN 'Tools & Hardware';
  END IF;
  IF t ~* '\m(sock|shirt|pants|jeans|hoodie|shoes|sneakers|underwear|jacket)\M' THEN
    RETURN 'Clothing';
  END IF;
  IF t ~* '\m(frozen|ice cream|popsicle|eggo|pizza rolls|tater tots|frozen pizza)\M' THEN
    RETURN 'Frozen';
  END IF;
  IF t ~* '\m(banana|apple|orange|lemon|lime|grape|berr|avocado|tomato|potato|onion|garlic|lettuce|spinach|carrot|broccoli|pepper|cucumber|mushroom|produce|fruit|veggie|vegetable|salad)\M' THEN
    RETURN 'Produce';
  END IF;
  IF t ~* '\m(chicken|beef|steak|pork|bacon|sausage|turkey|fish|salmon|shrimp|tofu|ground beef|hot dog)\M' THEN
    RETURN 'Meat & Seafood';
  END IF;
  IF t ~* '\m(deli|lunch meat|salami|hummus|rotisserie)\M' THEN
    RETURN 'Deli';
  END IF;
  IF t ~* '\m(milk|egg|butter|cheese|yogurt|yoghurt|oikos|cream|creamer|cottage cheese)\M' THEN
    RETURN 'Dairy & Eggs';
  END IF;
  IF t ~* '\m(bread|bagel|tortilla|bun|muffin|croissant|donut|bakery)\M' THEN
    RETURN 'Bakery & Bread';
  END IF;
  IF t ~* '\m(cereal|oats|oatmeal|granola|fruity pebbles|cheerios|pancake|waffle|pop tart)\M' THEN
    RETURN 'Breakfast & Cereal';
  END IF;
  IF t ~* '\m(juice|coffee|tea|soda|beer|wine|seltzer|kombucha|gatorade|coke|pepsi|la croix)\M' THEN
    RETURN 'Beverages';
  END IF;
  IF t ~* '\m(chips|cracker|cookie|snack|protein bar|candy|chocolate|popcorn|pretzel|nuts)\M' THEN
    RETURN 'Snacks';
  END IF;
  IF t ~* '\m(canned|beans|rice|pasta|flour|sugar|ketchup|mustard|mayo|sauce|salsa|peanut butter|soup|spice|oil|vinegar)\M' THEN
    RETURN 'Pantry';
  END IF;

  IF p_category IN ('Food') THEN RETURN 'Pantry'; END IF;
  IF p_category IN ('Household') THEN RETURN 'Cleaning'; END IF;
  IF p_category IN ('Personal care', 'Personal Care') THEN RETURN 'Hygiene'; END IF;
  IF p_category IN ('Health') THEN RETURN 'Health & Medicine'; END IF;
  IF p_category IN ('Baby') THEN RETURN 'Baby'; END IF;
  IF p_category IN ('Electronics') THEN RETURN 'Accessories & Cables'; END IF;
  IF p_category IN ('Hardware') THEN RETURN 'Tools & Hardware'; END IF;
  RETURN '';
END;
$$;

--
-- Name: guess_legacy(text, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.guess_legacy(p_name text, p_category text DEFAULT NULL::text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT CASE list_hub.guess_aisle(p_name, p_category)
    WHEN 'Baby' THEN 'Baby'
    WHEN 'Health & Medicine' THEN 'Health'
    WHEN 'Tools & Hardware' THEN 'Hardware'
    WHEN 'Auto' THEN 'Hardware'
    WHEN 'Outdoor & Sports' THEN 'Hardware'
    WHEN 'Computers' THEN 'Electronics'
    WHEN 'Accessories & Cables' THEN 'Electronics'
    WHEN 'Audio & Video' THEN 'Electronics'
    WHEN 'Smart Home' THEN 'Electronics'
    WHEN 'Hygiene' THEN 'Personal care'
    WHEN 'Beauty' THEN 'Personal care'
    WHEN 'Cleaning' THEN 'Household'
    WHEN 'Laundry' THEN 'Household'
    WHEN 'Paper & Plastic' THEN 'Household'
    WHEN 'Kitchen' THEN 'Household'
    WHEN 'Home & Garden' THEN 'Household'
    WHEN 'Clothing' THEN 'Clothing'
    WHEN '' THEN
      CASE
        WHEN lower(coalesce(p_name, '')) ~ '\m(dog|cat|pet|litter|kibble)\M' THEN 'Pets'
        ELSE coalesce(p_category, 'Other')
      END
    ELSE 'Food'
  END;
$$;

--
-- Name: home_area(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.home_area(p_household uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: group_invites; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.group_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    token_hash text NOT NULL,
    email text,
    display_name text,
    role text DEFAULT 'member'::text NOT NULL,
    created_by_user uuid,
    created_by_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '7 days'::interval) NOT NULL,
    used_at timestamp with time zone,
    used_by uuid,
    used_by_email text,
    cancelled_at timestamp with time zone,
    cancelled_by uuid,
    CONSTRAINT household_invites_email_check CHECK (((email IS NULL) OR ((email = lower(email)) AND (POSITION(('@'::text) IN (email)) > 1)))),
    CONSTRAINT household_invites_hash_check CHECK ((char_length(token_hash) = 64)),
    CONSTRAINT household_invites_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'member'::text])))
);

--
-- Name: TABLE group_invites; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.group_invites IS 'Household invites. Only the SHA-256 of the token is stored. Valid while used_at, cancelled_at are NULL and expires_at is in the future (7 days). Read and written through lh_* RPCs only.';

--
-- Name: invite_status(list_hub.group_invites); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.invite_status(i list_hub.group_invites) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT CASE
    WHEN i.id IS NULL THEN 'not_found'
    WHEN i.used_at IS NOT NULL THEN 'used'
    WHEN i.cancelled_at IS NOT NULL THEN 'cancelled'
    WHEN i.expires_at <= now() THEN 'expired'
    ELSE 'pending'
  END;
$$;

--
-- Name: is_admin(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT CASE
    WHEN auth.uid() IS NOT NULL THEN EXISTS (SELECT 1 FROM list_hub.admins a WHERE a.user_id = auth.uid())
    ELSE session_user IN ('postgres', 'supabase_admin')
  END;
$$;

--
-- Name: is_any_member(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.is_any_member(p_household uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM list_hub.members m
     WHERE m.group_id = p_household
       AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  );
$$;

--
-- Name: is_member(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.is_member(p_household uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT p_household IS NOT NULL
     AND p_household = list_hub.active_group_id()
     AND EXISTS (
       SELECT 1 FROM list_hub.members m
        WHERE m.group_id = p_household
          AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
     );
$$;

--
-- Name: issue_invite(uuid, text, text, text, uuid, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.issue_invite(p_household uuid, p_email text, p_display_name text, p_role text, p_by_user uuid, p_by_name text) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_raw text;
  v_token text;
  v_row list_hub.group_invites;
BEGIN
  -- Defense in depth: the lh_* RPCs that call this already checked it.
  IF NOT (list_hub.is_admin() OR list_hub.is_member(p_household)) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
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

--
-- Name: item_prefs_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.item_prefs_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: items_log_removal(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.items_log_removal() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_list list_hub.lists;
  v_token list_hub.agent_tokens;
  v_member list_hub.members;
  v_token_setting text := nullif(current_setting('list_hub.actor_token_id', true), '');
  v_kind text := 'unknown';
  v_label text;
  v_user uuid;
BEGIN
  SELECT * INTO v_list FROM list_hub.lists WHERE id = OLD.list_id;
  IF v_list.group_id IS NULL THEN
    RETURN OLD; -- list already gone (cascade); nothing to scope the row to.
  END IF;

  IF v_token_setting IS NOT NULL THEN
    SELECT * INTO v_token FROM list_hub.agent_tokens
     WHERE id = v_token_setting::uuid AND group_id = v_list.group_id;
  END IF;

  IF v_token.id IS NOT NULL THEN
    v_kind := 'agent';
    v_label := coalesce(nullif(trim(v_token.label), ''), v_token.name);
  ELSE
    SELECT m.* INTO v_member FROM list_hub.members m
     WHERE m.group_id = v_list.group_id
       AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
     LIMIT 1;
    IF v_member.email IS NOT NULL THEN
      v_kind := 'member';
      v_label := v_member.display_name;
      v_user := coalesce(v_member.user_id, auth.uid());
    ELSIF list_hub.actor_is_service_role() THEN
      v_kind := 'service';
      v_label := 'Shopping Buddy';
    END IF;
  END IF;

  INSERT INTO list_hub.item_removals (
    group_id, item_id, item_name, item_qty, list_id, list_kind, list_name, item_status,
    removed_by_kind, removed_by_token_id, removed_by_user_id, removed_by_label
  ) VALUES (
    v_list.group_id, OLD.id, OLD.name, OLD.qty, v_list.id, v_list.kind, v_list.name, OLD.status,
    v_kind, v_token.id, v_user, v_label
  );
  RETURN OLD;
END
$$;

--
-- Name: items_record_purchase(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.items_record_purchase() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_hh uuid;
  v_kind text;
  v_store uuid;
  v_store_name text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  SELECT l.group_id, l.kind INTO v_hh, v_kind FROM list_hub.lists l WHERE l.id = NEW.list_id;
  IF v_hh IS NULL OR v_kind = 'wish' THEN RETURN NEW; END IF;

  IF OLD.status = 'checked' AND NEW.status = 'needed' THEN
    DELETE FROM list_hub.purchases
     WHERE item_id = NEW.id AND source = 'checkoff' AND purchased_at > now() - interval '24 hours';
    RETURN NEW;
  END IF;

  IF NEW.status IN ('checked', 'bought') AND OLD.status NOT IN ('checked', 'bought') THEN
    IF EXISTS (SELECT 1 FROM list_hub.purchases p WHERE p.item_id = NEW.id AND p.purchased_at > now() - interval '24 hours') THEN
      RETURN NEW;
    END IF;
    IF NEW.trip_id IS NOT NULL THEN
      SELECT t.store_id, t.store_name INTO v_store, v_store_name FROM list_hub.trips t WHERE t.id = NEW.trip_id;
    END IF;
    IF v_store IS NULL AND NEW.preferred_store_id IS NOT NULL THEN
      SELECT s.id, s.name INTO v_store, v_store_name FROM list_hub.stores s WHERE s.id = NEW.preferred_store_id;
    END IF;
    INSERT INTO list_hub.purchases (group_id, name, purchased_at, source, store_id, store_name, qty, category, subsection, item_id, trip_id, created_by)
    VALUES (v_hh, NEW.name, coalesce(NEW.bought_at, now()), 'checkoff', v_store, v_store_name, NEW.qty, NEW.category, NEW.subsection, NEW.id, NEW.trip_id,
            coalesce(auth.jwt() ->> 'email', 'system'));
  END IF;
  RETURN NEW;
END $$;

--
-- Name: lists_default_area(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.lists_default_area() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.area_id IS NULL THEN
    NEW.area_id := list_hub.home_area(NEW.group_id);
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: lists_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.lists_view_write() RETURNS trigger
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
END $$;

--
-- Name: finds; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.finds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    item_id uuid NOT NULL,
    group_id uuid NOT NULL,
    title text NOT NULL,
    price numeric(12,2),
    source text,
    url text,
    condition text,
    notes text,
    found_at timestamp with time zone DEFAULT now() NOT NULL,
    found_by text DEFAULT 'unknown'::text NOT NULL,
    found_by_kind text DEFAULT 'unknown'::text NOT NULL,
    found_by_user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT finds_condition_check CHECK (((condition IS NULL) OR (condition = ANY (ARRAY['new'::text, 'used'::text, 'refurb'::text])))),
    CONSTRAINT finds_found_by_kind_check CHECK ((found_by_kind = ANY (ARRAY['member'::text, 'assistant'::text, 'unknown'::text]))),
    CONSTRAINT finds_price_check CHECK (((price IS NULL) OR (price >= (0)::numeric))),
    CONSTRAINT finds_title_check CHECK ((char_length(TRIM(BOTH FROM title)) >= 1))
);

--
-- Name: TABLE finds; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.finds IS 'Logged deals/listings for a wishlist (or list) item. Shopping Buddy uses list_hub.log_find.';

--
-- Name: log_find(uuid, text, numeric, text, text, text, text, timestamp with time zone, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.log_find(p_item_id uuid, p_title text, p_price numeric DEFAULT NULL::numeric, p_source text DEFAULT NULL::text, p_url text DEFAULT NULL::text, p_condition text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_found_at timestamp with time zone DEFAULT now(), p_found_by text DEFAULT NULL::text) RETURNS list_hub.finds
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
      WHEN list_hub.actor_is_service_role() THEN coalesce(nullif(trim(p_found_by), ''), 'Shopping Buddy')
      ELSE p_found_by
    END,
    CASE WHEN list_hub.actor_is_service_role() THEN 'assistant' ELSE NULL END
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

--
-- Name: FUNCTION log_find(p_item_id uuid, p_title text, p_price numeric, p_source text, p_url text, p_condition text, p_notes text, p_found_at timestamp with time zone, p_found_by text); Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON FUNCTION list_hub.log_find(p_item_id uuid, p_title text, p_price numeric, p_source text, p_url text, p_condition text, p_notes text, p_found_at timestamp with time zone, p_found_by text) IS 'Log a Find on an item. service_role is attributed as Shopping Buddy. Household members should call this while signed in.';

--
-- Name: mask_email(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.mask_email(p text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT CASE WHEN p IS NULL OR position('@' in p) < 2 THEN NULL
    ELSE left(p, 1) || '***' || substr(p, position('@' in p)) END;
$$;

--
-- Name: member_row_for(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.member_row_for(p_group uuid) RETURNS list_hub.members
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT m.*
    FROM list_hub.members m
   WHERE m.group_id = coalesce(p_group, list_hub.active_group_id())
     AND (m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
   ORDER BY (m.user_id IS NOT DISTINCT FROM auth.uid()) DESC, m.created_at
   LIMIT 1;
$$;

--
-- Name: next_find_run_at(text, timestamp with time zone); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.next_find_run_at(p_frequency text, p_from timestamp with time zone DEFAULT now()) RETURNS timestamp with time zone
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT CASE p_frequency
    WHEN 'daily' THEN p_from + interval '1 day'
    WHEN 'weekly' THEN p_from + interval '7 days'
    ELSE NULL
  END;
$$;

--
-- Name: normalize_aisles(jsonb); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.normalize_aisles(p jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: normalize_email(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.normalize_email(p text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT nullif(lower(trim(coalesce(p, ''))), '');
$$;

--
-- Name: purchase_name_key(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.purchase_name_key(p text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  SELECT left(regexp_replace(lower(trim(coalesce(p, ''))), '\s+', ' ', 'g'), 120);
$$;

--
-- Name: purchases_fill(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.purchases_fill() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  NEW.name := trim(NEW.name);
  NEW.name_key := list_hub.purchase_name_key(coalesce(nullif(NEW.name_key, ''), NEW.name));
  NEW.source := lower(trim(coalesce(NEW.source, 'checkoff')));
  RETURN NEW;
END $$;

--
-- Name: purchases_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.purchases_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: repurchase_default_days(text, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.repurchase_default_days(p_name_key text, p_subsection text DEFAULT NULL::text) RETURNS TABLE(days integer, basis text)
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $_$
  SELECT d.days, d.basis FROM (
    SELECT CASE
      WHEN coalesce(p_subsection, '') IN ('Produce', 'Meat & Seafood', 'Dairy & Eggs', 'Bakery & Bread', 'Deli')
           AND k !~ '(powder|dried|ground |flakes|seasoning|extract)' THEN 0
      WHEN k ~ '(^|\s)(salt|pepper(corns)?|paprika|cumin|oregano|thyme|rosemary|cinnamon|nutmeg|cloves|cayenne|turmeric|curry|chili powder|garlic powder|onion powder|red pepper flakes|bay leaves?|italian seasoning|seasoning|spices?|allspice|cardamom|coriander|dill weed|sesame seeds|vanilla|extract|msg|bouillon)(\s|$)'
           AND k !~ '(bell pepper|jalape|poblano|serrano|fresh )' THEN 180
      WHEN k ~ '(flour|sugar|baking soda|baking powder|yeast|cornstarch|cocoa|chocolate chips|molasses|cornmeal|shortening|sprinkles|food coloring|gelatin)' THEN 120
      WHEN k ~ '(oil|vinegar|soy sauce|tamari|sauce|ketchup|mustard|mayo|mayonnaise|honey|syrup|dressing|salsa|sriracha|sambal|worcestershire|relish|jam|jelly|peanut butter|nutella|cooking spray|hoisin|miso|tahini|chili crisp|gochujang|pesto)' THEN 90
      WHEN coalesce(p_subsection, '') IN ('Pantry') OR k ~ '(canned|(^|\s)cans?(\s|$)|beans|lentils|rice|pasta|spaghetti|penne|noodles|oats|quinoa|couscous|broth|stock|tomato paste|diced tomatoes|crushed tomatoes|tomato sauce|tuna|breadcrumbs|panko|crackers)' THEN 60
      ELSE 0
    END AS days,
    CASE
      WHEN coalesce(p_subsection, '') IN ('Produce', 'Meat & Seafood', 'Dairy & Eggs', 'Bakery & Bread', 'Deli')
           AND k !~ '(powder|dried|ground |flakes|seasoning|extract)' THEN 'fresh'
      WHEN k ~ '(^|\s)(salt|pepper(corns)?|paprika|cumin|oregano|thyme|rosemary|cinnamon|nutmeg|cloves|cayenne|turmeric|curry|chili powder|garlic powder|onion powder|red pepper flakes|bay leaves?|italian seasoning|seasoning|spices?|allspice|cardamom|coriander|dill weed|sesame seeds|vanilla|extract|msg|bouillon)(\s|$)'
           AND k !~ '(bell pepper|jalape|poblano|serrano|fresh )' THEN 'spices'
      WHEN k ~ '(flour|sugar|baking soda|baking powder|yeast|cornstarch|cocoa|chocolate chips|molasses|cornmeal|shortening|sprinkles|food coloring|gelatin)' THEN 'baking'
      WHEN k ~ '(oil|vinegar|soy sauce|tamari|sauce|ketchup|mustard|mayo|mayonnaise|honey|syrup|dressing|salsa|sriracha|sambal|worcestershire|relish|jam|jelly|peanut butter|nutella|cooking spray|hoisin|miso|tahini|chili crisp|gochujang|pesto)' THEN 'condiments'
      WHEN coalesce(p_subsection, '') IN ('Pantry') OR k ~ '(canned|(^|\s)cans?(\s|$)|beans|lentils|rice|pasta|spaghetti|penne|noodles|oats|quinoa|couscous|broth|stock|tomato paste|diced tomatoes|crushed tomatoes|tomato sauce|tuna|breadcrumbs|panko|crackers)' THEN 'dry-goods'
      ELSE 'default'
    END AS basis
    FROM (SELECT list_hub.purchase_name_key(p_name_key) AS k) x
  ) d;
$_$;

--
-- Name: repurchase_stats(uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.repurchase_stats(p_household uuid) RETURNS TABLE(name_key text, name text, purchase_count integer, last_purchased_at timestamp with time zone, last_store text, last_source text, median_gap_days numeric, default_days integer, default_basis text, factor numeric, interval_days numeric, confident boolean, probably_have boolean, days_since numeric)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  WITH p AS (
    SELECT pu.*, lag(pu.purchased_at) OVER (PARTITION BY pu.name_key ORDER BY pu.purchased_at) AS prev_at
    FROM list_hub.purchases pu WHERE pu.group_id = p_household
  ), agg AS (
    SELECT p.name_key,
           (array_agg(p.name ORDER BY p.purchased_at DESC))[1] AS name,
           count(*)::int AS n,
           max(p.purchased_at) AS last_at,
           (array_agg(p.store_name ORDER BY p.purchased_at DESC))[1] AS last_store,
           (array_agg(p.source ORDER BY p.purchased_at DESC))[1] AS last_source,
           (array_agg(p.subsection ORDER BY p.purchased_at DESC) FILTER (WHERE p.subsection IS NOT NULL AND p.subsection <> ''))[1] AS sub,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (p.purchased_at - p.prev_at)) / 86400.0)
             FILTER (WHERE p.prev_at IS NOT NULL AND p.purchased_at - p.prev_at > interval '12 hours') AS med
    FROM p GROUP BY p.name_key
  ), s AS (
    SELECT a.*, coalesce(a.sub, cc.subsection) AS sub2, coalesce(o.factor, 1) AS f
    FROM agg a
    LEFT JOIN list_hub.category_cache cc ON cc.group_id = p_household AND cc.name_key = a.name_key
    LEFT JOIN list_hub.repurchase_overrides o ON o.group_id = p_household AND o.name_key = a.name_key
  )
  SELECT s.name_key, s.name, s.n, s.last_at, s.last_store, s.last_source,
         round(s.med::numeric, 1), d.days, d.basis, s.f,
         round((CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f, 1) AS interval_days,
         (s.med IS NOT NULL OR d.days >= 90) AS confident,
         ((s.med IS NOT NULL OR d.days >= 90)
           AND (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f >= 1
           AND now() - s.last_at < make_interval(secs => 0.7 * (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f * 86400)) AS probably_have,
         round((extract(epoch FROM (now() - s.last_at)) / 86400.0)::numeric, 1)
  FROM s CROSS JOIN LATERAL list_hub.repurchase_default_days(s.name_key, s.sub2) d;
$$;

--
-- Name: self_serve_signup(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.self_serve_signup() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT coalesce(
    (SELECT value = 'true'::jsonb FROM list_hub.app_settings WHERE key = 'self_serve_signup'),
    false);
$$;

--
-- Name: set_find_defaults(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.set_find_defaults() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
  v_hh uuid;
  v_member list_hub.members;
  v_explicit text := lower(trim(coalesce(NEW.found_by, '')));
BEGIN
  SELECT l.group_id INTO v_hh
  FROM list_hub.items i
  JOIN list_hub.lists l ON l.id = i.list_id
  WHERE i.id = NEW.item_id;

  IF v_hh IS NULL THEN
    RAISE EXCEPTION 'item_not_found' USING ERRCODE = '23503';
  END IF;
  NEW.group_id := v_hh;

  IF list_hub.actor_is_service_role()
     OR NEW.found_by_kind = 'assistant'
     OR v_explicit IN ('shopping buddy', 'shopping_buddy', 'assistant') THEN
    NEW.found_by := 'Shopping Buddy';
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

--
-- Name: set_find_request_defaults(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.set_find_request_defaults() RETURNS trigger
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
    NEW.requested_by := coalesce(nullif(trim(NEW.requested_by), ''), 'Shopping Buddy');
  ELSE
    NEW.requested_by := coalesce(nullif(trim(NEW.requested_by), ''), 'unknown');
  END IF;

  RETURN NEW;
END;
$$;

--
-- Name: set_item_adder(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.set_item_adder() RETURNS trigger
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
    -- Unknown token, other household, or not the service role: drop the stamp.
    NEW.added_by_token_id := NULL;
  END IF;

  IF list_hub.actor_is_service_role()
     OR NEW.added_by_kind = 'assistant'
     OR v_explicit IN ('shopping buddy', 'shopping_buddy', 'assistant') THEN
    NEW.created_by := 'Shopping Buddy';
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

  IF NEW.created_by IS NULL OR trim(NEW.created_by) = '' OR v_explicit IN ('chris', 'unknown') THEN
    NEW.created_by := 'unknown';
  END IF;
  NEW.added_by_kind := 'unknown';
  RETURN NEW;
END;
$$;

--
-- Name: set_user_active_group(uuid, uuid); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.set_user_active_group(p_user uuid, p_household uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF p_user IS NULL OR p_household IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO list_hub.user_state (user_id, active_group_id, updated_at)
  VALUES (p_user, p_household, now())
  ON CONFLICT (user_id) DO UPDATE
    SET active_group_id = EXCLUDED.active_group_id, updated_at = now();
END
$$;

--
-- Name: slugify(text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.slugify(p text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $_$
  SELECT coalesce(nullif(left(regexp_replace(regexp_replace(lower(trim(coalesce(p, ''))), '[^a-z0-9]+', '-', 'g'), '(^-+|-+$)', '', 'g'), 48), ''), 'item');
$_$;

--
-- Name: stores_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.stores_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: touch_find_request(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.touch_find_request() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

--
-- Name: trip_items_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.trip_items_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: trips_view_write(); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.trips_view_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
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
END $$;

--
-- Name: unique_list_slug(uuid, text); Type: FUNCTION; Schema: list_hub; Owner: -
--

CREATE FUNCTION list_hub.unique_list_slug(p_household uuid, p_base text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;

--
-- Name: admins; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.admins (
    user_id uuid NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE admins; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.admins IS 'List Hub admins: may create households. Managed with SQL only; clients cannot read or write it.';

--
-- Name: agent_tokens; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.agent_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    name text NOT NULL,
    token_hash text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    label text,
    capability text DEFAULT 'write'::text NOT NULL,
    list_id uuid,
    CONSTRAINT agent_tokens_capability_check CHECK ((capability = ANY (ARRAY['read'::text, 'write'::text]))),
    CONSTRAINT agent_tokens_hash_check CHECK ((char_length(token_hash) = 64)),
    CONSTRAINT agent_tokens_label_check CHECK (((label IS NULL) OR ((char_length(TRIM(BOTH FROM label)) >= 1) AND (char_length(label) <= 80)))),
    CONSTRAINT agent_tokens_name_check CHECK (((char_length(TRIM(BOTH FROM name)) >= 1) AND (char_length(name) <= 80)))
);

--
-- Name: TABLE agent_tokens; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.agent_tokens IS 'Household API tokens for AI agents. Store only sha256(token). Plaintext is shown once at create time.';

--
-- Name: COLUMN agent_tokens.label; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.agent_tokens.label IS 'Display label shown on items this token adds (e.g. House). Editable by household members. Falls back to name.';

--
-- Name: COLUMN agent_tokens.capability; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.agent_tokens.capability IS 'read = GET only. write = read plus add/remove/status. Existing tokens are write.';

--
-- Name: COLUMN agent_tokens.list_id; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.agent_tokens.list_id IS 'When set, the token may only see and change this list. Null = every list in the group.';

--
-- Name: app_settings; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.app_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE app_settings; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.app_settings IS 'RPC-only flags. self_serve_signup default false = invite-only.';

--
-- Name: areas; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.areas (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT areas_name_check CHECK (((char_length(TRIM(BOTH FROM name)) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT areas_slug_check CHECK (((slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'::text) AND (char_length(slug) <= 48)))
);

--
-- Name: TABLE areas; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.areas IS 'Groups lists inside a group by area of life (Home, Work, a two-person list).';

--
-- Name: category_cache; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.category_cache (
    group_id uuid NOT NULL,
    name_key text NOT NULL,
    category text NOT NULL,
    source text DEFAULT 'ai'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    subsection text,
    CONSTRAINT category_cache_category_check CHECK ((category = ANY (ARRAY['Food'::text, 'Household'::text, 'Personal care'::text, 'Personal Care'::text, 'Health'::text, 'Electronics'::text, 'Pets'::text, 'Baby'::text, 'Hardware'::text, 'Clothing'::text, 'Other'::text, 'Outdoor & Sports'::text, 'Auto'::text]))),
    CONSTRAINT category_cache_source_check CHECK ((source = ANY (ARRAY['ai'::text, 'local'::text, 'user'::text, 'barcode'::text])))
);

--
-- Name: COLUMN category_cache.subsection; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.category_cache.subsection IS 'Cached aisle for name_key. category remains the legacy section for old clients.';

--
-- Name: embed_tokens; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.embed_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    label text NOT NULL,
    token_hash text NOT NULL,
    created_by_user uuid,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by text,
    CONSTRAINT embed_tokens_hash_check CHECK ((char_length(token_hash) = 64)),
    CONSTRAINT embed_tokens_label_check CHECK (((char_length(TRIM(BOTH FROM label)) >= 1) AND (char_length(label) <= 80)))
);

--
-- Name: TABLE embed_tokens; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.embed_tokens IS 'Read-only embed tokens (prefix lhe_) for the List Hub TV / kiosk widget. Only sha256(token) is stored. Read and written through lh_* RPCs only.';

--
-- Name: groups; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    access_code text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    kroger_location_id text
);

--
-- Name: COLUMN groups.kroger_location_id; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.groups.kroger_location_id IS 'Kroger Products API locationId. Null means aisle info is not set up. Aisle data is fetched at request time and is not stored.';

--
-- Name: household_invites; Type: VIEW; Schema: list_hub; Owner: -
--

CREATE VIEW list_hub.household_invites AS
 SELECT id,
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
   FROM list_hub.group_invites;

--
-- Name: households; Type: VIEW; Schema: list_hub; Owner: -
--

CREATE VIEW list_hub.households AS
 SELECT id,
    name,
    access_code,
    created_at,
    kroger_location_id
   FROM list_hub.groups;

--
-- Name: item_prefs; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.item_prefs (
    group_id uuid NOT NULL,
    name_key text NOT NULL,
    preferred_store_id uuid,
    use_count integer DEFAULT 1 NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: item_removals; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.item_removals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    item_id uuid NOT NULL,
    item_name text NOT NULL,
    item_qty text,
    list_id uuid,
    list_kind text,
    list_name text,
    item_status text,
    removed_by_kind text NOT NULL,
    removed_by_token_id uuid,
    removed_by_user_id uuid,
    removed_by_label text,
    removed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT item_removals_kind_check CHECK ((removed_by_kind = ANY (ARRAY['agent'::text, 'member'::text, 'service'::text, 'unknown'::text])))
);

--
-- Name: TABLE item_removals; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.item_removals IS 'One row per deleted item. Written by the items_log_removal trigger. Agent removals carry the token id and label.';

--
-- Name: items; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    list_id uuid NOT NULL,
    name text NOT NULL,
    qty text,
    notes text,
    preferred_store_id uuid,
    status text DEFAULT 'needed'::text NOT NULL,
    discreet boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_by text DEFAULT 'unknown'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    category text,
    category_source text,
    barcode text,
    bought_at timestamp with time zone,
    trip_id uuid,
    target_price numeric(12,2),
    preferred_source text,
    product_links jsonb DEFAULT '[]'::jsonb NOT NULL,
    added_by_user_id uuid,
    added_by_kind text DEFAULT 'unknown'::text NOT NULL,
    subsection text,
    agent_state text,
    agent_note text,
    added_by_token_id uuid,
    agent_by_token_id uuid,
    CONSTRAINT items_added_by_kind_check CHECK ((added_by_kind = ANY (ARRAY['member'::text, 'assistant'::text, 'unknown'::text]))),
    CONSTRAINT items_agent_state_check CHECK (((agent_state IS NULL) OR (agent_state = ANY (ARRAY['in_cart'::text, 'unavailable'::text])))),
    CONSTRAINT items_category_check CHECK (((category IS NULL) OR (category = ANY (ARRAY['Food'::text, 'Household'::text, 'Personal care'::text, 'Personal Care'::text, 'Health'::text, 'Electronics'::text, 'Pets'::text, 'Baby'::text, 'Hardware'::text, 'Clothing'::text, 'Other'::text, 'Outdoor & Sports'::text, 'Auto'::text])))),
    CONSTRAINT items_category_source_check CHECK (((category_source IS NULL) OR (category_source = ANY (ARRAY['ai'::text, 'local'::text, 'user'::text, 'barcode'::text, 'cache'::text])))),
    CONSTRAINT items_product_links_check CHECK ((jsonb_typeof(product_links) = 'array'::text)),
    CONSTRAINT items_status_check CHECK ((status = ANY (ARRAY['needed'::text, 'have'::text, 'checked'::text, 'dropped'::text, 'bought'::text]))),
    CONSTRAINT items_target_price_check CHECK (((target_price IS NULL) OR (target_price >= (0)::numeric)))
);

--
-- Name: COLUMN items.target_price; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.target_price IS 'Wishlist target price in USD.';

--
-- Name: COLUMN items.preferred_source; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.preferred_source IS 'Free-text preferred seller/source (Amazon, eBay, FB Marketplace, …) in addition to preferred_store_id.';

--
-- Name: COLUMN items.product_links; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.product_links IS 'JSON array of {url, label?} or plain URL strings.';

--
-- Name: COLUMN items.added_by_kind; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.added_by_kind IS 'member | assistant (Shopping Buddy) | unknown (pre-attribution rows).';

--
-- Name: COLUMN items.subsection; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.subsection IS 'Store-aisle / second-level category (Produce, Dairy & Eggs, …). category remains the legacy section.';

--
-- Name: COLUMN items.agent_state; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.agent_state IS 'Agent cart progress while the item is still open (needed): in_cart or unavailable. Bought/checked-off uses items.status.';

--
-- Name: COLUMN items.agent_note; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.agent_note IS 'Optional note from an agent status update (store cart, out of stock, …).';

--
-- Name: COLUMN items.added_by_token_id; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.added_by_token_id IS 'Agent token that added this item. The app shows the token''s current label, so renaming the token relabels its items.';

--
-- Name: COLUMN items.agent_by_token_id; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.items.agent_by_token_id IS 'Agent token that last set agent_state or marked the item bought through lh-agent-api.';

--
-- Name: lh_find_requests; Type: VIEW; Schema: list_hub; Owner: -
--

CREATE VIEW list_hub.lh_find_requests WITH (security_invoker='true') AS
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
    updated_at
   FROM list_hub.find_requests;

--
-- Name: lh_finds; Type: VIEW; Schema: list_hub; Owner: -
--

CREATE VIEW list_hub.lh_finds WITH (security_invoker='true') AS
 SELECT id,
    item_id,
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
   FROM list_hub.finds;

--
-- Name: lh_items; Type: VIEW; Schema: list_hub; Owner: -
--

CREATE VIEW list_hub.lh_items WITH (security_invoker='true') AS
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
    subsection
   FROM list_hub.items;

--
-- Name: lists; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.lists (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    notes text,
    finalized_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    area_id uuid,
    CONSTRAINT lists_kind_check CHECK ((kind = ANY (ARRAY['needs'::text, 'grocery'::text, 'wish'::text, 'watch'::text, 'other'::text]))),
    CONSTRAINT lists_status_check CHECK ((status = ANY (ARRAY['open'::text, 'finalized'::text, 'archived'::text])))
);

--
-- Name: COLUMN lists.area_id; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON COLUMN list_hub.lists.area_id IS 'Optional area of life this list belongs to. Null lists still show; the app groups them under Home.';

--
-- Name: purchases; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    name text NOT NULL,
    name_key text NOT NULL,
    purchased_at timestamp with time zone DEFAULT now() NOT NULL,
    source text DEFAULT 'checkoff'::text NOT NULL,
    store_id uuid,
    store_name text,
    qty text,
    category text,
    subsection text,
    item_id uuid,
    trip_id uuid,
    external_ref text,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT purchases_name_check CHECK ((char_length(TRIM(BOTH FROM name)) >= 1)),
    CONSTRAINT purchases_source_check CHECK ((source ~ '^[a-z0-9_-]{2,32}$'::text))
);

--
-- Name: TABLE purchases; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.purchases IS 'Purchase events. source=checkoff (List check-off / trip), backfill, or a store slug (publix, sams, walmart, amazon) for imported order history. external_ref de-duplicates imports.';

--
-- Name: repurchase_overrides; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.repurchase_overrides (
    group_id uuid NOT NULL,
    name_key text NOT NULL,
    factor numeric(6,3) DEFAULT 1 NOT NULL,
    signals integer DEFAULT 0 NOT NULL,
    last_signal text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT repurchase_overrides_factor_check CHECK (((factor > (0)::numeric) AND (factor <= (3)::numeric)))
);

--
-- Name: TABLE repurchase_overrides; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.repurchase_overrides IS 'Learned per-item multiplier on the repurchase interval. Each "I still needed it" signal multiplies by 0.7 (floor 0.1).';

--
-- Name: store_aisle_orders; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.store_aisle_orders (
    group_id uuid NOT NULL,
    store_id uuid NOT NULL,
    aisles jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text,
    CONSTRAINT store_aisle_orders_aisles_check CHECK ((jsonb_typeof(aisles) = 'array'::text))
);

--
-- Name: TABLE store_aisle_orders; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.store_aisle_orders IS 'Group walk order at a store. Array of aisle names (Produce, Dairy & Eggs, ...). Used as the store-list order when set; otherwise the app default section/subsection order.';

--
-- Name: stores; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.stores (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    group_id uuid NOT NULL,
    app_hint text,
    CONSTRAINT stores_kind_check CHECK ((kind = ANY (ARRAY['grocery'::text, 'club'::text, 'general'::text, 'online'::text, 'other'::text])))
);

--
-- Name: trip_items; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.trip_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trip_id uuid NOT NULL,
    group_id uuid NOT NULL,
    item_id uuid,
    name text NOT NULL,
    qty text,
    category text,
    checked boolean DEFAULT false NOT NULL,
    checked_at timestamp with time zone,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    subsection text
);

--
-- Name: trips; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.trips (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    store_id uuid,
    store_name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    export_target text,
    export_status text DEFAULT 'none'::text NOT NULL,
    export_payload jsonb,
    notes text,
    CONSTRAINT trips_export_status_check CHECK ((export_status = ANY (ARRAY['none'::text, 'pending'::text, 'sent'::text, 'failed'::text]))),
    CONSTRAINT trips_status_check CHECK ((status = ANY (ARRAY['active'::text, 'done'::text, 'cancelled'::text])))
);

--
-- Name: user_state; Type: TABLE; Schema: list_hub; Owner: -
--

CREATE TABLE list_hub.user_state (
    user_id uuid NOT NULL,
    active_group_id uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE user_state; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON TABLE list_hub.user_state IS 'Active group for a signed-in user. RPC only; clients have no grants.';

--
-- Name: admins admins_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.admins
    ADD CONSTRAINT admins_pkey PRIMARY KEY (user_id);

--
-- Name: agent_tokens agent_tokens_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.agent_tokens
    ADD CONSTRAINT agent_tokens_pkey PRIMARY KEY (id);

--
-- Name: app_settings app_settings_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.app_settings
    ADD CONSTRAINT app_settings_pkey PRIMARY KEY (key);

--
-- Name: areas areas_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.areas
    ADD CONSTRAINT areas_pkey PRIMARY KEY (id);

--
-- Name: category_cache category_cache_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.category_cache
    ADD CONSTRAINT category_cache_pkey PRIMARY KEY (group_id, name_key);

--
-- Name: embed_tokens embed_tokens_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.embed_tokens
    ADD CONSTRAINT embed_tokens_pkey PRIMARY KEY (id);

--
-- Name: find_requests find_requests_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.find_requests
    ADD CONSTRAINT find_requests_pkey PRIMARY KEY (id);

--
-- Name: finds finds_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.finds
    ADD CONSTRAINT finds_pkey PRIMARY KEY (id);

--
-- Name: group_invites household_invites_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.group_invites
    ADD CONSTRAINT household_invites_pkey PRIMARY KEY (id);

--
-- Name: groups households_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.groups
    ADD CONSTRAINT households_pkey PRIMARY KEY (id);

--
-- Name: item_prefs item_prefs_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.item_prefs
    ADD CONSTRAINT item_prefs_pkey PRIMARY KEY (group_id, name_key);

--
-- Name: item_removals item_removals_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.item_removals
    ADD CONSTRAINT item_removals_pkey PRIMARY KEY (id);

--
-- Name: items items_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.items
    ADD CONSTRAINT items_pkey PRIMARY KEY (id);

--
-- Name: lists lists_household_id_slug_key; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.lists
    ADD CONSTRAINT lists_household_id_slug_key UNIQUE (group_id, slug);

--
-- Name: lists lists_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.lists
    ADD CONSTRAINT lists_pkey PRIMARY KEY (id);

--
-- Name: members members_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (group_id, email);

--
-- Name: purchases purchases_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.purchases
    ADD CONSTRAINT purchases_pkey PRIMARY KEY (id);

--
-- Name: repurchase_overrides repurchase_overrides_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.repurchase_overrides
    ADD CONSTRAINT repurchase_overrides_pkey PRIMARY KEY (group_id, name_key);

--
-- Name: store_aisle_orders store_aisle_orders_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.store_aisle_orders
    ADD CONSTRAINT store_aisle_orders_pkey PRIMARY KEY (group_id, store_id);

--
-- Name: stores stores_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.stores
    ADD CONSTRAINT stores_pkey PRIMARY KEY (id);

--
-- Name: trip_items trip_items_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trip_items
    ADD CONSTRAINT trip_items_pkey PRIMARY KEY (id);

--
-- Name: trips trips_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trips
    ADD CONSTRAINT trips_pkey PRIMARY KEY (id);

--
-- Name: user_state user_state_pkey; Type: CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.user_state
    ADD CONSTRAINT user_state_pkey PRIMARY KEY (user_id);

--
-- Name: agent_tokens_hash_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX agent_tokens_hash_uq ON list_hub.agent_tokens USING btree (token_hash);

--
-- Name: agent_tokens_hh_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX agent_tokens_hh_idx ON list_hub.agent_tokens USING btree (group_id, created_at DESC);

--
-- Name: agent_tokens_list_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX agent_tokens_list_idx ON list_hub.agent_tokens USING btree (list_id) WHERE (list_id IS NOT NULL);

--
-- Name: areas_group_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX areas_group_idx ON list_hub.areas USING btree (group_id, sort_order, name);

--
-- Name: areas_group_slug_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX areas_group_slug_uq ON list_hub.areas USING btree (group_id, slug);

--
-- Name: embed_tokens_hash_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX embed_tokens_hash_uq ON list_hub.embed_tokens USING btree (token_hash);

--
-- Name: embed_tokens_hh_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX embed_tokens_hh_idx ON list_hub.embed_tokens USING btree (group_id, created_at DESC);

--
-- Name: find_requests_due_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX find_requests_due_idx ON list_hub.find_requests USING btree (status, next_run_at) WHERE (status = ANY (ARRAY['pending'::text, 'active'::text]));

--
-- Name: find_requests_household_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX find_requests_household_idx ON list_hub.find_requests USING btree (group_id, status);

--
-- Name: find_requests_item_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX find_requests_item_idx ON list_hub.find_requests USING btree (item_id, created_at DESC);

--
-- Name: finds_household_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX finds_household_idx ON list_hub.finds USING btree (group_id, found_at DESC);

--
-- Name: finds_item_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX finds_item_idx ON list_hub.finds USING btree (item_id, found_at DESC);

--
-- Name: household_invites_email_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX household_invites_email_idx ON list_hub.group_invites USING btree (email) WHERE (email IS NOT NULL);

--
-- Name: household_invites_hash_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX household_invites_hash_uq ON list_hub.group_invites USING btree (token_hash);

--
-- Name: household_invites_hh_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX household_invites_hh_idx ON list_hub.group_invites USING btree (group_id, created_at DESC);

--
-- Name: item_removals_hh_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX item_removals_hh_idx ON list_hub.item_removals USING btree (group_id, removed_at DESC);

--
-- Name: items_added_by_token_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX items_added_by_token_idx ON list_hub.items USING btree (added_by_token_id) WHERE (added_by_token_id IS NOT NULL);

--
-- Name: items_list_id_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX items_list_id_idx ON list_hub.items USING btree (list_id);

--
-- Name: items_status_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX items_status_idx ON list_hub.items USING btree (status);

--
-- Name: lists_area_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX lists_area_idx ON list_hub.lists USING btree (area_id) WHERE (area_id IS NOT NULL);

--
-- Name: lists_household_id_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX lists_household_id_idx ON list_hub.lists USING btree (group_id);

--
-- Name: members_group_user_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX members_group_user_uq ON list_hub.members USING btree (group_id, user_id) WHERE (user_id IS NOT NULL);

--
-- Name: INDEX members_group_user_uq; Type: COMMENT; Schema: list_hub; Owner: -
--

COMMENT ON INDEX list_hub.members_group_user_uq IS 'A person may belong to several groups, but only once per group.';

--
-- Name: purchases_external_ref_uq; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX purchases_external_ref_uq ON list_hub.purchases USING btree (group_id, source, external_ref) WHERE (external_ref IS NOT NULL);

--
-- Name: purchases_hh_key_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX purchases_hh_key_idx ON list_hub.purchases USING btree (group_id, name_key, purchased_at DESC);

--
-- Name: purchases_item_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX purchases_item_idx ON list_hub.purchases USING btree (item_id, purchased_at DESC);

--
-- Name: stores_household_slug_uidx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE UNIQUE INDEX stores_household_slug_uidx ON list_hub.stores USING btree (group_id, slug);

--
-- Name: trip_items_trip_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX trip_items_trip_idx ON list_hub.trip_items USING btree (trip_id);

--
-- Name: trips_household_idx; Type: INDEX; Schema: list_hub; Owner: -
--

CREATE INDEX trips_household_idx ON list_hub.trips USING btree (group_id, status);

--
-- Name: agent_tokens agent_tokens_label_default; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER agent_tokens_label_default BEFORE INSERT OR UPDATE OF label, name ON list_hub.agent_tokens FOR EACH ROW EXECUTE FUNCTION list_hub.agent_token_label_default();

--
-- Name: find_requests find_requests_cancel_prior; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER find_requests_cancel_prior AFTER INSERT ON list_hub.find_requests FOR EACH ROW EXECUTE FUNCTION list_hub.cancel_prior_find_requests();

--
-- Name: find_requests find_requests_set_defaults; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER find_requests_set_defaults BEFORE INSERT ON list_hub.find_requests FOR EACH ROW EXECUTE FUNCTION list_hub.set_find_request_defaults();

--
-- Name: find_requests find_requests_touch; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER find_requests_touch BEFORE UPDATE ON list_hub.find_requests FOR EACH ROW EXECUTE FUNCTION list_hub.touch_find_request();

--
-- Name: finds finds_set_defaults; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER finds_set_defaults BEFORE INSERT ON list_hub.finds FOR EACH ROW EXECUTE FUNCTION list_hub.set_find_defaults();

--
-- Name: groups groups_home_area; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER groups_home_area AFTER INSERT ON list_hub.groups FOR EACH ROW EXECUTE FUNCTION list_hub.groups_ensure_home_area();

--
-- Name: items items_log_removal; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER items_log_removal AFTER DELETE ON list_hub.items FOR EACH ROW EXECUTE FUNCTION list_hub.items_log_removal();

--
-- Name: items items_record_purchase; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER items_record_purchase AFTER UPDATE OF status ON list_hub.items FOR EACH ROW EXECUTE FUNCTION list_hub.items_record_purchase();

--
-- Name: items items_set_adder; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER items_set_adder BEFORE INSERT ON list_hub.items FOR EACH ROW EXECUTE FUNCTION list_hub.set_item_adder();

--
-- Name: lists lists_default_area; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER lists_default_area BEFORE INSERT OR UPDATE OF area_id, group_id ON list_hub.lists FOR EACH ROW EXECUTE FUNCTION list_hub.lists_default_area();

--
-- Name: purchases purchases_fill; Type: TRIGGER; Schema: list_hub; Owner: -
--

CREATE TRIGGER purchases_fill BEFORE INSERT OR UPDATE ON list_hub.purchases FOR EACH ROW EXECUTE FUNCTION list_hub.purchases_fill();

--
-- Name: admins admins_user_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.admins
    ADD CONSTRAINT admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: agent_tokens agent_tokens_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.agent_tokens
    ADD CONSTRAINT agent_tokens_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: agent_tokens agent_tokens_list_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.agent_tokens
    ADD CONSTRAINT agent_tokens_list_id_fkey FOREIGN KEY (list_id) REFERENCES list_hub.lists(id) ON DELETE CASCADE;

--
-- Name: areas areas_group_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.areas
    ADD CONSTRAINT areas_group_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: category_cache category_cache_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.category_cache
    ADD CONSTRAINT category_cache_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: embed_tokens embed_tokens_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.embed_tokens
    ADD CONSTRAINT embed_tokens_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: find_requests find_requests_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.find_requests
    ADD CONSTRAINT find_requests_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: find_requests find_requests_item_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.find_requests
    ADD CONSTRAINT find_requests_item_id_fkey FOREIGN KEY (item_id) REFERENCES list_hub.items(id) ON DELETE CASCADE;

--
-- Name: finds finds_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.finds
    ADD CONSTRAINT finds_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: finds finds_item_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.finds
    ADD CONSTRAINT finds_item_id_fkey FOREIGN KEY (item_id) REFERENCES list_hub.items(id) ON DELETE CASCADE;

--
-- Name: group_invites household_invites_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.group_invites
    ADD CONSTRAINT household_invites_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: item_prefs item_prefs_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.item_prefs
    ADD CONSTRAINT item_prefs_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: item_prefs item_prefs_preferred_store_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.item_prefs
    ADD CONSTRAINT item_prefs_preferred_store_id_fkey FOREIGN KEY (preferred_store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;

--
-- Name: items items_added_by_token_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.items
    ADD CONSTRAINT items_added_by_token_id_fkey FOREIGN KEY (added_by_token_id) REFERENCES list_hub.agent_tokens(id) ON DELETE SET NULL;

--
-- Name: items items_agent_by_token_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.items
    ADD CONSTRAINT items_agent_by_token_id_fkey FOREIGN KEY (agent_by_token_id) REFERENCES list_hub.agent_tokens(id) ON DELETE SET NULL;

--
-- Name: items items_list_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.items
    ADD CONSTRAINT items_list_id_fkey FOREIGN KEY (list_id) REFERENCES list_hub.lists(id) ON DELETE CASCADE;

--
-- Name: items items_preferred_store_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.items
    ADD CONSTRAINT items_preferred_store_id_fkey FOREIGN KEY (preferred_store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;

--
-- Name: lists lists_area_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.lists
    ADD CONSTRAINT lists_area_id_fkey FOREIGN KEY (area_id) REFERENCES list_hub.areas(id) ON DELETE SET NULL;

--
-- Name: lists lists_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.lists
    ADD CONSTRAINT lists_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: members members_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.members
    ADD CONSTRAINT members_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: members members_user_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.members
    ADD CONSTRAINT members_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

--
-- Name: purchases purchases_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.purchases
    ADD CONSTRAINT purchases_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: purchases purchases_item_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.purchases
    ADD CONSTRAINT purchases_item_id_fkey FOREIGN KEY (item_id) REFERENCES list_hub.items(id) ON DELETE SET NULL;

--
-- Name: purchases purchases_store_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.purchases
    ADD CONSTRAINT purchases_store_id_fkey FOREIGN KEY (store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;

--
-- Name: purchases purchases_trip_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.purchases
    ADD CONSTRAINT purchases_trip_id_fkey FOREIGN KEY (trip_id) REFERENCES list_hub.trips(id) ON DELETE SET NULL;

--
-- Name: repurchase_overrides repurchase_overrides_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.repurchase_overrides
    ADD CONSTRAINT repurchase_overrides_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: store_aisle_orders store_aisle_orders_group_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.store_aisle_orders
    ADD CONSTRAINT store_aisle_orders_group_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: store_aisle_orders store_aisle_orders_store_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.store_aisle_orders
    ADD CONSTRAINT store_aisle_orders_store_id_fkey FOREIGN KEY (store_id) REFERENCES list_hub.stores(id) ON DELETE CASCADE;

--
-- Name: stores stores_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.stores
    ADD CONSTRAINT stores_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: trip_items trip_items_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trip_items
    ADD CONSTRAINT trip_items_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: trip_items trip_items_item_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trip_items
    ADD CONSTRAINT trip_items_item_id_fkey FOREIGN KEY (item_id) REFERENCES list_hub.items(id) ON DELETE SET NULL;

--
-- Name: trip_items trip_items_trip_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trip_items
    ADD CONSTRAINT trip_items_trip_id_fkey FOREIGN KEY (trip_id) REFERENCES list_hub.trips(id) ON DELETE CASCADE;

--
-- Name: trips trips_household_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trips
    ADD CONSTRAINT trips_household_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;

--
-- Name: trips trips_store_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.trips
    ADD CONSTRAINT trips_store_id_fkey FOREIGN KEY (store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;

--
-- Name: user_state user_state_active_group_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.user_state
    ADD CONSTRAINT user_state_active_group_id_fkey FOREIGN KEY (active_group_id) REFERENCES list_hub.groups(id) ON DELETE SET NULL;

--
-- Name: user_state user_state_user_id_fkey; Type: FK CONSTRAINT; Schema: list_hub; Owner: -
--

ALTER TABLE ONLY list_hub.user_state
    ADD CONSTRAINT user_state_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: admins; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.admins ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_tokens; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.agent_tokens ENABLE ROW LEVEL SECURITY;

--
-- Name: agent_tokens agent_tokens_member_select; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY agent_tokens_member_select ON list_hub.agent_tokens FOR SELECT TO authenticated USING (list_hub.is_member(group_id));

--
-- Name: app_settings; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.app_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: areas; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.areas ENABLE ROW LEVEL SECURITY;

--
-- Name: areas areas_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY areas_member ON list_hub.areas TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: category_cache; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.category_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: category_cache category_cache_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY category_cache_member ON list_hub.category_cache TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: embed_tokens; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.embed_tokens ENABLE ROW LEVEL SECURITY;

--
-- Name: find_requests; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.find_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: find_requests find_requests_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY find_requests_member ON list_hub.find_requests TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: finds; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.finds ENABLE ROW LEVEL SECURITY;

--
-- Name: finds finds_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY finds_member ON list_hub.finds TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: group_invites; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.group_invites ENABLE ROW LEVEL SECURITY;

--
-- Name: groups; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.groups ENABLE ROW LEVEL SECURITY;

--
-- Name: groups households_member_select; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY households_member_select ON list_hub.groups FOR SELECT TO authenticated USING (list_hub.is_member(id));

--
-- Name: item_prefs; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.item_prefs ENABLE ROW LEVEL SECURITY;

--
-- Name: item_prefs item_prefs_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY item_prefs_member ON list_hub.item_prefs TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: item_removals; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.item_removals ENABLE ROW LEVEL SECURITY;

--
-- Name: item_removals item_removals_member_select; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY item_removals_member_select ON list_hub.item_removals FOR SELECT TO authenticated USING (list_hub.is_member(group_id));

--
-- Name: items; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.items ENABLE ROW LEVEL SECURITY;

--
-- Name: items items_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY items_member ON list_hub.items TO authenticated USING ((EXISTS ( SELECT 1
   FROM list_hub.lists l
  WHERE ((l.id = items.list_id) AND list_hub.is_member(l.group_id))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM list_hub.lists l
  WHERE ((l.id = items.list_id) AND list_hub.is_member(l.group_id)))));

--
-- Name: lists; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.lists ENABLE ROW LEVEL SECURITY;

--
-- Name: lists lists_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY lists_member ON list_hub.lists TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: members; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.members ENABLE ROW LEVEL SECURITY;

--
-- Name: members members_member_select; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY members_member_select ON list_hub.members FOR SELECT TO authenticated USING (list_hub.is_member(group_id));

--
-- Name: purchases; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.purchases ENABLE ROW LEVEL SECURITY;

--
-- Name: purchases purchases_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY purchases_member ON list_hub.purchases TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: repurchase_overrides; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.repurchase_overrides ENABLE ROW LEVEL SECURITY;

--
-- Name: repurchase_overrides repurchase_overrides_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY repurchase_overrides_member ON list_hub.repurchase_overrides TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: store_aisle_orders; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.store_aisle_orders ENABLE ROW LEVEL SECURITY;

--
-- Name: store_aisle_orders store_aisle_orders_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY store_aisle_orders_member ON list_hub.store_aisle_orders TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: stores; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.stores ENABLE ROW LEVEL SECURITY;

--
-- Name: stores stores_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY stores_member ON list_hub.stores TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: trip_items; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.trip_items ENABLE ROW LEVEL SECURITY;

--
-- Name: trip_items trip_items_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY trip_items_member ON list_hub.trip_items TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: trips; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.trips ENABLE ROW LEVEL SECURITY;

--
-- Name: trips trips_member; Type: POLICY; Schema: list_hub; Owner: -
--

CREATE POLICY trips_member ON list_hub.trips TO authenticated USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

--
-- Name: user_state; Type: ROW SECURITY; Schema: list_hub; Owner: -
--

ALTER TABLE list_hub.user_state ENABLE ROW LEVEL SECURITY;

--
-- PostgreSQL database dump complete
--
