-- phase: expand
-- Internal receipt of Today events that were actually served in GET /api/v1/feed/public, so when a previously
-- public event is made followers-only, cancelled or deleted the feed can send an explicit withdrawal to
-- OpenVibe.Network. Only the event id and an internal withdrawn flag are stored (never title/text/owner data).
CREATE TABLE IF NOT EXISTS today_feed_publications (
    source_id text COLLATE "C" PRIMARY KEY,
    withdrawn boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
