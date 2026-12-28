-- phase: expand
-- A reminder notice Today already sent for an event that is then cancelled (or whose owner erased their account) is
-- withdrawn at Network. Cancelling writes one row here per sent reminder in the same transaction as the cancellation,
-- and the reminder job resolves the keyed notice and deletes the row, so a restart or a failed call only retries.
-- noticed_at is when the reminder was claimed: the job waits a minute past it so a send still in flight lands first.
-- Reminders sent before this migration were plain pushes Network cannot withdraw; no row is made for them.
CREATE TABLE IF NOT EXISTS today_reminder_retractions (
    subject    text COLLATE "C" NOT NULL,      -- usr_… the person who was reminded
    event_id   text COLLATE "C" NOT NULL,      -- tev_… the cancelled event
    noticed_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, event_id)
);
CREATE INDEX IF NOT EXISTS today_reminder_retractions_due ON today_reminder_retractions (noticed_at);
