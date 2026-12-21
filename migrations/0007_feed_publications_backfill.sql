-- phase: expand
-- Seed the publication ledger with events that already existed before the feed upgrade: the older Network reader
-- served them through GET /api/v1/events before receipts existed. Runtime feed reads also backfill existing rows.
-- Only event ids are stored; withdrawn stays false until the feed's withdrawal pass evaluates state and window.
INSERT INTO today_feed_publications (source_id)
SELECT id FROM today_events
ON CONFLICT (source_id) DO NOTHING;
