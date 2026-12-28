-- phase: expand
-- A reminder whose send was tried may have left a keyed notice at Network even when Today never saw the answer (the
-- reply was lost, so the claim was released and sent_at went back to NULL), and a reminder set again after it was sent
-- also starts over with sent_at NULL. noticed_at keeps the last time a send was tried: a release or a new reminder time
-- leaves it, so a cancellation still withdraws that notice. Rows made before this have NULL and fall back to sent_at.
-- gen counts the times a withdrawal was asked for again while it waited (a send that landed after the cancellation):
-- the job forgets a row only when gen is still the one it read, so a later notice is never dropped unseen.
ALTER TABLE today_reminders ADD COLUMN IF NOT EXISTS noticed_at timestamptz;
ALTER TABLE today_reminder_retractions ADD COLUMN IF NOT EXISTS gen integer NOT NULL DEFAULT 0;
