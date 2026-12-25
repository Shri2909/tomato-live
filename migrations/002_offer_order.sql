-- Making an offer, as one statement: each separate round trip waits for CPU time on a small server.
-- The steps and locks are those of offers.ts before it, in the same order (order, rider, offer).
-- VOLATILE (the default): every statement inside sees what was committed before it, lock waits included.
-- Returns the rider offered, or NULL if the order no longer waits, is locked, or none of them may take it.
CREATE FUNCTION offer_order(p_order uuid, p_riders uuid[], p_offer_seconds int, p_cooldown_seconds int)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  waiting   record;
  candidate uuid;
  offer     uuid;
BEGIN
  -- The same lock as status changes and accept. An order someone else holds is skipped, not waited for.
  SELECT status, rider_id INTO waiting FROM orders WHERE id = p_order FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND OR waiting.status <> 'READY' OR waiting.rider_id IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM offers WHERE order_id = p_order AND status = 'PENDING') THEN
    RETURN NULL;
  END IF;

  -- Never-offered riders first, nearest first. Then those offered longest ago, once rested.
  FOR candidate IN
    SELECT given.id
    FROM unnest(p_riders) WITH ORDINALITY AS given(id, nearest)
    LEFT JOIN (SELECT rider_id, max(expires_at) AS last FROM offers WHERE order_id = p_order GROUP BY rider_id) past
      ON past.rider_id = given.id
    WHERE past.rider_id IS NULL OR past.last <= clock_timestamp() - p_cooldown_seconds * interval '1 second'
    ORDER BY past.last NULLS FIRST, given.nearest
  LOOP
    -- The check and the increment are one statement. A full rider, or one with no row, is passed over.
    UPDATE riders SET load = load + 1 WHERE id = candidate AND load < capacity;
    CONTINUE WHEN NOT FOUND;
    INSERT INTO offers (order_id, rider_id, expires_at)
      VALUES (p_order, candidate, clock_timestamp() + p_offer_seconds * interval '1 second')
      RETURNING id INTO offer;
    INSERT INTO order_events (order_id, type, meta)
      VALUES (p_order, 'offer_created', jsonb_build_object('offer_id', offer, 'rider_id', candidate));
    RETURN candidate;
  END LOOP;
  RETURN NULL;
END $$;
