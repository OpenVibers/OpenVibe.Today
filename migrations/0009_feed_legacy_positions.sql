-- phase: expand
-- Cards OpenVibe.Network's older Today reader made before publication receipts existed carry no proof in
-- today_feed_publications, so a later hide, cancellation or erasure could never be confirmed to Network. Record,
-- once at upgrade, the position such a card has (the event's created_at, which the old reader used as the card's
-- time) for every event with evidence that it was public and not cancelled at some point: public now, imported
-- from a public calendar (always public), or an outbox announcement saying so. An event that was never public gets
-- no position. The position is not proof by itself: Today's service-only status read confirms an ID only when
-- Network presents the same position, and then promotes it to proof (publicly_served).
ALTER TABLE today_feed_publications ADD COLUMN IF NOT EXISTS legacy_at timestamptz;
INSERT INTO today_feed_publications (source_id, legacy_at)
SELECT e.id, e.created_at
FROM today_events e
WHERE e.created_at IS NOT NULL
  AND ((e.visibility = 'public' AND e.status <> 'cancelled')
    OR (e.visibility = 'public' AND e.source IS NOT NULL)
    OR e.id IN (SELECT o.payload->>'event_id' FROM today_outbox o
                WHERE o.payload->>'visibility' = 'public'
                  AND COALESCE(o.payload->>'status', '') <> 'cancelled'))
ON CONFLICT (source_id) DO UPDATE SET legacy_at = EXCLUDED.legacy_at;
