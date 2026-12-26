-- Reviewed backfill: copy list_hub.items.preferred_store_id onto purchases
-- that have no store. Does NOT run automatically. Owner decides.
--
-- What it does:
--   For checkoff (and other) purchase rows with store_id IS NULL and a live
--   item_id whose item has preferred_store_id, set store_id / store_name from
--   that preferred store. Does not invent a store when the item has none.
--   Does not change purchases that already have a store. Does not delete rows.
--
-- Preview counts first. Run the UPDATE only after you like the sample.

-- Preview: how many rows would change, by source.
SELECT p.source, count(*) AS rows_to_fill
  FROM list_hub.purchases p
  JOIN list_hub.items i ON i.id = p.item_id
 WHERE p.store_id IS NULL
   AND i.preferred_store_id IS NOT NULL
 GROUP BY p.source
 ORDER BY p.source;

-- Sample of rows that would be filled.
SELECT p.id, p.name, p.source, p.purchased_at, i.preferred_store_id, s.name AS preferred_store
  FROM list_hub.purchases p
  JOIN list_hub.items i ON i.id = p.item_id
  JOIN list_hub.stores s ON s.id = i.preferred_store_id
 WHERE p.store_id IS NULL
 ORDER BY p.purchased_at DESC
 LIMIT 50;

-- Apply (uncomment after review):
-- UPDATE list_hub.purchases p
--    SET store_id = i.preferred_store_id,
--        store_name = coalesce(nullif(trim(p.store_name), ''), s.name)
--   FROM list_hub.items i
--   JOIN list_hub.stores s ON s.id = i.preferred_store_id
--  WHERE p.item_id = i.id
--    AND p.store_id IS NULL
--    AND i.preferred_store_id IS NOT NULL;
