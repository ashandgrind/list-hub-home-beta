-- Agent API safety round 2 (still OpenAPI 1.9.0). Additive overlay on
-- 20261210150000. Do not deploy until the owner says yes. Do not apply to a
-- live project from this PR.
--
-- 1. repurchase_stats: tokenize once per name, invert on non-generic tokens,
--    apply the strict duplicate test on precomputed sets (no per-pair
--    trigram generate_series).
-- 2. Receipt suggestions use a separate looser scorer; possible_duplicates
--    between item names stay strict.
-- 3. Import dry-run simulates folds; units must match to sum; no prefs writes;
--    warn when order_ref is missing.
-- 4. lh_repurchase_signal uses current_member_row().
-- 5. Uncheck deletes only this item's checkoff purchase (item_id = NEW.id).

-- ---------------------------------------------------------------------------
-- Token / trigram helpers (computed once per name, not per pair)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.item_trigrams(p text) RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT coalesce(array_agg(DISTINCT substring(('  ' || coalesce(p, '') || ' ') from i for 3)), '{}'::text[])
    FROM generate_series(1, greatest(length(coalesce(p, '')) + 1, 1)) AS i;
$$;

CREATE OR REPLACE FUNCTION list_hub.trigram_dice_arr(a text[], b text[]) RETURNS numeric
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN coalesce(cardinality(a), 0) + coalesce(cardinality(b), 0) = 0 THEN 0
    ELSE round(
      (2.0 * (SELECT count(*) FROM unnest(a) AS x(g) WHERE g = ANY (b)))
      / (coalesce(cardinality(a), 0) + coalesce(cardinality(b), 0)), 4)
  END;
$$;

CREATE OR REPLACE FUNCTION list_hub.possible_duplicate_pre(
  a_nrm text, a_c text[], a_g text[],
  b_nrm text, b_c text[], b_g text[]
) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN coalesce(a_nrm, '') = '' OR coalesce(b_nrm, '') = '' THEN false
    WHEN a_nrm = b_nrm THEN true
    WHEN coalesce(a_c, '{}'::text[]) = '{}'::text[] OR coalesce(b_c, '{}'::text[]) = '{}'::text[] THEN false
    WHEN a_c <@ b_c AND b_c <@ a_c THEN true
    WHEN (a_c <@ b_c OR b_c <@ a_c) AND a_c IS DISTINCT FROM b_c THEN false
    ELSE list_hub.trigram_dice_arr(a_g, b_g) >= 0.78
  END;
$$;

CREATE OR REPLACE FUNCTION list_hub.possible_duplicate_pair(a text, b text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT list_hub.possible_duplicate_pre(
    list_hub.norm_item_name(a), list_hub.item_content_tokens(a),
    list_hub.item_trigrams(list_hub.norm_item_name(a)),
    list_hub.norm_item_name(b), list_hub.item_content_tokens(b),
    list_hub.item_trigrams(list_hub.norm_item_name(b)));
$$;

CREATE OR REPLACE FUNCTION list_hub.canon_token(w text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT v FROM (
    SELECT *
      FROM (
        VALUES
          (CASE WHEN length(w) > 5 AND w LIKE '%ches' THEN left(w, length(w) - 2) END),
          (CASE WHEN length(w) > 5 AND w LIKE '%shes' THEN left(w, length(w) - 2) END),
          (CASE WHEN length(w) > 4 AND w LIKE '%ies' THEN left(w, length(w) - 3) || 'y' END),
          (CASE WHEN length(w) > 3 AND w LIKE '%s' AND w NOT LIKE '%ss' THEN left(w, length(w) - 1) END),
          (w)
      ) AS s(v)
     WHERE v IS NOT NULL AND length(v) >= 3
     ORDER BY length(v), v
     LIMIT 1
  ) q;
$$;

CREATE OR REPLACE FUNCTION list_hub.token_forms(p text) RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT coalesce(array_agg(DISTINCT list_hub.canon_token(w)), '{}'::text[])
    FROM unnest(regexp_split_to_array(list_hub.norm_item_name(p), '\s+')) AS w
   WHERE length(w) >= 3;
$$;

CREATE OR REPLACE FUNCTION list_hub.receipt_content_tokens(p text) RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $$
  SELECT coalesce(array_agg(DISTINCT t), '{}'::text[])
    FROM unnest(list_hub.token_forms(p)) AS t
   WHERE NOT (t = ANY (list_hub.repurchase_generic_tokens()));
$$;

-- Looser receipt -> item suggestion. Never used to auto-match.
-- Generic-only item names (chicken, milk, butter) are not suggested from a
-- longer receipt. Rank callers by score desc.
CREATE OR REPLACE FUNCTION list_hub.receipt_suggest(p_receipt text, p_item text)
RETURNS TABLE(score numeric, reason text)
LANGUAGE plpgsql IMMUTABLE
SET search_path TO ''
AS $$
DECLARE
  rn text := list_hub.norm_item_name(p_receipt);
  inn text := list_hub.norm_item_name(p_item);
  rt text[] := list_hub.token_forms(p_receipt);
  it text[] := list_hub.token_forms(p_item);
  it_ng text[] := list_hub.receipt_content_tokens(p_item);
  rt_ng text[] := list_hub.receipt_content_tokens(p_receipt);
  shared int := 0;
BEGIN
  IF rn = '' OR inn = '' THEN RETURN; END IF;
  IF rn = inn THEN
    score := 1; reason := 'exact'; RETURN NEXT; RETURN;
  END IF;
  IF it_ng = '{}'::text[] THEN RETURN; END IF;
  IF it <> '{}'::text[] AND it <@ rt THEN
    score := 0.9; reason := 'item_tokens_in_receipt'; RETURN NEXT; RETURN;
  END IF;
  IF it_ng <@ rt THEN
    score := 0.82; reason := 'content_in_receipt'; RETURN NEXT; RETURN;
  END IF;
  SELECT count(*) INTO shared FROM unnest(it_ng) AS x(tok) WHERE tok = ANY (rt_ng);
  IF shared < 1 THEN RETURN; END IF;
  score := round((shared::numeric / cardinality(it_ng)), 4);
  IF score < 0.5 THEN RETURN; END IF;
  reason := 'shared_tokens';
  RETURN NEXT;
END
$$;

-- ---------------------------------------------------------------------------
-- repurchase_stats: inverted index + precomputed pair test
-- ---------------------------------------------------------------------------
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
  ), named AS (
    SELECT b.*,
           list_hub.norm_item_name(b.name) AS nrm,
           list_hub.item_content_tokens(b.name) AS content,
           list_hub.repurchase_tokens(b.name) AS rare
      FROM base b
  ), toks AS (
    SELECT n.name_key, n.name, n.nrm, n.content, t.tok
      FROM named n
      CROSS JOIN LATERAL unnest(n.rare) AS t(tok)
  ), tok_n AS (
    SELECT tok, count(DISTINCT name_key) AS n FROM toks GROUP BY tok
  ), rare_toks AS (
    SELECT t.*
      FROM toks t
      JOIN tok_n c ON c.tok = t.tok
     WHERE c.n BETWEEN 2 AND 40
  ), pair AS (
    SELECT a.name_key AS a_key, a.name AS a_name, a.nrm AS a_nrm, a.content AS a_c,
           b.name_key AS b_key, b.name AS b_name, b.nrm AS b_nrm, b.content AS b_c
      FROM rare_toks a
      JOIN rare_toks b ON a.tok = b.tok AND a.name_key < b.name_key
    GROUP BY a.name_key, a.name, a.nrm, a.content,
             b.name_key, b.name, b.nrm, b.content
  ), kept AS (
    SELECT a_key, a_name, b_key, b_name
      FROM pair
     WHERE list_hub.possible_duplicate_pre(
       a_nrm, a_c, list_hub.item_trigrams(a_nrm),
       b_nrm, b_c, list_hub.item_trigrams(b_nrm))
  ), dups AS (
    SELECT name_key, (array_agg(other ORDER BY other))[1:8] AS possible_duplicates
      FROM (
        SELECT a_key AS name_key, b_name AS other FROM kept
        UNION ALL
        SELECT b_key, a_name FROM kept
      ) u
     GROUP BY name_key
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

CREATE OR REPLACE FUNCTION public.lh_repurchase() RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE m list_hub.members;
BEGIN
  SELECT * INTO m FROM list_hub.current_member_row();
  IF m.group_id IS NULL THEN RETURN '[]'::json; END IF;
  RETURN coalesce((SELECT json_agg(r) FROM list_hub.repurchase_stats(m.group_id) r), '[]'::json);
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

CREATE OR REPLACE FUNCTION public.lh_repurchase_signal(p_name text, p_kind text DEFAULT 'add'::text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  m list_hub.members;
  k text := list_hub.purchase_name_key(p_name);
  r list_hub.repurchase_overrides;
BEGIN
  SELECT * INTO m FROM list_hub.current_member_row();
  IF m.group_id IS NULL THEN RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501'; END IF;
  IF k = '' THEN RETURN json_build_object('ok', false); END IF;
  INSERT INTO list_hub.repurchase_overrides AS o (group_id, name_key, factor, signals, last_signal, updated_at)
  VALUES (m.group_id, k, 0.7, 1, left(coalesce(p_kind, 'add'), 32), now())
  ON CONFLICT (group_id, name_key) DO UPDATE
    SET factor = greatest(0.1, round(o.factor * 0.7, 3)), signals = o.signals + 1, last_signal = excluded.last_signal, updated_at = now()
  RETURNING * INTO r;
  RETURN json_build_object('ok', true, 'name_key', r.name_key, 'factor', r.factor, 'signals', r.signals);
END
$$;

-- ---------------------------------------------------------------------------
-- Receipt match: looser suggestions, never auto-match
-- ---------------------------------------------------------------------------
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
  v_need text[] := list_hub.receipt_content_tokens(p_name);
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
      'category', v_found.category,
      'subsection', v_found.subsection,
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

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id, 'name', s.name, 'score', s.score, 'reason', s.reason
         ) ORDER BY s.score DESC, s.name), '[]'::jsonb)
    INTO v_sugg
    FROM (
      SELECT i.id, i.name, sug.score, sug.reason
        FROM list_hub.items i
        JOIN list_hub.lists l ON l.id = i.list_id
        JOIN LATERAL list_hub.receipt_suggest(p_name, i.name) AS sug ON true
       WHERE l.group_id = p_group_id
         AND (p_list_id IS NULL OR i.list_id = p_list_id)
         AND (v_n = 0 OR i.id <> v_found.id)
         AND v_need <> '{}'::text[]
         AND list_hub.receipt_content_tokens(i.name) && v_need
         AND sug.score >= 0.5
       ORDER BY sug.score DESC, i.name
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
      'category', v_found.category,
      'subsection', v_found.subsection,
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

-- ---------------------------------------------------------------------------
-- Check-off: keep 2-minute attach; uncheck only this item's row
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_hub.items_record_purchase() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_hh uuid;
  v_kind text;
  v_store uuid;
  v_store_name text;
  v_key text;
  v_exist uuid;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  SELECT l.group_id, l.kind INTO v_hh, v_kind FROM list_hub.lists l WHERE l.id = NEW.list_id;
  IF v_hh IS NULL OR v_kind = 'wish' THEN RETURN NEW; END IF;
  v_key := list_hub.purchase_name_key(NEW.name);

  IF OLD.status = 'checked' AND NEW.status = 'needed' THEN
    DELETE FROM list_hub.purchases
     WHERE source = 'checkoff'
       AND item_id = NEW.id
       AND purchased_at > now() - interval '24 hours';
    RETURN NEW;
  END IF;

  IF NEW.status IN ('checked', 'bought') AND OLD.status NOT IN ('checked', 'bought') THEN
    IF EXISTS (
      SELECT 1 FROM list_hub.purchases p
       WHERE p.item_id = NEW.id AND p.source = 'checkoff' AND p.purchased_at > now() - interval '24 hours'
    ) THEN
      RETURN NEW;
    END IF;

    v_store := NEW.checked_store_id;
    v_store_name := nullif(trim(coalesce(NEW.checked_store_name, '')), '');
    IF v_store IS NULL AND NEW.checked_trip_id IS NOT NULL THEN
      SELECT t.store_id, t.store_name INTO v_store, v_store_name FROM list_hub.trips t WHERE t.id = NEW.checked_trip_id;
    END IF;
    IF v_store IS NULL AND NEW.trip_id IS NOT NULL THEN
      SELECT t.store_id, t.store_name INTO v_store, v_store_name FROM list_hub.trips t WHERE t.id = NEW.trip_id;
    END IF;
    IF v_store IS NULL AND NEW.preferred_store_id IS NOT NULL THEN
      SELECT s.id, s.name INTO v_store, v_store_name FROM list_hub.stores s WHERE s.id = NEW.preferred_store_id;
    END IF;
    IF v_store IS NOT NULL AND v_store_name IS NULL THEN
      SELECT s.name INTO v_store_name FROM list_hub.stores s WHERE s.id = v_store;
    END IF;

    -- Same-name checkoff with null item_id in the last 2 minutes (deleted item
    -- or a double event) is the same purchase: attach, do not insert.
    SELECT p.id INTO v_exist
      FROM list_hub.purchases p
     WHERE p.group_id = v_hh
       AND p.source = 'checkoff'
       AND p.name_key = v_key
       AND p.purchased_at > now() - interval '2 minutes'
       AND (p.item_id IS NULL OR p.item_id = NEW.id)
     ORDER BY p.purchased_at DESC
     LIMIT 1;
    IF v_exist IS NOT NULL THEN
      UPDATE list_hub.purchases SET
        item_id = NEW.id,
        trip_id = coalesce(NEW.checked_trip_id, NEW.trip_id, trip_id),
        store_id = coalesce(v_store, store_id),
        store_name = coalesce(v_store_name, store_name),
        qty = coalesce(NEW.qty, qty),
        category = coalesce(NEW.category, category),
        subsection = coalesce(NEW.subsection, subsection)
       WHERE id = v_exist;
      RETURN NEW;
    END IF;

    INSERT INTO list_hub.purchases (
      group_id, name, purchased_at, source, store_id, store_name,
      qty, category, subsection, item_id, trip_id, created_by)
    VALUES (
      v_hh, NEW.name, coalesce(NEW.bought_at, NEW.checked_at, now()), 'checkoff',
      v_store, v_store_name, NEW.qty, NEW.category, NEW.subsection, NEW.id,
      coalesce(NEW.checked_trip_id, NEW.trip_id),
      coalesce(auth.jwt() ->> 'email', 'system'));
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Import: dry-run fold, unit-safe sum, no prefs, order_ref warning
-- ---------------------------------------------------------------------------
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
  v_merged int := 0;
  v_rejected jsonb := '[]'::jsonb;
  v_out jsonb := '[]'::jsonb;
  v_matched jsonb := '[]'::jsonb;
  v_unmatched jsonb := '[]'::jsonb;
  v_ambiguous jsonb := '[]'::jsonb;
  v_skipped_rows jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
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
  v_cat text;
  v_sub text;
  v_exist list_hub.purchases;
  v_can_fold boolean;
  v_batch_keys jsonb := '{}'::jsonb;
  v_batch_fold jsonb := '{}'::jsonb;
  v_dup_key text;
  v_fold_key text;
  v_fold jsonb;
  v_missing_ref boolean := false;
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
    v_cat := NULL;
    v_sub := NULL;
    v_exist := NULL;
    v_can_fold := false;
    v_fold := NULL;

    IF v_name = '' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('index', v_i - 1, 'error', 'bad_name', 'message', 'item is required.'));
      CONTINUE;
    END IF;
    IF v_ref IS NULL THEN v_missing_ref := true; END IF;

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
      v_cat := nullif(v_match ->> 'category', '');
      v_sub := nullif(v_match ->> 'subsection', '');
      IF v_item_id IS NOT NULL AND v_cat IS NULL AND v_sub IS NULL THEN
        SELECT i.category, i.subsection INTO v_cat, v_sub FROM list_hub.items i WHERE i.id = v_item_id;
      END IF;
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
    v_dup_key := CASE WHEN v_ref IS NOT NULL THEN v_ref || chr(31) || v_receipt_key ELSE NULL END;
    v_fold_key := CASE WHEN v_ref IS NOT NULL AND v_item_id IS NOT NULL THEN v_ref || chr(31) || v_item_id::text ELSE NULL END;

    -- Idempotency only when order_ref is present: (group, order_ref, receipt_key).
    IF v_dup_key IS NOT NULL AND (
      (v_batch_keys ? v_dup_key)
      OR EXISTS (
        SELECT 1 FROM list_hub.purchases p
         WHERE p.group_id = p_group_id AND p.order_ref = v_ref AND p.receipt_key = v_receipt_key)
      OR EXISTS (
        SELECT 1 FROM list_hub.purchase_import_keys k
         WHERE k.group_id = p_group_id AND k.order_ref = v_ref AND k.receipt_key = v_receipt_key)
    ) THEN
      v_skipped := v_skipped + 1;
      v_skipped_rows := v_skipped_rows || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'reason', 'duplicate'));
      CONTINUE;
    END IF;

    IF v_item_id IS NOT NULL AND v_ref IS NOT NULL THEN
      SELECT * INTO v_exist FROM list_hub.purchases p
       WHERE p.group_id = p_group_id AND p.order_ref = v_ref AND p.item_id = v_item_id
       ORDER BY p.purchased_at
       LIMIT 1;
      IF v_exist.id IS NULL AND v_fold_key IS NOT NULL AND (v_batch_fold ? v_fold_key) THEN
        v_fold := v_batch_fold -> v_fold_key;
      ELSIF v_exist.id IS NOT NULL THEN
        v_fold := jsonb_build_object(
          'unit', coalesce(v_exist.qty_unit, ''),
          'num', v_exist.qty_num,
          'price', v_exist.price,
          'id', v_exist.id);
      END IF;
    END IF;

    v_can_fold := v_fold IS NOT NULL
      AND lower(coalesce(v_fold ->> 'unit', '')) = lower(coalesce(v_qty_unit, ''));

    IF v_dup_key IS NOT NULL THEN
      v_batch_keys := v_batch_keys || jsonb_build_object(v_dup_key, true);
    END IF;

    IF v_can_fold AND (p_dry_run OR v_exist.id IS NOT NULL) THEN
      v_merged := v_merged + 1;
      IF v_fold_key IS NOT NULL THEN
        v_batch_fold := v_batch_fold || jsonb_build_object(v_fold_key, jsonb_build_object(
          'unit', v_fold ->> 'unit',
          'num', CASE WHEN (v_fold ->> 'num') IS NOT NULL AND v_qty_num IS NOT NULL
            THEN (v_fold ->> 'num')::numeric + v_qty_num ELSE coalesce((v_fold ->> 'num')::numeric, v_qty_num) END,
          'price', CASE WHEN (v_fold ? 'price' AND v_fold ->> 'price' IS NOT NULL) OR v_price IS NOT NULL
            THEN coalesce((v_fold ->> 'price')::numeric, 0) + coalesce(v_price, 0) ELSE NULL END,
          'id', v_fold ->> 'id'));
      END IF;
      IF p_dry_run THEN
        v_out := v_out || jsonb_build_array(jsonb_build_object(
          'item', v_name, 'matched_item', CASE WHEN v_kind IN ('override','exact','alias') THEN v_stats_name ELSE NULL END,
          'item_id', v_item_id, 'store', v_store_name, 'purchased_at', v_at,
          'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
          'price', v_price, 'order_ref', v_ref, 'match', v_kind,
          'category', v_cat, 'subsection', v_sub,
          'would_import', false, 'would_merge', true,
          'suggestions', coalesce(v_match -> 'suggestions', '[]'::jsonb)));
        CONTINUE;
      END IF;
      UPDATE list_hub.purchases SET
        qty_num = CASE
          WHEN qty_num IS NOT NULL AND v_qty_num IS NOT NULL
          THEN qty_num + v_qty_num ELSE coalesce(qty_num, v_qty_num) END,
        qty_unit = coalesce(qty_unit, v_qty_unit),
        qty = CASE
          WHEN qty_num IS NOT NULL AND v_qty_num IS NOT NULL
          THEN trim(to_char(qty_num + v_qty_num, 'FM999999990.099999')
            || coalesce(' ' || coalesce(qty_unit, v_qty_unit), ''))
          ELSE coalesce(qty, v_qty) END,
        price = CASE WHEN price IS NOT NULL OR v_price IS NOT NULL
          THEN coalesce(price, 0) + coalesce(v_price, 0) ELSE price END,
        category = coalesce(category, v_cat),
        subsection = coalesce(subsection, v_sub)
       WHERE id = v_exist.id
      RETURNING id INTO v_id;
      INSERT INTO list_hub.purchase_import_keys (group_id, order_ref, receipt_key, purchase_id)
      VALUES (p_group_id, v_ref, v_receipt_key, v_id)
      ON CONFLICT (group_id, order_ref, receipt_key) DO NOTHING;
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'id', v_id, 'item', v_stats_name, 'receipt_item', v_name, 'item_id', v_item_id,
        'store', v_store.name, 'purchased_at', v_at,
        'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
        'price', v_price, 'order_ref', v_ref, 'match', v_kind, 'merged', true,
        'category', v_cat, 'subsection', v_sub));
      CONTINUE;
    END IF;

    v_imported := v_imported + 1;
    IF v_fold_key IS NOT NULL THEN
      v_batch_fold := v_batch_fold || jsonb_build_object(v_fold_key, jsonb_build_object(
        'unit', coalesce(v_qty_unit, ''),
        'num', v_qty_num,
        'price', v_price,
        'id', NULL));
    END IF;
    IF p_dry_run THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'item', v_name, 'matched_item', CASE WHEN v_kind IN ('override','exact','alias') THEN v_stats_name ELSE NULL END,
        'item_id', v_item_id, 'store', v_store_name, 'purchased_at', v_at,
        'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
        'price', v_price, 'order_ref', v_ref, 'match', v_kind,
        'category', v_cat, 'subsection', v_sub,
        'would_import', true, 'would_merge', false,
        'suggestions', coalesce(v_match -> 'suggestions', '[]'::jsonb)));
      CONTINUE;
    END IF;

    INSERT INTO list_hub.purchases (
      group_id, name, name_key, purchased_at, source, store_id, store_name,
      qty, qty_num, qty_unit, receipt_key, category, subsection,
      item_id, external_ref, created_by, created_at, price, order_ref)
    VALUES (
      p_group_id, v_stats_name, v_key, v_at, v_src, v_store.id, v_store.name,
      v_qty, v_qty_num, v_qty_unit, v_receipt_key, v_cat, v_sub,
      v_item_id, v_ext, left(coalesce(p_by, ''), 80), now(), v_price, v_ref)
    ON CONFLICT (group_id, order_ref, receipt_key) WHERE order_ref IS NOT NULL AND receipt_key IS NOT NULL DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NOT NULL AND v_ref IS NOT NULL THEN
      INSERT INTO list_hub.purchase_import_keys (group_id, order_ref, receipt_key, purchase_id)
      VALUES (p_group_id, v_ref, v_receipt_key, v_id)
      ON CONFLICT (group_id, order_ref, receipt_key) DO NOTHING;
    END IF;
    IF v_id IS NULL THEN
      v_imported := v_imported - 1;
      v_skipped := v_skipped + 1;
      v_skipped_rows := v_skipped_rows || jsonb_build_array(jsonb_build_object(
        'index', v_i - 1, 'item', v_name, 'reason', 'duplicate'));
      CONTINUE;
    END IF;
    -- Imports do not create item_prefs or set preferred_store_id.

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'id', v_id, 'item', v_stats_name, 'receipt_item', v_name, 'item_id', v_item_id,
      'store', v_store.name, 'purchased_at', v_at,
      'qty', v_qty, 'qty_num', v_qty_num, 'qty_unit', v_qty_unit,
      'price', v_price, 'order_ref', v_ref, 'match', v_kind, 'skipped', false,
      'category', v_cat, 'subsection', v_sub, 'merged', false));
  END LOOP;

  IF v_missing_ref THEN
    v_warnings := v_warnings || jsonb_build_array(
      'Rows without order_ref are not idempotent: importing them again will insert duplicates.');
  END IF;

  RETURN json_build_object(
    'ok', true,
    'dry_run', coalesce(p_dry_run, false),
    'imported', v_imported,
    'skipped', v_skipped,
    'merged', v_merged,
    'matched', v_matched,
    'unmatched', v_unmatched,
    'ambiguous', v_ambiguous,
    'skipped_rows', v_skipped_rows,
    'rejected', v_rejected,
    'warnings', v_warnings,
    'purchases', v_out,
    'by', nullif(p_by, ''));
END
$$;

COMMENT ON FUNCTION public.lh_agent_import_purchases(uuid, jsonb, text, uuid, boolean, jsonb) IS
  'Import purchase history. Idempotent on (group, order_ref, receipt_key) only when order_ref is set; rows without order_ref warn and will duplicate on re-import. Same receipt name in one order is summed before insert. Different receipt names that map to the same item_id in one order become one purchase with summed qty/price only when qty units match; otherwise they stay separate rows. Unmatched names stay separate. Does not check items off. Does not create item_prefs or set preferred_store_id. dry_run reports the same imported/merged/skipped counts as a real run.';

-- ---------------------------------------------------------------------------
-- Grants / lockdown
-- ---------------------------------------------------------------------------
GRANT ALL ON FUNCTION list_hub.item_trigrams(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.trigram_dice_arr(text[], text[]) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.possible_duplicate_pre(text, text[], text[], text, text[], text[]) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.possible_duplicate_pair(text, text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.canon_token(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.token_forms(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.receipt_content_tokens(text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.receipt_suggest(text, text) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.repurchase_stats(uuid) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.match_receipt_item(uuid, text, uuid, uuid) TO authenticated, service_role;
GRANT ALL ON FUNCTION list_hub.items_record_purchase() TO authenticated, service_role;

DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lh_repurchase()',
    'public.lh_repurchase_nudge(text,text)',
    'public.lh_repurchase_muted()',
    'public.lh_item_aliases()',
    'public.lh_set_item_alias(text,text)',
    'public.lh_delete_item_alias(text)',
    'public.lh_repurchase_signal(text,text)'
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

REVOKE ALL ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) TO postgres, service_role;
REVOKE ALL ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
