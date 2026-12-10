-- Recents, learned aisle order, list/group archive, agent-fn lockdown.
-- Additive and idempotent (IF NOT EXISTS / CREATE OR REPLACE). Prod may record a
-- different version number than 20261210120000, so this file does not assume
-- that name; it only requires the phase-one + parity schema already applied.
--
-- Security: hosted Supabase default-grants EXECUTE on new functions to anon and
-- authenticated. REVOKE FROM PUBLIC alone is not enough. Every public.lh_agent_*
-- function is locked to service_role (lh_agent_token_labels also to authenticated).
-- New SECURITY DEFINER functions here revoke PUBLIC, anon, and authenticated
-- before granting the roles that should call them.

-- ---------------------------------------------------------------------------
-- 1. Agent function lockdown (matches prod list_hub_agent_fn_lockdown)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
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

-- ---------------------------------------------------------------------------
-- 2. Columns and recents table
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.items ADD COLUMN IF NOT EXISTS checked_at timestamp with time zone;
ALTER TABLE list_hub.items ADD COLUMN IF NOT EXISTS checked_trip_id uuid;
ALTER TABLE list_hub.items ADD COLUMN IF NOT EXISTS checked_store_id uuid;
ALTER TABLE list_hub.items ADD COLUMN IF NOT EXISTS checked_store_name text;

DO $$ BEGIN
  ALTER TABLE list_hub.items
    ADD CONSTRAINT items_checked_trip_id_fkey
    FOREIGN KEY (checked_trip_id) REFERENCES list_hub.trips(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.items
    ADD CONSTRAINT items_checked_store_id_fkey
    FOREIGN KEY (checked_store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE list_hub.groups ADD COLUMN IF NOT EXISTS archived_at timestamp with time zone;
ALTER TABLE list_hub.groups ADD COLUMN IF NOT EXISTS archived_by text;

ALTER TABLE list_hub.store_aisle_orders ADD COLUMN IF NOT EXISTS learned_aisles jsonb;
ALTER TABLE list_hub.store_aisle_orders ADD COLUMN IF NOT EXISTS manual_override boolean NOT NULL DEFAULT false;

UPDATE list_hub.store_aisle_orders
   SET manual_override = true
 WHERE manual_override IS NOT TRUE
   AND jsonb_typeof(aisles) = 'array'
   AND jsonb_array_length(aisles) > 0;

CREATE TABLE IF NOT EXISTS list_hub.recents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid NOT NULL,
    item_id uuid,
    trip_item_id uuid,
    name text NOT NULL,
    qty text,
    checked_at timestamp with time zone DEFAULT now() NOT NULL,
    trip_id uuid,
    store_id uuid,
    store_name text,
    list_id uuid,
    created_by text,
    CONSTRAINT recents_name_check CHECK (char_length(TRIM(BOTH FROM name)) >= 1)
);

DO $$ BEGIN
  ALTER TABLE list_hub.recents ADD CONSTRAINT recents_pkey PRIMARY KEY (id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.recents
    ADD CONSTRAINT recents_group_id_fkey FOREIGN KEY (group_id) REFERENCES list_hub.groups(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.recents
    ADD CONSTRAINT recents_item_id_fkey FOREIGN KEY (item_id) REFERENCES list_hub.items(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.recents
    ADD CONSTRAINT recents_trip_id_fkey FOREIGN KEY (trip_id) REFERENCES list_hub.trips(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.recents
    ADD CONSTRAINT recents_store_id_fkey FOREIGN KEY (store_id) REFERENCES list_hub.stores(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE list_hub.recents
    ADD CONSTRAINT recents_list_id_fkey FOREIGN KEY (list_id) REFERENCES list_hub.lists(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS recents_item_uniq
  ON list_hub.recents (group_id, item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS recents_trip_item_uniq
  ON list_hub.recents (group_id, trip_item_id) WHERE trip_item_id IS NOT NULL AND item_id IS NULL;
CREATE INDEX IF NOT EXISTS recents_group_checked_idx
  ON list_hub.recents (group_id, checked_at DESC);

ALTER TABLE list_hub.recents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS recents_member ON list_hub.recents;
CREATE POLICY recents_member ON list_hub.recents TO authenticated
  USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE list_hub.recents TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE list_hub.recents TO service_role;

COMMENT ON TABLE list_hub.recents IS
  'Check-off log. Newest first. trip_id/store are the trip or store at check-off. Survives Clear (bought).';

-- ---------------------------------------------------------------------------
-- 3. Views
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW list_hub.lh_items WITH (security_invoker='true') AS
 SELECT id, list_id, name, qty, notes, preferred_store_id, status, discreet, sort_order,
        created_by, created_at, updated_at, category, category_source, barcode, bought_at,
        trip_id, target_price, preferred_source, product_links, added_by_user_id, added_by_kind,
        subsection, checked_at, checked_trip_id, checked_store_id, checked_store_name
   FROM list_hub.items;

CREATE OR REPLACE VIEW public.lh_items WITH (security_invoker='true') AS
 SELECT id, list_id, name, qty, notes, preferred_store_id, status, discreet, sort_order,
        created_by, created_at, updated_at, category, category_source, barcode, bought_at,
        trip_id, target_price, preferred_source, product_links, added_by_user_id, added_by_kind,
        subsection, agent_state, agent_note, added_by_token_id, agent_by_token_id,
        checked_at, checked_trip_id, checked_store_id, checked_store_name
   FROM list_hub.items;

CREATE OR REPLACE VIEW public.lh_store_aisle_orders WITH (security_invoker='true') AS
 SELECT group_id, group_id AS household_id, store_id, aisles, updated_at, updated_by,
        learned_aisles, manual_override
   FROM list_hub.store_aisle_orders;

CREATE OR REPLACE VIEW public.lh_groups WITH (security_invoker='true') AS
 SELECT id, name, access_code, created_at, kroger_location_id, archived_at, archived_by
   FROM list_hub.groups;

CREATE OR REPLACE VIEW public.lh_households WITH (security_invoker='true') AS
 SELECT id, name, access_code, created_at, kroger_location_id, archived_at, archived_by
   FROM list_hub.groups;

CREATE OR REPLACE VIEW public.lh_recents WITH (security_invoker='true') AS
 SELECT id, group_id, group_id AS household_id, item_id, trip_item_id, name, qty, checked_at,
        trip_id, store_id, store_name, list_id, created_by
   FROM list_hub.recents
  WHERE list_hub.is_member(group_id) OR list_hub.actor_is_service_role();

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_recents TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_recents TO service_role;

-- ---------------------------------------------------------------------------
-- 4. Recents + check-off stamps
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.upsert_recent(
  p_group_id uuid, p_item_id uuid, p_trip_item_id uuid, p_name text, p_qty text,
  p_checked_at timestamp with time zone, p_trip_id uuid, p_store_id uuid, p_store_name text,
  p_list_id uuid, p_by text
) RETURNS void
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF p_item_id IS NOT NULL THEN
    INSERT INTO list_hub.recents (
      group_id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, created_by)
    VALUES (
      p_group_id, p_item_id, p_trip_item_id, p_name, p_qty, coalesce(p_checked_at, now()),
      p_trip_id, p_store_id, p_store_name, p_list_id, left(coalesce(p_by, ''), 80))
    ON CONFLICT (group_id, item_id) WHERE item_id IS NOT NULL
    DO UPDATE SET
      name = EXCLUDED.name, qty = EXCLUDED.qty, checked_at = EXCLUDED.checked_at,
      trip_id = EXCLUDED.trip_id, store_id = EXCLUDED.store_id, store_name = EXCLUDED.store_name,
      trip_item_id = EXCLUDED.trip_item_id, list_id = EXCLUDED.list_id, created_by = EXCLUDED.created_by;
  ELSIF p_trip_item_id IS NOT NULL THEN
    INSERT INTO list_hub.recents (
      group_id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, created_by)
    VALUES (
      p_group_id, NULL, p_trip_item_id, p_name, p_qty, coalesce(p_checked_at, now()),
      p_trip_id, p_store_id, p_store_name, p_list_id, left(coalesce(p_by, ''), 80))
    ON CONFLICT (group_id, trip_item_id) WHERE trip_item_id IS NOT NULL AND item_id IS NULL
    DO UPDATE SET
      name = EXCLUDED.name, qty = EXCLUDED.qty, checked_at = EXCLUDED.checked_at,
      trip_id = EXCLUDED.trip_id, store_id = EXCLUDED.store_id, store_name = EXCLUDED.store_name,
      created_by = EXCLUDED.created_by;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.items_stamp_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_trip list_hub.trips;
  v_store list_hub.stores;
BEGIN
  IF TG_OP <> 'UPDATE' OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  SELECT l.group_id INTO v_hh FROM list_hub.lists l WHERE l.id = NEW.list_id;
  IF NEW.status IN ('checked', 'bought') AND OLD.status NOT IN ('checked', 'bought') THEN
    NEW.checked_at := coalesce(NEW.checked_at, now());
    IF NEW.checked_trip_id IS NULL THEN
      SELECT t.* INTO v_trip FROM list_hub.trips t
       WHERE t.group_id = v_hh AND t.status = 'active'
       ORDER BY (NEW.preferred_store_id IS NOT NULL AND t.store_id = NEW.preferred_store_id) DESC, t.created_at DESC
       LIMIT 1;
      IF v_trip.id IS NOT NULL THEN
        NEW.checked_trip_id := v_trip.id;
        NEW.trip_id := coalesce(NEW.trip_id, v_trip.id);
      END IF;
    END IF;
    IF NEW.checked_store_id IS NULL THEN
      IF NEW.checked_trip_id IS NOT NULL THEN
        SELECT t.store_id, t.store_name INTO NEW.checked_store_id, NEW.checked_store_name
          FROM list_hub.trips t WHERE t.id = NEW.checked_trip_id;
      ELSIF NEW.preferred_store_id IS NOT NULL THEN
        SELECT s.id, s.name INTO v_store FROM list_hub.stores s WHERE s.id = NEW.preferred_store_id;
        IF v_store.id IS NOT NULL THEN
          NEW.checked_store_id := v_store.id;
          NEW.checked_store_name := v_store.name;
        END IF;
      END IF;
    END IF;
  ELSIF NEW.status = 'needed' AND OLD.status IN ('checked', 'have') THEN
    NEW.checked_at := NULL;
    NEW.checked_trip_id := NULL;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS items_stamp_check ON list_hub.items;
CREATE TRIGGER items_stamp_check
  BEFORE UPDATE ON list_hub.items
  FOR EACH ROW EXECUTE FUNCTION list_hub.items_stamp_check();

CREATE OR REPLACE FUNCTION list_hub.items_write_recent() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_by text;
BEGIN
  SELECT l.group_id INTO v_hh FROM list_hub.lists l WHERE l.id = NEW.list_id;
  IF v_hh IS NULL THEN RETURN NEW; END IF;
  IF NEW.status IN ('checked', 'bought') AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    v_by := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email', NEW.created_by, 'member');
    PERFORM list_hub.upsert_recent(
      v_hh, NEW.id, NULL, NEW.name, NEW.qty, coalesce(NEW.checked_at, now()),
      coalesce(NEW.checked_trip_id, NEW.trip_id), NEW.checked_store_id, NEW.checked_store_name,
      NEW.list_id, v_by);
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'needed' AND OLD.status IN ('checked', 'have') THEN
    DELETE FROM list_hub.recents
     WHERE item_id = NEW.id AND checked_at > now() - interval '24 hours';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS items_write_recent ON list_hub.items;
CREATE TRIGGER items_write_recent
  AFTER INSERT OR UPDATE OF status ON list_hub.items
  FOR EACH ROW EXECUTE FUNCTION list_hub.items_write_recent();

CREATE OR REPLACE FUNCTION list_hub.trip_items_write_recent() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_trip list_hub.trips;
BEGIN
  IF NOT NEW.checked THEN
    IF TG_OP = 'UPDATE' AND OLD.checked AND NEW.item_id IS NULL THEN
      DELETE FROM list_hub.recents
       WHERE trip_item_id = NEW.id AND checked_at > now() - interval '24 hours';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.item_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_trip FROM list_hub.trips WHERE id = NEW.trip_id;
  IF v_trip.id IS NULL THEN RETURN NEW; END IF;
  PERFORM list_hub.upsert_recent(
    v_trip.group_id, NULL, NEW.id, NEW.name, NEW.qty, coalesce(NEW.checked_at, now()),
    v_trip.id, v_trip.store_id, v_trip.store_name, NULL, v_trip.created_by);
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS trip_items_write_recent ON list_hub.trip_items;
CREATE TRIGGER trip_items_write_recent
  AFTER INSERT OR UPDATE OF checked ON list_hub.trip_items
  FOR EACH ROW EXECUTE FUNCTION list_hub.trip_items_write_recent();

-- ---------------------------------------------------------------------------
-- 5. Learned aisle order
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.default_aisles() RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT '["Produce","Meat & Seafood","Deli","Dairy & Eggs","Bakery & Bread","Breakfast & Cereal","Pantry","Snacks","Beverages","Frozen","Cleaning","Paper & Plastic","Laundry","Kitchen","Home & Garden","Health & Medicine","Hygiene","Beauty","Pets","Electronics","Other"]'::jsonb;
$$;

CREATE OR REPLACE FUNCTION list_hub.refresh_learned_aisles(p_group_id uuid, p_store_id uuid) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_learned jsonb := '[]'::jsonb;
  v_row record;
  v_defaults jsonb := list_hub.default_aisles();
  v_seen text[] := ARRAY[]::text[];
  v_name text;
BEGIN
  IF p_group_id IS NULL OR p_store_id IS NULL THEN RETURN '[]'::jsonb; END IF;
  FOR v_row IN
    SELECT aisle, avg_pos FROM (
      SELECT coalesce(nullif(trim(ti.subsection), ''), nullif(trim(ti.category), ''), 'Other') AS aisle,
             avg(rn)::numeric AS avg_pos
        FROM (
          SELECT ti.subsection, ti.category,
                 row_number() OVER (PARTITION BY ti.trip_id ORDER BY ti.checked_at, ti.sort_order) AS rn
            FROM list_hub.trip_items ti
            JOIN list_hub.trips t ON t.id = ti.trip_id
           WHERE t.group_id = p_group_id
             AND t.store_id = p_store_id
             AND ti.checked
             AND ti.checked_at IS NOT NULL
        ) ti
       GROUP BY 1
    ) s
    ORDER BY avg_pos, aisle
  LOOP
    v_learned := v_learned || to_jsonb(v_row.aisle);
    v_seen := array_append(v_seen, v_row.aisle);
  END LOOP;
  FOR v_name IN SELECT jsonb_array_elements_text(v_defaults)
  LOOP
    IF NOT (v_name = ANY (v_seen)) THEN
      v_learned := v_learned || to_jsonb(v_name);
    END IF;
  END LOOP;
  IF jsonb_array_length(v_learned) = 0 THEN
    v_learned := v_defaults;
  END IF;
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, learned_aisles, updated_at, manual_override)
  VALUES (p_group_id, p_store_id, v_learned, v_learned, now(), false)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET learned_aisles = EXCLUDED.learned_aisles,
        aisles = CASE WHEN store_aisle_orders.manual_override THEN store_aisle_orders.aisles ELSE EXCLUDED.learned_aisles END,
        updated_at = now();
  RETURN v_learned;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.effective_aisle_order(p_group_id uuid, p_store_id uuid)
RETURNS json
LANGUAGE plpgsql STABLE
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.store_aisle_orders;
  v_aisles jsonb;
  v_source text := 'default';
BEGIN
  SELECT * INTO v_row FROM list_hub.store_aisle_orders
   WHERE group_id = p_group_id AND store_id = p_store_id;
  IF v_row.store_id IS NOT NULL AND v_row.manual_override
     AND jsonb_typeof(v_row.aisles) = 'array' AND jsonb_array_length(v_row.aisles) > 0 THEN
    v_aisles := v_row.aisles;
    v_source := 'manual';
  ELSIF v_row.store_id IS NOT NULL AND jsonb_typeof(v_row.learned_aisles) = 'array'
        AND jsonb_array_length(v_row.learned_aisles) > 0 THEN
    v_aisles := v_row.learned_aisles;
    v_source := 'learned';
  ELSIF v_row.store_id IS NOT NULL AND jsonb_typeof(v_row.aisles) = 'array'
        AND jsonb_array_length(v_row.aisles) > 0 THEN
    v_aisles := v_row.aisles;
    v_source := 'manual';
  ELSE
    v_aisles := '[]'::jsonb;
    v_source := 'default';
  END IF;
  RETURN json_build_object(
    'aisles', v_aisles,
    'source', v_source,
    'learned', coalesce(v_row.learned_aisles, '[]'::jsonb),
    'manual', coalesce(v_row.manual_override, false)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_set_store_aisle_order(p_store_id uuid, p_aisles jsonb) RETURNS json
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
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by, manual_override)
  VALUES (v_member.group_id, v_store.id, v_aisles, now(), v_member.display_name, true)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by, manual_override = true;
  RETURN json_build_object('ok', true, 'store_id', v_store.id, 'store', v_store.name,
                           'aisles', v_aisles, 'source', 'manual', 'manual', true);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_store_aisle_order(p_store_id uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_store list_hub.stores;
  v_eff json;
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
  v_eff := list_hub.effective_aisle_order(v_member.group_id, v_store.id);
  RETURN json_build_object(
    'store_id', v_store.id, 'store', v_store.name,
    'aisles', coalesce(v_eff -> 'aisles', '[]'::json),
    'source', v_eff ->> 'source',
    'learned', coalesce(v_eff -> 'learned', '[]'::json),
    'manual', coalesce((v_eff ->> 'manual')::boolean, false),
    'custom', (v_eff ->> 'source') IN ('manual', 'learned')
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_trip_complete(p_trip uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE t list_hub.trips; n_bought int; n_left int;
BEGIN
  SELECT * INTO t FROM list_hub.trips WHERE id = p_trip;
  IF t.id IS NULL OR NOT list_hub.is_member(t.group_id) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF t.status <> 'active' THEN
    RETURN json_build_object('ok', false, 'reason', 'not_active');
  END IF;
  UPDATE list_hub.items i
     SET status = 'bought', bought_at = now(), trip_id = t.id, updated_at = now(),
         checked_at = coalesce(i.checked_at, now()),
         checked_trip_id = coalesce(i.checked_trip_id, t.id),
         checked_store_id = coalesce(i.checked_store_id, t.store_id),
         checked_store_name = coalesce(i.checked_store_name, t.store_name)
    FROM list_hub.trip_items ti
   WHERE ti.trip_id = t.id AND ti.checked AND ti.item_id = i.id AND i.status <> 'bought';
  GET DIAGNOSTICS n_bought = ROW_COUNT;
  SELECT count(*) INTO n_left FROM list_hub.trip_items WHERE trip_id = t.id AND NOT checked;
  UPDATE list_hub.trips SET status = 'done', completed_at = now() WHERE id = t.id;
  PERFORM list_hub.refresh_learned_aisles(t.group_id, t.store_id);
  RETURN json_build_object('ok', true, 'bought', n_bought, 'left_on_list', n_left);
END
$$;

-- ---------------------------------------------------------------------------
-- 6. Member RPCs: recents, trip detail, one-off, list/group CRUD
-- ---------------------------------------------------------------------------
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
          SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at
            FROM list_hub.trip_items WHERE trip_id = v_trip.id
        ) ti
    ), '[]'::json)
  );
END
$$;

CREATE OR REPLACE FUNCTION public.lh_trip_add_one_off(p_trip uuid, p_name text, p_qty text DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_member list_hub.members;
  v_trip list_hub.trips;
  v_name text := left(trim(coalesce(p_name, '')), 200);
  v_qty text := nullif(left(trim(coalesce(p_qty, '')), 60), '');
  v_row list_hub.trip_items;
  v_sort int;
BEGIN
  SELECT * INTO v_member FROM list_hub.current_member_row();
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'name is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_trip FROM list_hub.trips WHERE id = p_trip AND group_id = v_member.group_id;
  IF v_trip.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_trip.status <> 'active' THEN
    RAISE EXCEPTION 'Trip is not active' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(max(sort_order), 0) + 1 INTO v_sort FROM list_hub.trip_items WHERE trip_id = v_trip.id;
  INSERT INTO list_hub.trip_items (trip_id, group_id, item_id, name, qty, sort_order)
  VALUES (v_trip.id, v_trip.group_id, NULL, v_name, v_qty, v_sort)
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'ok', true, 'id', v_row.id, 'name', v_row.name, 'qty', v_row.qty,
    'item_id', v_row.item_id, 'one_off', true);
END
$$;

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
  UPDATE list_hub.lists
     SET name = v_name, updated_at = now()
   WHERE id = p_id AND group_id = v_member.group_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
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
  UPDATE list_hub.lists SET status = v_status, updated_at = now()
   WHERE id = p_id AND group_id = v_member.group_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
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
  DELETE FROM list_hub.lists
   WHERE id = p_id AND group_id = v_member.group_id
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'deleted', true);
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
  IF v_member.group_id IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_member.role <> 'owner' THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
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
  v_id := v_member.group_id;
  SELECT name INTO v_name FROM list_hub.groups WHERE id = v_id;
  DELETE FROM list_hub.groups WHERE id = v_id;
  RETURN json_build_object('ok', true, 'id', v_id, 'name', v_name, 'deleted', true);
END
$$;

-- ---------------------------------------------------------------------------
-- 7. Bootstrap: recents, check metadata, recent trips, archived flags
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
    'areas', coalesce((SELECT json_agg(a ORDER BY a.sort_order, a.name) FROM (
        SELECT id, name, slug, sort_order FROM list_hub.areas WHERE group_id = hh
      ) a), '[]'),
    'stores', coalesce((SELECT json_agg(s ORDER BY s.sort_order, s.name) FROM (
        SELECT id, slug, name, kind, sort_order, app_hint FROM list_hub.stores WHERE group_id = hh AND active
      ) s), '[]'),
    'lists', coalesce((SELECT json_agg(l) FROM (
        SELECT id, slug, name, kind, status, area_id FROM list_hub.lists WHERE group_id = hh
      ) l), '[]'),
    'items', coalesce((SELECT json_agg(i ORDER BY i.created_at) FROM (
        SELECT it.id, it.list_id, it.name, it.qty, it.notes, it.preferred_store_id, it.status, it.discreet, it.created_by, it.created_at,
               it.category, it.category_source, it.barcode, it.subsection,
               it.checked_at, it.checked_trip_id, it.checked_store_id, it.checked_store_name, it.trip_id
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id = hh AND l.status <> 'archived' AND it.status IN ('needed','have','checked')
      ) i), '[]'),
    'history', coalesce((SELECT json_agg(h) FROM (
        SELECT min(it.name) AS name, lower(trim(it.name)) AS name_key, max(it.qty) AS qty,
               (array_agg(it.preferred_store_id ORDER BY it.created_at DESC) FILTER (WHERE it.preferred_store_id IS NOT NULL))[1] AS preferred_store_id,
               (array_agg(it.category ORDER BY it.created_at DESC) FILTER (WHERE it.category IS NOT NULL))[1] AS category,
               (array_agg(it.subsection ORDER BY it.created_at DESC) FILTER (WHERE it.subsection IS NOT NULL))[1] AS subsection,
               count(*) AS count, max(it.created_at) AS last_at
          FROM list_hub.items it JOIN list_hub.lists l ON l.id = it.list_id
         WHERE l.group_id = hh GROUP BY lower(trim(it.name))
         ORDER BY count(*) DESC, max(it.created_at) DESC LIMIT 400
      ) h), '[]'),
    'prefs', coalesce((SELECT json_agg(p) FROM (SELECT name_key, preferred_store_id, use_count, last_used_at FROM list_hub.item_prefs WHERE group_id = hh) p), '[]'),
    'cats', coalesce((SELECT json_object_agg(name_key, category) FROM list_hub.category_cache WHERE group_id = hh), '{}'),
    'subcats', coalesce((SELECT json_object_agg(name_key, subsection) FROM list_hub.category_cache WHERE group_id = hh AND subsection IS NOT NULL AND subsection <> ''), '{}'),
    'trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at, tr.export_target, tr.export_status,
               coalesce((SELECT json_agg(ti ORDER BY ti.sort_order, ti.created_at) FROM (
                 SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at
                   FROM list_hub.trip_items WHERE trip_id = tr.id
               ) ti), '[]') AS items
          FROM list_hub.trips tr WHERE tr.group_id = hh AND tr.status = 'active'
      ) t), '[]'),
    'recent_trips', coalesce((SELECT json_agg(t ORDER BY t.created_at DESC) FROM (
        SELECT tr.id, tr.store_id, tr.store_name, tr.status, tr.created_by, tr.created_at, tr.completed_at,
               coalesce((SELECT json_agg(ti ORDER BY ti.sort_order, ti.created_at) FROM (
                 SELECT id, item_id, name, qty, category, subsection, checked, checked_at, sort_order, created_at
                   FROM list_hub.trip_items WHERE trip_id = tr.id
               ) ti), '[]') AS items
          FROM list_hub.trips tr WHERE tr.group_id = hh
         ORDER BY tr.created_at DESC LIMIT 20
      ) t), '[]'),
    'recents', coalesce((
      SELECT json_agg(row_to_json(r) ORDER BY r.checked_at DESC)
        FROM (
          SELECT id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id
            FROM list_hub.recents WHERE group_id = hh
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

-- ---------------------------------------------------------------------------
-- 8. Agent RPCs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_agent_set_aisle_order(p_group_id uuid, p_store_id uuid, p_aisles jsonb, p_by text DEFAULT NULL) RETURNS json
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
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by, manual_override)
  VALUES (p_group_id, p_store_id, v_aisles, now(), left(coalesce(p_by, ''), 80), true)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by, manual_override = true;
  RETURN json_build_object('ok', true, 'store_id', p_store_id, 'aisles', v_aisles, 'source', 'manual',
                           'manual', true, 'updated_by', nullif(p_by, ''));
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_aisle_order(p_group_id uuid, p_store_id uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_store list_hub.stores;
  v_eff json;
BEGIN
  SELECT * INTO v_store FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_store.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  v_eff := list_hub.effective_aisle_order(p_group_id, p_store_id);
  RETURN json_build_object(
    'store_id', v_store.id, 'store', v_store.name,
    'aisles', coalesce(v_eff -> 'aisles', '[]'::json),
    'source', v_eff ->> 'source',
    'learned', coalesce(v_eff -> 'learned', '[]'::json),
    'manual', coalesce((v_eff ->> 'manual')::boolean, false)
  );
END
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
               t.status AS trip_status, t.created_at AS trip_created_at, t.completed_at AS trip_completed_at
          FROM list_hub.recents rec
          LEFT JOIN list_hub.trips t ON t.id = rec.trip_id
         WHERE rec.group_id = p_group_id
           AND (p_list_id IS NULL OR rec.list_id = p_list_id
                OR (rec.item_id IS NOT NULL AND EXISTS (
                      SELECT 1 FROM list_hub.items it WHERE it.id = rec.item_id AND it.list_id = p_list_id)))
         ORDER BY rec.checked_at DESC
         LIMIT v_limit
      ) r
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_add_trip_one_off(p_group_id uuid, p_trip_id uuid, p_name text, p_qty text DEFAULT NULL, p_sort integer DEFAULT 0) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_trip list_hub.trips;
  v_name text := left(trim(coalesce(p_name, '')), 200);
  v_qty text := nullif(left(trim(coalesce(p_qty, '')), 60), '');
  v_row list_hub.trip_items;
BEGIN
  SELECT * INTO v_trip FROM list_hub.trips WHERE id = p_trip_id AND group_id = p_group_id;
  IF v_trip.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_trip.status <> 'active' THEN RAISE EXCEPTION 'Trip is not active' USING ERRCODE = '22023'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'name is required' USING ERRCODE = '22023'; END IF;
  INSERT INTO list_hub.trip_items (trip_id, group_id, item_id, name, qty, sort_order)
  VALUES (p_trip_id, p_group_id, NULL, v_name, v_qty, coalesce(p_sort, 0))
  RETURNING * INTO v_row;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'qty', v_row.qty,
                           'item_id', NULL, 'one_off', true);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_refresh_learned_aisles(p_group_id uuid, p_store_id uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  RETURN json_build_object('ok', true, 'learned', list_hub.refresh_learned_aisles(p_group_id, p_store_id));
END
$$;

DROP FUNCTION IF EXISTS public.lh_agent_repurchase(uuid);
CREATE OR REPLACE FUNCTION public.lh_agent_repurchase(p_group_id uuid, p_list_id uuid DEFAULT NULL) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  RETURN coalesce((
    SELECT json_agg(row_to_json(x))
      FROM (
        SELECT r.*,
               (r.confident AND r.interval_days >= 1 AND r.days_since >= r.interval_days) AS due,
               EXISTS (
                 SELECT 1
                   FROM list_hub.items it
                   JOIN list_hub.lists l ON l.id = it.list_id
                  WHERE l.group_id = p_group_id
                    AND it.status = 'needed'
                    AND list_hub.purchase_name_key(it.name) = r.name_key
                    AND (p_list_id IS NULL OR it.list_id = p_list_id)
               ) AS on_list
          FROM list_hub.repurchase_stats(p_group_id) r
         WHERE p_list_id IS NULL OR EXISTS (
           SELECT 1 FROM list_hub.items it
            WHERE it.list_id = p_list_id
              AND list_hub.purchase_name_key(it.name) = r.name_key
         )
      ) x
  ), '[]'::json);
END
$$;

-- ---------------------------------------------------------------------------
-- 9. Grants: member fns to authenticated; agent fns locked again at the end
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lh_recents(integer)',
    'public.lh_trip_detail(uuid)',
    'public.lh_trip_add_one_off(uuid,text,text)',
    'public.lh_rename_list(uuid,text)',
    'public.lh_archive_list(uuid,boolean)',
    'public.lh_delete_list(uuid)',
    'public.lh_rename_group(text,uuid)',
    'public.lh_archive_group(boolean,uuid)',
    'public.lh_delete_group(uuid)',
    'public.lh_set_store_aisle_order(uuid,jsonb)',
    'public.lh_store_aisle_order(uuid)',
    'public.lh_trip_complete(uuid)',
    'public.lh_bootstrap(uuid,uuid)'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', fn);
    EXECUTE format('GRANT ALL ON FUNCTION %s TO authenticated', fn);
    EXECUTE format('GRANT ALL ON FUNCTION %s TO service_role', fn);
  END LOOP;
END
$$;

DO $$
DECLARE
  r record;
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
