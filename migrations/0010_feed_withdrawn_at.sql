-- phase: expand
-- When the current withdrawal of a served event began, so GET /api/v1/feed/public names a withdrawal for a fixed
-- period (30 days) instead of in every response forever. Rows from before this column have NULL: they stay listed
-- and get their time on the next body that names them. Serving the event publicly again clears it.
ALTER TABLE today_feed_publications ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;
