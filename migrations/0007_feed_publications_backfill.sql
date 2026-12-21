-- phase: expand
-- Seed the publication ledger with events that already existed before the feed upgrade and were provably public in
-- the legacy upcoming window (public, non-cancelled, starting in the next 60 days). Followers-only, cancelled,
-- past-start and beyond-window rows have no proof of prior public service, so they get no receipt and can never be
-- disclosed through anonymous withdrawals. Only event ids are stored; withdrawn stays false until the feed's
-- withdrawal pass evaluates state and window.
INSERT INTO today_feed_publications (source_id)
SELECT id FROM today_events
WHERE visibility = 'public' AND status <> 'cancelled'
  AND starts_at > now()
  AND starts_at <= now() + interval '60 days'
ON CONFLICT (source_id) DO NOTHING;
