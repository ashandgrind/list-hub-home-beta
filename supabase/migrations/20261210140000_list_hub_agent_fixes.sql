-- Agent API fixes from the first real-agent test.
-- Additive and idempotent. Do not deploy until the owner says yes.
--
-- Security: hosted Supabase default-grants EXECUTE on new functions to anon and
-- authenticated. REVOKE FROM PUBLIC alone is not enough. Every public.lh_agent_*
-- function is locked to service_role (lh_agent_token_labels also to authenticated).

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
ALTER TABLE list_hub.purchases ADD COLUMN IF NOT EXISTS price numeric;
ALTER TABLE list_hub.purchases ADD COLUMN IF NOT EXISTS order_ref text;
ALTER TABLE list_hub.purchases ADD COLUMN IF NOT EXISTS qty_num numeric;
ALTER TABLE list_hub.purchases ADD COLUMN IF NOT EXISTS qty_unit text;
ALTER TABLE list_hub.purchases ADD COLUMN IF NOT EXISTS receipt_key text;

DO $$ BEGIN
  ALTER TABLE list_hub.purchases
    ADD CONSTRAINT purchases_price_check CHECK (price IS NULL OR (price >= 0 AND price <= 1000000));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE list_hub.repurchase_overrides ADD COLUMN IF NOT EXISTS snooze_until timestamptz;
ALTER TABLE list_hub.repurchase_overrides ADD COLUMN IF NOT EXISTS never_ask boolean NOT NULL DEFAULT false;
ALTER TABLE list_hub.repurchase_overrides ADD COLUMN IF NOT EXISTS display_name text;
COMMENT ON TABLE list_hub.repurchase_overrides IS 'Learned per-item multiplier, plus snooze_until / never_ask for restock nudges.';

ALTER TABLE list_hub.trips ADD COLUMN IF NOT EXISTS created_by_token_id uuid;
DO $$ BEGIN
  ALTER TABLE list_hub.trips
    ADD CONSTRAINT trips_created_by_token_id_fkey
    FOREIGN KEY (created_by_token_id) REFERENCES list_hub.agent_tokens(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE list_hub.trip_items ADD COLUMN IF NOT EXISTS item_removed boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS list_hub.item_aliases (
  group_id uuid NOT NULL REFERENCES list_hub.groups(id) ON DELETE CASCADE,
  from_key text NOT NULL,
  to_key text NOT NULL,
  from_name text,
  to_name text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  created_by text,
  CONSTRAINT item_aliases_pkey PRIMARY KEY (group_id, from_key),
  CONSTRAINT item_aliases_from_check CHECK (char_length(TRIM(BOTH FROM from_key)) >= 1),
  CONSTRAINT item_aliases_to_check CHECK (char_length(TRIM(BOTH FROM to_key)) >= 1),
  CONSTRAINT item_aliases_not_self CHECK (from_key <> to_key)
);
ALTER TABLE list_hub.item_aliases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS item_aliases_member ON list_hub.item_aliases;
CREATE POLICY item_aliases_member ON list_hub.item_aliases TO authenticated
  USING (list_hub.is_member(group_id)) WITH CHECK (list_hub.is_member(group_id));
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE list_hub.item_aliases TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE list_hub.item_aliases TO service_role;
COMMENT ON TABLE list_hub.item_aliases IS
  'Per-group name aliases. from_key is treated as to_key (canonical) for repurchase stats, last-bought, recents, and import matching. Users or an AI set these; nothing is inferred.';

DROP INDEX IF EXISTS list_hub.purchases_order_ref_item_uq;
CREATE UNIQUE INDEX IF NOT EXISTS purchases_order_ref_receipt_uq
  ON list_hub.purchases (group_id, order_ref, receipt_key)
  WHERE order_ref IS NOT NULL AND receipt_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Views (new columns)
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS public.lh_purchases CASCADE;
CREATE VIEW public.lh_purchases WITH (security_invoker='true') AS
 SELECT id, group_id, group_id AS household_id, name, name_key, purchased_at, source,
        store_id, store_name, qty, qty_num, qty_unit, receipt_key, category, subsection, item_id, trip_id,
        external_ref, created_by, created_at, price, order_ref
   FROM list_hub.purchases;

CREATE OR REPLACE VIEW public.lh_trips WITH (security_invoker='true') AS
 SELECT id, group_id, group_id AS household_id, store_id, store_name, status,
        created_by, created_at, completed_at, export_target, export_status,
        export_payload, notes, created_by_token_id
   FROM list_hub.trips
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

CREATE OR REPLACE VIEW public.lh_trip_items WITH (security_invoker='true') AS
 SELECT id, trip_id, group_id, group_id AS household_id, item_id, name, qty,
        category, checked, checked_at, sort_order, created_at, subsection, item_removed
   FROM list_hub.trip_items
  WHERE (list_hub.is_member(group_id) OR list_hub.actor_is_service_role());

DROP TRIGGER IF EXISTS lh_trips_write ON public.lh_trips;
CREATE TRIGGER lh_trips_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trips
  FOR EACH ROW EXECUTE FUNCTION list_hub.trips_view_write();
DROP TRIGGER IF EXISTS lh_trip_items_write ON public.lh_trip_items;
CREATE TRIGGER lh_trip_items_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_trip_items
  FOR EACH ROW EXECUTE FUNCTION list_hub.trip_items_view_write();
DROP TRIGGER IF EXISTS lh_purchases_write ON public.lh_purchases;
CREATE TRIGGER lh_purchases_write INSTEAD OF INSERT OR DELETE OR UPDATE ON public.lh_purchases
  FOR EACH ROW EXECUTE FUNCTION list_hub.purchases_view_write();

-- ---------------------------------------------------------------------------
-- 3. View-write functions pick up new columns
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.purchases_view_write() RETURNS trigger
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
      qty, qty_num, qty_unit, receipt_key, category, subsection, item_id, trip_id, external_ref, created_by, created_at,
      price, order_ref)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.name, NEW.name_key,
      coalesce(NEW.purchased_at, now()), coalesce(NEW.source, 'checkoff'),
      NEW.store_id, NEW.store_name, NEW.qty, NEW.qty_num, NEW.qty_unit, NEW.receipt_key, NEW.category, NEW.subsection,
      NEW.item_id, NEW.trip_id, NEW.external_ref, NEW.created_by, coalesce(NEW.created_at, now()),
      NEW.price, NEW.order_ref)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.purchases SET
    group_id = v_gid, name = NEW.name, name_key = NEW.name_key,
    purchased_at = NEW.purchased_at, source = NEW.source, store_id = NEW.store_id,
    store_name = NEW.store_name, qty = NEW.qty, qty_num = NEW.qty_num, qty_unit = NEW.qty_unit,
    receipt_key = NEW.receipt_key, category = NEW.category,
    subsection = NEW.subsection, item_id = NEW.item_id, trip_id = NEW.trip_id,
    external_ref = NEW.external_ref, created_by = NEW.created_by,
    price = NEW.price, order_ref = NEW.order_ref
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.trips_view_write() RETURNS trigger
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
      completed_at, export_target, export_status, export_payload, notes, created_by_token_id)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), v_gid, NEW.store_id, NEW.store_name,
      coalesce(NEW.status, 'active'), NEW.created_by, coalesce(NEW.created_at, now()),
      NEW.completed_at, NEW.export_target, NEW.export_status, NEW.export_payload, NEW.notes,
      NEW.created_by_token_id)
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.trips SET
    group_id = v_gid, store_id = NEW.store_id, store_name = NEW.store_name,
    status = NEW.status, created_by = NEW.created_by, completed_at = NEW.completed_at,
    export_target = NEW.export_target, export_status = NEW.export_status,
    export_payload = NEW.export_payload, notes = NEW.notes,
    created_by_token_id = NEW.created_by_token_id
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.trip_items_view_write() RETURNS trigger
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
      sort_order, created_at, subsection, item_removed)
    VALUES (
      coalesce(NEW.id, gen_random_uuid()), NEW.trip_id, v_gid, NEW.item_id, NEW.name,
      NEW.qty, NEW.category, coalesce(NEW.checked, false), NEW.checked_at,
      coalesce(NEW.sort_order, 0), coalesce(NEW.created_at, now()), NEW.subsection,
      coalesce(NEW.item_removed, false))
    RETURNING id INTO v_id;
    NEW.id := v_id; NEW.group_id := v_gid; NEW.household_id := v_gid;
    RETURN NEW;
  END IF;
  UPDATE list_hub.trip_items SET
    trip_id = NEW.trip_id, group_id = v_gid, item_id = NEW.item_id, name = NEW.name,
    qty = NEW.qty, category = NEW.category, checked = NEW.checked,
    checked_at = NEW.checked_at, sort_order = NEW.sort_order, subsection = NEW.subsection,
    item_removed = coalesce(NEW.item_removed, item_removed)
   WHERE id = OLD.id;
  NEW.group_id := v_gid; NEW.household_id := v_gid;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Recents: fill store_name, record list check-offs, backfill
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.store_name_of(p_store_id uuid) RETURNS text
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT s.name FROM list_hub.stores s WHERE s.id = p_store_id;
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
    IF NEW.checked_store_id IS NOT NULL AND nullif(trim(coalesce(NEW.checked_store_name, '')), '') IS NULL THEN
      NEW.checked_store_name := list_hub.store_name_of(NEW.checked_store_id);
    END IF;
  ELSIF NEW.status = 'needed' AND OLD.status IN ('checked', 'have') THEN
    NEW.checked_at := NULL;
    NEW.checked_trip_id := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.upsert_recent(
  p_group_id uuid, p_item_id uuid, p_trip_item_id uuid, p_name text, p_qty text,
  p_checked_at timestamp with time zone, p_trip_id uuid, p_store_id uuid, p_store_name text,
  p_list_id uuid, p_by text
) RETURNS void
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_store_name text := nullif(trim(coalesce(p_store_name, '')), '');
BEGIN
  IF v_store_name IS NULL AND p_store_id IS NOT NULL THEN
    v_store_name := list_hub.store_name_of(p_store_id);
  END IF;
  IF p_item_id IS NOT NULL THEN
    INSERT INTO list_hub.recents (
      group_id, item_id, trip_item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, created_by)
    VALUES (
      p_group_id, p_item_id, p_trip_item_id, p_name, p_qty, coalesce(p_checked_at, now()),
      p_trip_id, p_store_id, v_store_name, p_list_id, left(coalesce(p_by, ''), 80))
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
      p_trip_id, p_store_id, v_store_name, p_list_id, left(coalesce(p_by, ''), 80))
    ON CONFLICT (group_id, trip_item_id) WHERE trip_item_id IS NOT NULL AND item_id IS NULL
    DO UPDATE SET
      name = EXCLUDED.name, qty = EXCLUDED.qty, checked_at = EXCLUDED.checked_at,
      trip_id = EXCLUDED.trip_id, store_id = EXCLUDED.store_id, store_name = EXCLUDED.store_name,
      created_by = EXCLUDED.created_by;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.items_write_recent() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_by text;
  v_store_name text;
BEGIN
  SELECT l.group_id INTO v_hh FROM list_hub.lists l WHERE l.id = NEW.list_id;
  IF v_hh IS NULL THEN RETURN NEW; END IF;
  IF NEW.status IN ('checked', 'bought') AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    v_by := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email', NEW.created_by, 'member');
    v_store_name := nullif(trim(coalesce(NEW.checked_store_name, '')), '');
    IF v_store_name IS NULL AND NEW.checked_store_id IS NOT NULL THEN
      v_store_name := list_hub.store_name_of(NEW.checked_store_id);
    END IF;
    PERFORM list_hub.upsert_recent(
      v_hh, NEW.id, NULL, NEW.name, NEW.qty, coalesce(NEW.checked_at, now()),
      coalesce(NEW.checked_trip_id, NEW.trip_id), NEW.checked_store_id, v_store_name,
      NEW.list_id, v_by);
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'needed' AND OLD.status IN ('checked', 'have') THEN
    DELETE FROM list_hub.recents
     WHERE item_id = NEW.id AND checked_at > now() - interval '24 hours';
  END IF;
  RETURN NEW;
END
$$;

-- Keep the trip-item name and mark it removed so a list delete does not look like a one-off.
CREATE OR REPLACE FUNCTION list_hub.items_preserve_trip_rows() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  UPDATE list_hub.trip_items
     SET item_removed = true,
         name = coalesce(nullif(trim(name), ''), OLD.name),
         qty = coalesce(qty, OLD.qty)
   WHERE item_id = OLD.id;
  RETURN OLD;
END
$$;

DROP TRIGGER IF EXISTS items_preserve_trip_rows ON list_hub.items;
CREATE TRIGGER items_preserve_trip_rows
  BEFORE DELETE ON list_hub.items
  FOR EACH ROW EXECUTE FUNCTION list_hub.items_preserve_trip_rows();

-- Backfill recents from existing checked/bought items (list check-offs, not only trips).
INSERT INTO list_hub.recents (
  group_id, item_id, name, qty, checked_at, trip_id, store_id, store_name, list_id, created_by)
SELECT l.group_id, i.id, i.name, i.qty,
       coalesce(i.checked_at, i.bought_at, i.updated_at, i.created_at, now()),
       coalesce(i.checked_trip_id, i.trip_id),
       coalesce(i.checked_store_id, i.preferred_store_id),
       coalesce(nullif(trim(i.checked_store_name), ''), s.name),
       i.list_id, left(coalesce(i.created_by, ''), 80)
  FROM list_hub.items i
  JOIN list_hub.lists l ON l.id = i.list_id
  LEFT JOIN list_hub.stores s ON s.id = coalesce(i.checked_store_id, i.preferred_store_id)
 WHERE i.status IN ('checked', 'bought', 'have')
ON CONFLICT (group_id, item_id) WHERE item_id IS NOT NULL DO NOTHING;

UPDATE list_hub.recents r
   SET store_name = s.name
  FROM list_hub.stores s
 WHERE r.store_id = s.id
   AND nullif(trim(coalesce(r.store_name, '')), '') IS NULL;

UPDATE list_hub.items i
   SET checked_store_name = s.name
  FROM list_hub.stores s
 WHERE i.checked_store_id = s.id
   AND nullif(trim(coalesce(i.checked_store_name, '')), '') IS NULL;

-- ---------------------------------------------------------------------------
-- 5. Aisle order: empty PUT must not flip manual; GET/PUT agree
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_agent_set_aisle_order(p_group_id uuid, p_store_id uuid, p_aisles jsonb, p_by text DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_store list_hub.stores;
  v_aisles jsonb;
  v_manual boolean;
  v_eff json;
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
  v_manual := jsonb_array_length(v_aisles) > 0;
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by, manual_override)
  VALUES (p_group_id, p_store_id, v_aisles, now(), left(coalesce(p_by, ''), 80), v_manual)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles,
        updated_at = now(),
        updated_by = EXCLUDED.updated_by,
        manual_override = v_manual;
  v_eff := list_hub.effective_aisle_order(p_group_id, p_store_id);
  RETURN json_build_object(
    'ok', true, 'store_id', p_store_id, 'store', v_store.name,
    'aisles', coalesce(v_eff -> 'aisles', '[]'::json),
    'source', v_eff ->> 'source',
    'learned', coalesce(v_eff -> 'learned', '[]'::json),
    'manual', coalesce((v_eff ->> 'manual')::boolean, false),
    'updated_by', nullif(p_by, ''));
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
  v_manual boolean;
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
  v_aisles := list_hub.normalize_aisles(p_aisles);
  v_manual := jsonb_typeof(v_aisles) = 'array' AND jsonb_array_length(v_aisles) > 0;
  INSERT INTO list_hub.store_aisle_orders (group_id, store_id, aisles, updated_at, updated_by, manual_override)
  VALUES (v_member.group_id, v_store.id, v_aisles, now(), v_member.display_name, v_manual)
  ON CONFLICT (group_id, store_id) DO UPDATE
    SET aisles = EXCLUDED.aisles, updated_at = now(), updated_by = EXCLUDED.updated_by, manual_override = v_manual;
  v_eff := list_hub.effective_aisle_order(v_member.group_id, v_store.id);
  RETURN json_build_object('ok', true, 'store_id', v_store.id, 'store', v_store.name,
                           'aisles', coalesce(v_eff -> 'aisles', '[]'::json),
                           'source', v_eff ->> 'source',
                           'manual', coalesce((v_eff ->> 'manual')::boolean, false));
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_reset_aisle_order(p_group_id uuid, p_store_id uuid, p_by text DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_store list_hub.stores;
  v_row list_hub.store_aisle_orders;
  v_eff json;
BEGIN
  SELECT * INTO v_store FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_store.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO v_row FROM list_hub.store_aisle_orders WHERE group_id = p_group_id AND store_id = p_store_id;
  IF v_row.store_id IS NOT NULL THEN
    UPDATE list_hub.store_aisle_orders
       SET manual_override = false,
           aisles = coalesce(learned_aisles, '[]'::jsonb),
           updated_at = now(),
           updated_by = left(coalesce(p_by, ''), 80)
     WHERE group_id = p_group_id AND store_id = p_store_id;
  END IF;
  v_eff := list_hub.effective_aisle_order(p_group_id, p_store_id);
  RETURN json_build_object(
    'ok', true, 'store_id', v_store.id, 'store', v_store.name,
    'aisles', coalesce(v_eff -> 'aisles', '[]'::json),
    'source', v_eff ->> 'source',
    'learned', coalesce(v_eff -> 'learned', '[]'::json),
    'manual', false,
    'reset', true);
END
$$;

-- ---------------------------------------------------------------------------
-- 6. Stores: refuse duplicate names (case-insensitive), rename, delete
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lh_agent_create_store(p_group_id uuid, p_name text, p_kind text DEFAULT 'other', p_by text DEFAULT NULL) RETURNS json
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
  SELECT s.* INTO v_row
    FROM list_hub.stores s
   WHERE s.group_id = p_group_id AND lower(trim(s.name)) = lower(v_name)
   ORDER BY s.active DESC, s.sort_order ASC, s.id ASC
   LIMIT 1;
  IF v_row.id IS NOT NULL THEN
    RETURN json_build_object(
      'ok', true, 'existing', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
      'kind', v_row.kind, 'created_by', nullif(p_by, ''));
  END IF;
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
    'ok', true, 'existing', false, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug,
    'kind', v_row.kind, 'created_by', nullif(p_by, ''));
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_rename_store(p_group_id uuid, p_store_id uuid, p_name text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_name text := left(trim(coalesce(p_name, '')), 80);
  v_row list_hub.stores;
  v_other list_hub.stores;
  v_slug text;
BEGIN
  SELECT * INTO v_row FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'store name is required' USING ERRCODE = '22023'; END IF;
  SELECT s.* INTO v_other
    FROM list_hub.stores s
   WHERE s.group_id = p_group_id AND s.id <> p_store_id AND lower(trim(s.name)) = lower(v_name)
   LIMIT 1;
  IF v_other.id IS NOT NULL THEN
    RAISE EXCEPTION 'A store named that already exists' USING ERRCODE = '23505';
  END IF;
  v_slug := list_hub.slugify(v_name);
  IF v_slug = '' THEN v_slug := v_row.slug; END IF;
  IF EXISTS (SELECT 1 FROM list_hub.stores s WHERE s.group_id = p_group_id AND s.slug = v_slug AND s.id <> p_store_id) THEN
    v_slug := v_row.slug;
  END IF;
  UPDATE list_hub.stores SET name = v_name, slug = v_slug WHERE id = v_row.id RETURNING * INTO v_row;
  UPDATE list_hub.trips SET store_name = v_name WHERE store_id = v_row.id AND group_id = p_group_id;
  UPDATE list_hub.purchases SET store_name = v_name WHERE store_id = v_row.id AND group_id = p_group_id;
  UPDATE list_hub.recents SET store_name = v_name WHERE store_id = v_row.id AND group_id = p_group_id;
  UPDATE list_hub.items SET checked_store_name = v_name
   WHERE checked_store_id = v_row.id
     AND list_id IN (SELECT id FROM list_hub.lists WHERE group_id = p_group_id);
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'slug', v_row.slug, 'kind', v_row.kind);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_delete_store(p_group_id uuid, p_store_id uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.stores;
BEGIN
  SELECT * INTO v_row FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  DELETE FROM list_hub.stores WHERE id = v_row.id;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'name', v_row.name, 'deleted', true);
END
$$;

-- ---------------------------------------------------------------------------
-- 7. Trips: created_by_token_id, delete
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.lh_agent_create_trip(uuid, uuid, text, text, text);
CREATE OR REPLACE FUNCTION public.lh_agent_create_trip(
  p_group_id uuid, p_store_id uuid, p_store_name text, p_by text DEFAULT NULL,
  p_notes text DEFAULT NULL, p_token_id uuid DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_store list_hub.stores;
  v_row list_hub.trips;
BEGIN
  SELECT * INTO v_store FROM list_hub.stores WHERE id = p_store_id AND group_id = p_group_id;
  IF v_store.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO list_hub.trips (group_id, store_id, store_name, status, created_by, notes, created_by_token_id)
  VALUES (
    p_group_id, v_store.id, coalesce(nullif(trim(p_store_name), ''), v_store.name), 'active',
    left(coalesce(p_by, ''), 80),
    nullif(left(trim(coalesce(p_notes, '')), 240), ''),
    p_token_id)
  RETURNING * INTO v_row;
  RETURN json_build_object(
    'id', v_row.id, 'store_id', v_row.store_id, 'store_name', v_row.store_name, 'status', v_row.status,
    'created_by', v_row.created_by, 'created_at', v_row.created_at, 'notes', v_row.notes,
    'created_by_token_id', v_row.created_by_token_id);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_delete_trip(p_group_id uuid, p_trip_id uuid) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row list_hub.trips;
BEGIN
  SELECT * INTO v_row FROM list_hub.trips WHERE id = p_trip_id AND group_id = p_group_id;
  IF v_row.id IS NULL THEN RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002'; END IF;
  DELETE FROM list_hub.trips WHERE id = v_row.id;
  RETURN json_build_object('ok', true, 'id', v_row.id, 'deleted', true);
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
            FROM list_hub.trip_items WHERE trip_id = v_trip.id
        ) ti
    ), '[]'::json)
  );
END
$$;

-- ---------------------------------------------------------------------------
-- ---------------------------------------------------------------------------
-- 8. Backdated purchase import (does not check off the current list)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.parse_qty(p text, OUT qty_num numeric, OUT qty_unit text)
LANGUAGE plpgsql IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  v text := trim(coalesce(p, ''));
  m text[];
BEGIN
  qty_num := NULL;
  qty_unit := NULL;
  IF v = '' THEN RETURN; END IF;
  m := regexp_match(v, '^([0-9]+([.][0-9]+)?)\s*([A-Za-z%/#.]+([.\s]+[A-Za-z%/#.]+)?)?$');
  IF m IS NULL THEN RETURN; END IF;
  BEGIN
    qty_num := m[1]::numeric;
  EXCEPTION WHEN others THEN
    qty_num := NULL;
    RETURN;
  END;
  qty_unit := nullif(left(trim(regexp_replace(coalesce(m[3], ''), '\s+', ' ', 'g')), 24), '');
END
$$;

CREATE OR REPLACE FUNCTION list_hub.receipt_match_key(p text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT trim(both ' ' FROM regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          list_hub.purchase_name_key(p),
          '^(publix|wmt|walmart|amazon|amzn|sams club|sams|sam''s|gv|great value|members? marks?|eqw|marketside|freshness guaranteed|best yet|kroger|store brand)\s+',
          '',
          'g'
        ),
        '\m(shrd|shred)\M',
        'shredded',
        'g'
      ),
      '\s+[0-9]+([.][0-9]+)?\s*(oz|ounce|ounces|lb|lbs|pound|pounds|ct|count|pk|pack|gal|gallon|l|ml|g|kg|#)\s*$',
      '',
      'g'
    ),
    '\s+',
    ' ',
    'g'
  ));
$$;

CREATE OR REPLACE FUNCTION list_hub.canonical_name_key(p_group_id uuid, p_key text)
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path TO ''
AS $$
DECLARE
  k text := list_hub.purchase_name_key(p_key);
  nxt text;
  seen text[] := ARRAY[k];
  i int;
BEGIN
  IF k = '' OR p_group_id IS NULL THEN RETURN k; END IF;
  FOR i IN 1..8 LOOP
    SELECT a.to_key INTO nxt
      FROM list_hub.item_aliases a
     WHERE a.group_id = p_group_id AND a.from_key = k
     LIMIT 1;
    IF nxt IS NULL OR nxt = '' OR nxt = k THEN RETURN k; END IF;
    IF nxt = ANY (seen) THEN RETURN k; END IF;
    seen := seen || nxt;
    k := nxt;
  END LOOP;
  RETURN k;
END
$$;

CREATE OR REPLACE FUNCTION list_hub.match_receipt_item(
  p_group_id uuid,
  p_name text,
  p_item_id uuid DEFAULT NULL,
  p_list_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO ''
AS $$
DECLARE
  v_key text := list_hub.purchase_name_key(p_name);
  v_match text := list_hub.receipt_match_key(p_name);
  v_canon text := list_hub.canonical_name_key(p_group_id, v_key);
  v_found list_hub.items;
  v_cands jsonb := '[]'::jsonb;
  v_sugg jsonb := '[]'::jsonb;
  v_n int := 0;
  v_alias boolean := false;
  v_toks text[] := list_hub.repurchase_tokens(p_name);
  r record;
BEGIN
  IF p_item_id IS NOT NULL THEN
    SELECT i.* INTO v_found
      FROM list_hub.items i
      JOIN list_hub.lists l ON l.id = i.list_id
     WHERE i.id = p_item_id
       AND l.group_id = p_group_id
       AND (p_list_id IS NULL OR i.list_id = p_list_id);
    IF v_found.id IS NULL THEN
      RETURN jsonb_build_object('kind', 'unknown_item', 'item_id', p_item_id, 'candidates', '[]'::jsonb, 'suggestions', '[]'::jsonb);
    END IF;
    RETURN jsonb_build_object(
      'kind', 'override',
      'item_id', v_found.id,
      'name', v_found.name,
      'name_key', list_hub.purchase_name_key(v_found.name),
      'candidates', jsonb_build_array(jsonb_build_object('id', v_found.id, 'name', v_found.name)),
      'suggestions', '[]'::jsonb);
  END IF;

  FOR r IN
    SELECT i.id, i.name,
           list_hub.purchase_name_key(i.name) AS ikey,
           list_hub.receipt_match_key(i.name) AS imatch,
           list_hub.canonical_name_key(p_group_id, list_hub.purchase_name_key(i.name)) AS icamon
      FROM list_hub.items i
      JOIN list_hub.lists l ON l.id = i.list_id
     WHERE l.group_id = p_group_id
       AND (p_list_id IS NULL OR i.list_id = p_list_id)
       AND (
         (v_key <> '' AND list_hub.purchase_name_key(i.name) = v_key)
         OR (v_match <> '' AND list_hub.receipt_match_key(i.name) = v_match)
         OR (v_canon <> '' AND list_hub.canonical_name_key(p_group_id, list_hub.purchase_name_key(i.name)) = v_canon)
       )
  LOOP
    IF v_n = 0 THEN
      v_cands := jsonb_build_array(jsonb_build_object('id', r.id, 'name', r.name));
      v_n := 1;
      SELECT * INTO v_found FROM list_hub.items WHERE id = r.id;
      v_alias := NOT (r.ikey = v_key OR r.imatch = v_match);
    ELSIF NOT (v_cands @> jsonb_build_array(jsonb_build_object('id', r.id, 'name', r.name))) THEN
      v_cands := v_cands || jsonb_build_array(jsonb_build_object('id', r.id, 'name', r.name));
      v_n := v_n + 1;
    END IF;
  END LOOP;

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) ORDER BY s.name), '[]'::jsonb)
    INTO v_sugg
    FROM (
      SELECT i.id, i.name
        FROM list_hub.items i
        JOIN list_hub.lists l ON l.id = i.list_id
       WHERE l.group_id = p_group_id
         AND (p_list_id IS NULL OR i.list_id = p_list_id)
         AND (v_n = 0 OR i.id <> v_found.id)
         AND v_toks <> '{}'::text[]
         AND list_hub.repurchase_tokens(i.name) && v_toks
       ORDER BY i.name
       LIMIT 5
    ) s;

  IF v_n = 0 THEN
    RETURN jsonb_build_object('kind', 'unmatched', 'item_id', NULL, 'name', NULL, 'name_key', v_key, 'candidates', '[]'::jsonb, 'suggestions', v_sugg);
  END IF;
  IF v_n = 1 THEN
    RETURN jsonb_build_object(
      'kind', CASE WHEN v_alias THEN 'alias' ELSE 'exact' END,
      'item_id', v_found.id,
      'name', v_found.name,
      'name_key', list_hub.purchase_name_key(v_found.name),
      'candidates', v_cands,
      'suggestions', v_sugg);
  END IF;
  RETURN jsonb_build_object(
    'kind', 'ambiguous',
    'item_id', NULL,
    'name', NULL,
    'name_key', v_key,
    'candidates', v_cands,
    'suggestions', v_sugg);
END
$$;

CREATE OR REPLACE FUNCTION list_hub.import_collapse_rows(p_rows jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT coalesce(jsonb_agg(merged ORDER BY idx), '[]'::jsonb)
  FROM (
    SELECT min(e.ord) AS idx,
           jsonb_strip_nulls(jsonb_build_object(
             'item', (array_agg(coalesce(e.value ->> 'item', e.value ->> 'name') ORDER BY e.ord))[1],
             'store', (array_agg(e.value ->> 'store' ORDER BY e.ord) FILTER (WHERE nullif(trim(coalesce(e.value ->> 'store', '')), '') IS NOT NULL))[1],
             'purchased_at', (array_agg(e.value ->> 'purchased_at' ORDER BY e.ord))[1],
             'qty', CASE
               WHEN count(*) FILTER (WHERE nullif(trim(coalesce(e.value ->> 'qty', e.value ->> 'quantity', '')), '') IS NOT NULL) = 0 THEN NULL
               WHEN count(*) = 1 THEN (array_agg(coalesce(e.value ->> 'qty', e.value ->> 'quantity') ORDER BY e.ord))[1]
               WHEN sum(q.qty_num) IS NULL THEN (array_agg(coalesce(e.value ->> 'qty', e.value ->> 'quantity') ORDER BY e.ord))[1]
               ELSE trim(to_char(sum(q.qty_num), 'FM999999990.099999')
                 || coalesce(' ' || (array_agg(q.qty_unit ORDER BY e.ord) FILTER (WHERE q.qty_unit IS NOT NULL))[1], ''))
             END,
             'price', CASE
               WHEN count(*) FILTER (WHERE e.value ? 'price' AND nullif(trim(coalesce(e.value ->> 'price', '')), '') IS NOT NULL) = 0 THEN NULL
               ELSE round(sum(CASE WHEN e.value ? 'price' AND nullif(trim(coalesce(e.value ->> 'price', '')), '') IS NOT NULL THEN (e.value ->> 'price')::numeric ELSE 0 END), 2)
             END,
             'order_ref', nullif(trim(coalesce((array_agg(e.value ->> 'order_ref' ORDER BY e.ord))[1], '')), ''),
             'item_id', (array_agg(e.value ->> 'item_id' ORDER BY e.ord) FILTER (WHERE nullif(trim(coalesce(e.value ->> 'item_id', '')), '') IS NOT NULL))[1]
           )) AS merged
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(value, ord)
      CROSS JOIN LATERAL list_hub.parse_qty(coalesce(e.value ->> 'qty', e.value ->> 'quantity')) AS q
     GROUP BY CASE
       WHEN nullif(trim(coalesce(e.value ->> 'order_ref', '')), '') IS NULL THEN 'i:' || e.ord::text
       ELSE 'r:' || trim(e.value ->> 'order_ref') || ':' || list_hub.purchase_name_key(coalesce(e.value ->> 'item', e.value ->> 'name', ''))
     END
  ) s;
$$;

DROP FUNCTION IF EXISTS public.lh_agent_import_purchases(uuid, jsonb, text, uuid);
CREATE OR REPLACE FUNCTION public.lh_agent_import_purchases(
  p_group_id uuid,
  p_rows jsonb,
  p_by text DEFAULT NULL,
  p_list_id uuid DEFAULT NULL,
  p_dry_run boolean DEFAULT false,
  p_skip jsonb DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row jsonb;
  v_i int := 0;
  v_imported int := 0;
  v_skipped int := 0;
  v_rejected jsonb := '[]'::jsonb;
  v_out jsonb := '[]'::jsonb;
  v_matched jsonb := '[]'::jsonb;
  v_unmatched jsonb := '[]'::jsonb;
  v_ambiguous jsonb := '[]'::jsonb;
  v_skipped_rows jsonb := '[]'::jsonb;
  v_name text;
  v_key text;
  v_receipt_key text;
  v_qty text;
  v_qty_num numeric;
  v_qty_unit text;
  v_ref text;
  v_price numeric;
  v_at timestamptz;
  v_store list_hub.stores;
  v_item_id uuid;
  v_id uuid;
  v_ext text;
  v_src text := 'import';
  v_match jsonb;
  v_kind text;
  v_store_name text;
  v_skip text;
  v_hit boolean;
  v_parsed record;
  v_stats_name text;
  v_stats_key text;
  v_raw_at text;
  v_tz text := 'America/Chicago';
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'rows must be an array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) < 1 THEN
    RAISE EXCEPTION 'rows must be a non-empty array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) > 200 THEN
    RAISE EXCEPTION 'too_many_rows: import is limited to 200 rows' USING ERRCODE = '54000';
  END IF;
  p_rows := list_hub.import_collapse_rows(p_rows);
  IF p_skip IS NOT NULL AND jsonb_typeof(p_skip) = 'array' AND jsonb_array_length(p_skip) > 50 THEN
    SELECT jsonb_agg(value ORDER BY ord) INTO p_skip
      FROM jsonb_array_elements(p_skip) WITH ORDINALITY AS t(value, ord)
     WHERE ord <= 50;
  END IF;

  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows)
  LOOP
    v_i := v_i + 1;
    v_name := left(trim(coalesce(v_row ->> 'item', v_row ->> 'name', '')), 200);
    v_qty := nullif(left(trim(coalesce(v_row ->> 'qty', v_row ->> 'quantity', '')), 60), '');
    v_ref := nullif(left(trim(coalesce(v_row ->> 'order_ref', '')), 200), '');
    v_store := NULL;
    v_item_id := NULL;
    v_id := NULL;
    v_price := NULL;
    v_at := NULL;
    v_qty_num := NULL;
    v_qty_unit := NULL;

    IF v_name = '' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_name', 'message', 'item is required.'));
      CONTINUE;
    END IF;

    v_hit := false;
    IF p_skip IS NOT NULL AND jsonb_typeof(p_skip) = 'array' THEN
      FOR v_skip IN SELECT trim(value) FROM jsonb_array_elements_text(p_skip)
      LOOP
        IF v_skip = '' THEN CONTINUE; END IF;
        IF list_hub.purchase_name_key(v_name) = list_hub.purchase_name_key(v_skip)
           OR (length(list_hub.purchase_name_key(v_skip)) >= 3
               AND list_hub.purchase_name_key(v_name) LIKE '%' || list_hub.purchase_name_key(v_skip) || '%')
           OR (length(list_hub.receipt_match_key(v_skip)) >= 3
               AND list_hub.receipt_match_key(v_name) LIKE '%' || list_hub.receipt_match_key(v_skip) || '%') THEN
          v_hit := true;
          EXIT;
        END IF;
      END LOOP;
    END IF;
    IF v_hit THEN
      v_skipped := v_skipped + 1;
      v_skipped_rows := v_skipped_rows || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'reason', 'skip_list'));
      CONTINUE;
    END IF;

    v_raw_at := trim(coalesce(v_row ->> 'purchased_at', ''));
    BEGIN
      IF v_raw_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        v_at := (v_raw_at || ' 12:00:00')::timestamp AT TIME ZONE v_tz;
      ELSE
        v_at := v_raw_at::timestamptz;
      END IF;
    EXCEPTION WHEN others THEN
      v_at := NULL;
    END;
    IF v_at IS NULL THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_date', 'message', 'purchased_at must be an ISO date.'));
      CONTINUE;
    END IF;
    IF v_raw_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      IF v_raw_at > to_char((now() AT TIME ZONE v_tz), 'YYYY-MM-DD') THEN
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'future_date', 'message', 'purchased_at cannot be in the future.'));
        CONTINUE;
      END IF;
    ELSIF v_at > now() + interval '2 minutes' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'future_date', 'message', 'purchased_at cannot be in the future.'));
      CONTINUE;
    END IF;
    IF coalesce(v_row ->> 'store', '') = '' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_store', 'message', 'store is required.'));
      CONTINUE;
    END IF;
    SELECT s.* INTO v_store
      FROM list_hub.stores s
     WHERE s.group_id = p_group_id
       AND (s.id::text = trim(v_row ->> 'store')
            OR lower(s.name) = lower(trim(v_row ->> 'store'))
            OR s.slug = lower(trim(v_row ->> 'store')))
     LIMIT 1;
    IF v_store.id IS NULL THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'unknown_store', 'message', 'No store named "' || trim(v_row ->> 'store') || '".'));
      CONTINUE;
    END IF;
    v_store_name := v_store.name;
    IF v_row ? 'price' AND nullif(trim(coalesce(v_row ->> 'price', '')), '') IS NOT NULL THEN
      BEGIN
        v_price := (v_row ->> 'price')::numeric;
      EXCEPTION WHEN others THEN
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_price', 'message', 'price must be a number from 0 to 1000000.'));
        CONTINUE;
      END;
      IF v_price < 0 OR v_price > 1000000 THEN
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_price', 'message', 'price must be a number from 0 to 1000000.'));
        CONTINUE;
      END IF;
      v_price := round(v_price, 2);
    END IF;

    SELECT * INTO v_parsed FROM list_hub.parse_qty(v_qty);
    v_qty_num := v_parsed.qty_num;
    v_qty_unit := v_parsed.qty_unit;

    v_receipt_key := list_hub.purchase_name_key(v_name);
    v_item_id := NULL;
    BEGIN
      IF nullif(trim(coalesce(v_row ->> 'item_id', '')), '') IS NOT NULL THEN
        v_item_id := (v_row ->> 'item_id')::uuid;
      END IF;
    EXCEPTION WHEN others THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_item_id', 'message', 'item_id must be a uuid.'));
      CONTINUE;
    END;

    v_match := list_hub.match_receipt_item(p_group_id, v_name, v_item_id, p_list_id);
    v_kind := v_match ->> 'kind';
    IF v_kind = 'unknown_item' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'unknown_item', 'message', 'item_id is not an item in this group.'));
      CONTINUE;
    END IF;

    IF v_kind IN ('override', 'exact', 'alias') THEN
      v_item_id := (v_match ->> 'item_id')::uuid;
      v_stats_name := v_match ->> 'name';
      v_stats_key := v_match ->> 'name_key';
      v_matched := v_matched || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'matched_item', v_stats_name,
        'item_id', v_item_id, 'name_key', v_stats_key, 'match', v_kind));
    ELSIF v_kind = 'ambiguous' THEN
      v_item_id := NULL;
      v_stats_name := v_name;
      v_stats_key := v_receipt_key;
      v_ambiguous := v_ambiguous || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'name_key', v_receipt_key,
        'candidates', v_match -> 'candidates', 'suggestions', v_match -> 'suggestions'));
    ELSE
      v_item_id := NULL;
      v_stats_name := v_name;
      v_stats_key := v_receipt_key;
      v_unmatched := v_unmatched || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'name_key', v_receipt_key,
        'suggestions', coalesce(v_match -> 'suggestions', '[]'::jsonb)));
    END IF;

    v_stats_key := list_hub.canonical_name_key(p_group_id, v_stats_key);
    v_key := v_stats_key;
    v_ext := CASE WHEN v_ref IS NOT NULL THEN v_ref || ':' || v_receipt_key ELSE NULL END;

    IF v_ref IS NOT NULL AND EXISTS (
      SELECT 1 FROM list_hub.purchases p
       WHERE p.group_id = p_group_id AND p.order_ref = v_ref AND p.receipt_key = v_receipt_key
    ) THEN
      v_skipped := v_skipped + 1;
      v_skipped_rows := v_skipped_rows || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'reason', 'duplicate'));
      CONTINUE;
    END IF;

    IF p_dry_run THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'item', v_name, 'matched_item', CASE WHEN v_kind IN ('override','exact','alias') THEN v_stats_name ELSE NULL END,
        'item_id', v_item_id, 'store', v_store_name, 'purchased_at', v_at,
        'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
        'price', v_price, 'order_ref', v_ref, 'match', v_kind, 'would_import', true,
        'suggestions', coalesce(v_match -> 'suggestions', '[]'::jsonb)));
      CONTINUE;
    END IF;

    INSERT INTO list_hub.purchases (
      group_id, name, name_key, purchased_at, source, store_id, store_name,
      qty, qty_num, qty_unit, receipt_key, item_id, external_ref, created_by, created_at, price, order_ref)
    VALUES (
      p_group_id, v_stats_name, v_key, v_at, v_src, v_store.id, v_store.name,
      v_qty, v_qty_num, v_qty_unit, v_receipt_key, v_item_id, v_ext, left(coalesce(p_by, ''), 80), now(), v_price, v_ref)
    ON CONFLICT (group_id, order_ref, receipt_key) WHERE order_ref IS NOT NULL AND receipt_key IS NOT NULL DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      v_skipped := v_skipped + 1;
      v_skipped_rows := v_skipped_rows || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'reason', 'duplicate'));
      CONTINUE;
    END IF;

    IF v_kind IN ('override', 'exact', 'alias') AND v_item_id IS NOT NULL THEN
      INSERT INTO list_hub.item_prefs (group_id, name_key, preferred_store_id, use_count, last_used_at)
      VALUES (p_group_id, v_key, v_store.id, 1, v_at)
      ON CONFLICT (group_id, name_key) DO UPDATE
        SET use_count = list_hub.item_prefs.use_count + 1,
            last_used_at = GREATEST(list_hub.item_prefs.last_used_at, EXCLUDED.last_used_at);
    END IF;

    v_imported := v_imported + 1;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'id', v_id, 'item', v_stats_name, 'receipt_item', v_name, 'item_id', v_item_id,
      'store', v_store.name, 'purchased_at', v_at,
      'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
      'price', v_price, 'order_ref', v_ref, 'match', v_kind, 'skipped', false));
  END LOOP;

  RETURN json_build_object(
    'ok', true,
    'dry_run', coalesce(p_dry_run, false),
    'imported', v_imported,
    'skipped', v_skipped,
    'matched', v_matched,
    'unmatched', v_unmatched,
    'ambiguous', v_ambiguous,
    'skipped_rows', v_skipped_rows,
    'rejected', v_rejected,
    'purchases', v_out,
    'by', nullif(p_by, ''));
END
$$;

-- ---------------------------------------------------------------------------
-- 8b. Repurchase nudge dismiss (snooze / never ask)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.repurchase_tokens(p text) RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT coalesce(array_agg(DISTINCT w), '{}'::text[])
  FROM unnest(regexp_split_to_array(list_hub.purchase_name_key(p), '\s+')) AS w
  WHERE length(w) >= 4
    AND w NOT IN ('with','from','fresh','organic','shredded','chopped','diced','sliced','baby','leaf','leaves');
$$;

CREATE OR REPLACE FUNCTION list_hub.repurchase_similar(a text, b text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM unnest(list_hub.repurchase_tokens(a)) t
      JOIN unnest(list_hub.repurchase_tokens(b)) u ON u = t
  );
$$;

DROP FUNCTION IF EXISTS public.lh_agent_repurchase(uuid, uuid);
DROP FUNCTION IF EXISTS public.lh_agent_repurchase(uuid);
DROP FUNCTION IF EXISTS public.lh_repurchase();
DROP FUNCTION IF EXISTS list_hub.repurchase_stats(uuid);
CREATE FUNCTION list_hub.repurchase_stats(p_household uuid) RETURNS TABLE(
  name_key text, name text, purchase_count integer, last_purchased_at timestamp with time zone,
  last_store text, last_source text, median_gap_days numeric, default_days integer, default_basis text,
  factor numeric, interval_days numeric, confident boolean, probably_have boolean, days_since numeric,
  never_ask boolean, snooze_until timestamp with time zone, stale boolean,
  aliases text[], possible_duplicates text[]
)
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  WITH alias_hop AS (
    SELECT a.from_key, list_hub.canonical_name_key(p_household, a.from_key) AS to_key
      FROM list_hub.item_aliases a
     WHERE a.group_id = p_household
  ), keyed AS (
    SELECT pu.*, coalesce(h.to_key, pu.name_key) AS canon_key
      FROM list_hub.purchases pu
      LEFT JOIN alias_hop h ON h.from_key = pu.name_key
     WHERE pu.group_id = p_household
  ), p AS (
    SELECT k.*, lag(k.purchased_at) OVER (PARTITION BY k.canon_key ORDER BY k.purchased_at) AS prev_at
    FROM keyed k
  ), agg AS (
    SELECT p.canon_key AS name_key,
           (array_agg(p.name ORDER BY p.purchased_at DESC))[1] AS name,
           count(*)::int AS n,
           max(p.purchased_at) AS last_at,
           (array_agg(p.store_name ORDER BY p.purchased_at DESC))[1] AS last_store,
           (array_agg(p.source ORDER BY p.purchased_at DESC))[1] AS last_source,
           (array_agg(p.subsection ORDER BY p.purchased_at DESC) FILTER (WHERE p.subsection IS NOT NULL AND p.subsection <> ''))[1] AS sub,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (p.purchased_at - p.prev_at)) / 86400.0)
             FILTER (WHERE p.prev_at IS NOT NULL AND p.purchased_at - p.prev_at > interval '12 hours') AS med,
           array_remove(array_agg(DISTINCT p.name) FILTER (
             WHERE list_hub.purchase_name_key(p.name) <> p.canon_key
                OR EXISTS (
                  SELECT 1 FROM list_hub.item_aliases al
                   WHERE al.group_id = p_household AND al.from_key = list_hub.purchase_name_key(p.name)
                )
           ), NULL) AS alias_names
    FROM p GROUP BY p.canon_key
  ), s AS (
    SELECT a.*, coalesce(a.sub, cc.subsection) AS sub2, coalesce(o.factor, 1) AS f,
           coalesce(o.never_ask, false) AS never_ask,
           o.snooze_until
    FROM agg a
    LEFT JOIN list_hub.category_cache cc ON cc.group_id = p_household AND cc.name_key = a.name_key
    LEFT JOIN list_hub.repurchase_overrides o ON o.group_id = p_household AND o.name_key = a.name_key
  ), base AS (
    SELECT s.name_key, s.name, s.n, s.last_at, s.last_store, s.last_source,
           round(s.med::numeric, 1) AS median_gap_days, d.days AS default_days, d.basis AS default_basis, s.f AS factor,
           round((CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f, 1) AS interval_days,
           (s.n >= 3 AND (s.med IS NOT NULL OR d.days >= 90)) AS confident,
           (s.n >= 3 AND (s.med IS NOT NULL OR d.days >= 90)
             AND (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f >= 1
             AND now() - s.last_at < make_interval(secs => 0.7 * (CASE WHEN s.med IS NOT NULL THEN s.med::numeric ELSE d.days END) * s.f * 86400)) AS probably_have,
           round((extract(epoch FROM (now() - s.last_at)) / 86400.0)::numeric, 1) AS days_since,
           s.never_ask,
           s.snooze_until,
           coalesce(s.alias_names, '{}'::text[]) AS aliases
    FROM s CROSS JOIN LATERAL list_hub.repurchase_default_days(s.name_key, s.sub2) d
  ), toks AS (
    SELECT b.name_key, b.name, tok.tok
      FROM base b
      CROSS JOIN LATERAL unnest(list_hub.repurchase_tokens(b.name)) AS tok(tok)
  ), tok_n AS (
    SELECT tok, count(DISTINCT name_key) AS n FROM toks GROUP BY tok
  ), rare AS (
    SELECT t.name_key, t.name, t.tok
      FROM toks t
      JOIN tok_n c ON c.tok = t.tok
     WHERE c.n BETWEEN 2 AND 40
  ), dups AS (
    SELECT t.name_key,
           (array_agg(DISTINCT o.name ORDER BY o.name))[1:8] AS possible_duplicates
      FROM rare t
      JOIN rare o ON o.tok = t.tok AND o.name_key <> t.name_key
     GROUP BY t.name_key
  )
  SELECT b.name_key, b.name, b.n, b.last_at, b.last_store, b.last_source,
         b.median_gap_days, b.default_days, b.default_basis, b.factor, b.interval_days,
         b.confident, b.probably_have, b.days_since, b.never_ask, b.snooze_until,
         (b.interval_days >= 1 AND b.days_since > GREATEST(3 * b.interval_days, 45)) AS stale,
         b.aliases,
         coalesce(d.possible_duplicates, '{}'::text[]) AS possible_duplicates
  FROM base b
  LEFT JOIN dups d ON d.name_key = b.name_key;
$$;

CREATE OR REPLACE FUNCTION list_hub.repurchase_nudge_apply(p_group_id uuid, p_name text, p_action text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  k text := list_hub.canonical_name_key(p_group_id, p_name);
  act text := lower(trim(coalesce(p_action, '')));
  v_days numeric;
  v_until timestamptz;
  v_disp text;
  r list_hub.repurchase_overrides;
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RETURN json_build_object('ok', false, 'error', 'bad_name'); END IF;
  IF act NOT IN ('snooze', 'never', 'unsnooze', 'resume') THEN
    RAISE EXCEPTION 'bad_action' USING ERRCODE = '22023';
  END IF;
  SELECT s.interval_days, s.name INTO v_days, v_disp
    FROM list_hub.repurchase_stats(p_group_id) s
   WHERE s.name_key = k
   LIMIT 1;
  v_disp := left(coalesce(nullif(trim(p_name), ''), v_disp, k), 200);

  IF act = 'snooze' THEN
    v_until := now() + make_interval(days => GREATEST(7, ceil(greatest(coalesce(v_days, 0), 0))::int));
    INSERT INTO list_hub.repurchase_overrides AS o
      (group_id, name_key, factor, signals, last_signal, updated_at, snooze_until, never_ask, display_name)
    VALUES (p_group_id, k, 1, 0, 'snooze', now(), v_until, false, v_disp)
    ON CONFLICT (group_id, name_key) DO UPDATE
      SET snooze_until = excluded.snooze_until,
          never_ask = false,
          last_signal = 'snooze',
          updated_at = now(),
          display_name = coalesce(nullif(o.display_name, ''), excluded.display_name)
    RETURNING * INTO r;
    RETURN json_build_object('ok', true, 'action', 'snooze', 'name_key', r.name_key, 'name', coalesce(r.display_name, v_disp),
      'snooze_until', r.snooze_until, 'never_ask', false, 'days', GREATEST(7, ceil(greatest(coalesce(v_days, 0), 0))::int));
  ELSIF act = 'never' THEN
    INSERT INTO list_hub.repurchase_overrides AS o
      (group_id, name_key, factor, signals, last_signal, updated_at, snooze_until, never_ask, display_name)
    VALUES (p_group_id, k, 1, 0, 'never', now(), NULL, true, v_disp)
    ON CONFLICT (group_id, name_key) DO UPDATE
      SET never_ask = true,
          snooze_until = NULL,
          last_signal = 'never',
          updated_at = now(),
          display_name = coalesce(nullif(o.display_name, ''), excluded.display_name)
    RETURNING * INTO r;
    RETURN json_build_object('ok', true, 'action', 'never', 'name_key', r.name_key, 'name', coalesce(r.display_name, v_disp),
      'snooze_until', NULL, 'never_ask', true);
  ELSIF act = 'unsnooze' THEN
    UPDATE list_hub.repurchase_overrides
       SET snooze_until = NULL, last_signal = 'unsnooze', updated_at = now()
     WHERE group_id = p_group_id AND name_key = k
    RETURNING * INTO r;
    RETURN json_build_object('ok', true, 'action', 'unsnooze', 'name_key', k,
      'name', coalesce(r.display_name, v_disp), 'snooze_until', NULL, 'never_ask', coalesce(r.never_ask, false));
  ELSE
    UPDATE list_hub.repurchase_overrides
       SET never_ask = false, snooze_until = NULL, last_signal = 'resume', updated_at = now()
     WHERE group_id = p_group_id AND name_key = k
    RETURNING * INTO r;
    RETURN json_build_object('ok', true, 'action', 'resume', 'name_key', k,
      'name', coalesce(r.display_name, v_disp), 'snooze_until', NULL, 'never_ask', false);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.lh_repurchase_nudge(p_name text, p_action text)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  RETURN list_hub.repurchase_nudge_apply(hh, p_name, p_action);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_repurchase_muted()
RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((
    SELECT json_agg(json_build_object(
      'name', coalesce(nullif(o.display_name, ''), o.name_key),
      'name_key', o.name_key,
      'updated_at', o.updated_at
    ) ORDER BY coalesce(nullif(o.display_name, ''), o.name_key))
    FROM list_hub.repurchase_overrides o
    WHERE o.group_id = hh AND o.never_ask
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_repurchase_nudge(p_group_id uuid, p_name text, p_action text)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN list_hub.repurchase_nudge_apply(p_group_id, p_name, p_action);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_repurchase() RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((SELECT json_agg(r) FROM list_hub.repurchase_stats(hh) r), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_repurchase(p_group_id uuid, p_list_id uuid DEFAULT NULL) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  RETURN coalesce((
    SELECT json_agg(row_to_json(x))
      FROM (
        SELECT r.*,
               (r.confident AND r.interval_days >= 1 AND r.days_since >= r.interval_days
                AND NOT coalesce(r.stale, false)
                AND NOT coalesce(r.never_ask, false)
                AND (r.snooze_until IS NULL OR r.snooze_until <= now())) AS due,
               EXISTS (
                 SELECT 1
                   FROM list_hub.items it
                   JOIN list_hub.lists l ON l.id = it.list_id
                  WHERE l.group_id = p_group_id
                    AND it.status = 'needed'
                    AND list_hub.canonical_name_key(p_group_id, it.name) = r.name_key
                    AND (p_list_id IS NULL OR it.list_id = p_list_id)
               ) AS on_list
          FROM list_hub.repurchase_stats(p_group_id) r
         WHERE p_list_id IS NULL OR EXISTS (
           SELECT 1 FROM list_hub.items it
            WHERE it.list_id = p_list_id
              AND list_hub.canonical_name_key(p_group_id, it.name) = r.name_key
         )
      ) x
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION list_hub.item_alias_set(p_group_id uuid, p_from text, p_to text, p_by text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_from_name text := left(trim(coalesce(p_from, '')), 200);
  v_to_name text := left(trim(coalesce(p_to, '')), 200);
  v_from text := list_hub.purchase_name_key(v_from_name);
  v_to text := list_hub.canonical_name_key(p_group_id, v_to_name);
  v_to_disp text;
  r list_hub.item_aliases;
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF v_from = '' OR v_to = '' THEN
    RETURN json_build_object('ok', false, 'error', 'bad_name');
  END IF;
  IF v_from = v_to THEN
    RETURN json_build_object('ok', false, 'error', 'same_name', 'message', 'Those names already match.');
  END IF;
  IF list_hub.canonical_name_key(p_group_id, v_to) = v_from THEN
    RETURN json_build_object('ok', false, 'error', 'alias_cycle', 'message', 'That would loop. Pick a different name.');
  END IF;
  SELECT s.name INTO v_to_disp FROM list_hub.repurchase_stats(p_group_id) s WHERE s.name_key = v_to LIMIT 1;
  v_to_disp := left(coalesce(v_to_disp, nullif(trim(p_to), ''), v_to), 200);
  INSERT INTO list_hub.item_aliases AS a
    (group_id, from_key, to_key, from_name, to_name, created_at, created_by)
  VALUES (p_group_id, v_from, v_to, v_from_name, v_to_disp, now(), left(coalesce(p_by, ''), 80))
  ON CONFLICT (group_id, from_key) DO UPDATE
    SET to_key = excluded.to_key, from_name = excluded.from_name, to_name = excluded.to_name,
        created_at = now(), created_by = coalesce(nullif(excluded.created_by, ''), a.created_by)
  RETURNING * INTO r;
  RETURN json_build_object(
    'ok', true, 'from', r.from_name, 'from_key', r.from_key,
    'to', r.to_name, 'to_key', r.to_key);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_item_aliases() RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((
    SELECT json_agg(json_build_object(
      'from', coalesce(nullif(a.from_name, ''), a.from_key),
      'from_key', a.from_key,
      'to', coalesce(nullif(a.to_name, ''), a.to_key),
      'to_key', a.to_key,
      'created_at', a.created_at
    ) ORDER BY coalesce(nullif(a.from_name, ''), a.from_key))
    FROM list_hub.item_aliases a WHERE a.group_id = hh
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_set_item_alias(p_from text, p_to text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  RETURN list_hub.item_alias_set(hh, p_from, p_to, NULL);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_delete_item_alias(p_from text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE hh uuid; k text := list_hub.purchase_name_key(p_from); n int;
BEGIN
  SELECT m.group_id INTO hh FROM list_hub.members m
   WHERE m.user_id = auth.uid() OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')) LIMIT 1;
  IF hh IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RETURN json_build_object('ok', false, 'error', 'bad_name'); END IF;
  DELETE FROM list_hub.item_aliases WHERE group_id = hh AND from_key = k;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN json_build_object('ok', true, 'deleted', n > 0, 'from_key', k);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_item_aliases(p_group_id uuid) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN coalesce((
    SELECT json_agg(json_build_object(
      'from', coalesce(nullif(a.from_name, ''), a.from_key),
      'from_key', a.from_key,
      'to', coalesce(nullif(a.to_name, ''), a.to_key),
      'to_key', a.to_key,
      'created_at', a.created_at
    ) ORDER BY coalesce(nullif(a.from_name, ''), a.from_key))
    FROM list_hub.item_aliases a WHERE a.group_id = p_group_id
  ), '[]'::json);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_set_item_alias(p_group_id uuid, p_from text, p_to text, p_by text DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN list_hub.item_alias_set(p_group_id, p_from, p_to, p_by);
END
$$;

CREATE OR REPLACE FUNCTION public.lh_agent_delete_item_alias(p_group_id uuid, p_from text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE k text := list_hub.purchase_name_key(p_from); n int;
BEGIN
  IF p_group_id IS NULL OR NOT EXISTS (SELECT 1 FROM list_hub.groups g WHERE g.id = p_group_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF k = '' THEN RETURN json_build_object('ok', false, 'error', 'bad_name'); END IF;
  DELETE FROM list_hub.item_aliases WHERE group_id = p_group_id AND from_key = k;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN json_build_object('ok', true, 'deleted', n > 0, 'from_key', k);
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
               list_hub.purchase_name_key(rec.name) AS name_key,
               list_hub.canonical_name_key(rec.group_id, rec.name) AS canonical_name_key,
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

GRANT ALL ON FUNCTION list_hub.parse_qty(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.receipt_match_key(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.canonical_name_key(uuid, text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.match_receipt_item(uuid, text, uuid, uuid) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.import_collapse_rows(jsonb) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.repurchase_tokens(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.repurchase_similar(text, text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.repurchase_stats(uuid) TO authenticated, service_role;
-- SECURITY DEFINER helpers that take a caller-supplied group id are
-- service_role only. Public wrappers (lh_set_item_alias, lh_repurchase_nudge)
-- pick the member's group and cover app access.
REVOKE ALL ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) FROM anon;
REVOKE ALL ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) FROM anon;
REVOKE ALL ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) TO service_role;

-- 9. Member + agent grants / lockdown
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lh_set_store_aisle_order(uuid,jsonb)',
    'public.lh_trip_detail(uuid)',
    'public.lh_repurchase()',
    'public.lh_repurchase_nudge(text,text)',
    'public.lh_repurchase_muted()',
    'public.lh_item_aliases()',
    'public.lh_set_item_alias(text,text)',
    'public.lh_delete_item_alias(text)'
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

GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_purchases TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_purchases TO service_role;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_trips TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_trips TO service_role;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_trip_items TO authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.lh_trip_items TO service_role;

-- This migration's list_hub SECURITY DEFINER helpers that take a caller-
-- supplied group id: item_alias_set, repurchase_nudge_apply. Other list_hub
-- SECURITY DEFINER functions (is_member, etc.) keep member execute.
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'list_hub.item_alias_set(uuid, text, text, text)',
    'list_hub.repurchase_nudge_apply(uuid, text, text)'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO postgres', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END
$$;

NOTIFY pgrst, 'reload schema';
