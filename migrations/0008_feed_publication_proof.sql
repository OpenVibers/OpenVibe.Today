-- phase: expand
-- 0007 may already have run; its backfilled rows are not evidence of publication.
-- Only a card actually selected for a public response can promote a receipt.
ALTER TABLE today_feed_publications ADD COLUMN publicly_served boolean NOT NULL DEFAULT false;
