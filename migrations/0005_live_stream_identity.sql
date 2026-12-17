-- phase: expand
-- The signed Live lifecycle is authoritative for the owner of a stream.
-- revision 0 = public-list placeholder, 1 = started, 2 = terminal.
-- Serialize the bus and the importer on source_id, never a channel label.
CREATE TABLE today_live_streams (
    source_id text COLLATE "C" PRIMARY KEY,
    owner_subject text COLLATE "C",
    revision smallint NOT NULL DEFAULT 0 CHECK (revision IN (0, 1, 2)),
    scheduled_id text COLLATE "C" REFERENCES today_events(id) ON DELETE SET NULL,
    CHECK ((owner_subject IS NULL AND revision = 0)
        OR (owner_subject IS NOT NULL AND revision > 0))
);
CREATE INDEX today_live_streams_by_owner ON today_live_streams (owner_subject) WHERE owner_subject IS NOT NULL;
CREATE UNIQUE INDEX today_live_once ON today_live_streams (scheduled_id) WHERE scheduled_id IS NOT NULL;

-- N-1 inferred public import owners by mutable channel name. Keep the old
-- association privately for review/rollback, never as a new permission.
-- No person-created schedule, reminder, UID, or description is rewritten.
CREATE TABLE today_live_owner_review (
    event_id text COLLATE "C" PRIMARY KEY REFERENCES today_events(id) ON DELETE CASCADE,
    legacy_subject text COLLATE "C" NOT NULL
);
CREATE INDEX today_live_review_by_subject ON today_live_owner_review (legacy_subject);
INSERT INTO today_live_owner_review (event_id, legacy_subject)
    SELECT id, owner_subject FROM today_events
    WHERE source = 'live' AND owner_subject <> 'sys:live';
UPDATE today_events SET owner_subject = 'sys:live', seq = seq + 1, updated_at = now()
    WHERE source = 'live' AND owner_subject <> 'sys:live';
