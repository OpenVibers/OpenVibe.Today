'use strict';

/**
 * Network's follow events, kept for the reminder job (network.follow.created / network.follow.deleted, Contracts
 * network.follow.created@1 / .deleted@1). The job sends a person's reminders with no token of theirs, so it cannot
 * read their follows; this table is how it learns that they unfollowed a channel whose followers-only event they set
 * a reminder on. One row per (follower, owner): the highest revision wins, so a late or replayed older event changes
 * nothing. No row means "not known" and the job keeps its earlier rule.
 */
const { validate } = require('openvibe-contracts');

const FOLLOW_TOPICS = Object.freeze(['network.follow.created', 'network.follow.deleted']);
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** { follower, target, revision, active, at } from a signed Network delivery, or null when it does not hold together. */
function parse(event) {
    if (!event || event.source !== 'network' || !FOLLOW_TOPICS.includes(event.event_type)) return null;
    const p = event.payload;
    if (!p || !validate(`${event.event_type}@1`, p).valid) return null;
    if (p.target_type !== 'channel' || !SUBJECT_RE.test(p.follower) || !SUBJECT_RE.test(p.target_id)) return null;
    // The envelope names the follower as its subject; an event about someone else is not this follow.
    if (event.subject && (event.subject.type !== 'user' || event.subject.id !== p.follower)) return null;
    const at = typeof p.at === 'string' && Number.isFinite(Date.parse(p.at)) ? new Date(p.at).toISOString() : null;
    return { follower: p.follower, target: p.target_id, revision: p.revision, active: event.event_type === 'network.follow.created', at };
}

/** Store it unless a same or newer revision is already there. Inside the caller's transaction. */
async function record(db, f) {
    const n = await db.exec(
        `INSERT INTO today_follow_states (follower, target_id, revision, active, changed_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         ON CONFLICT (follower, target_id) DO UPDATE
           SET revision = EXCLUDED.revision, active = EXCLUDED.active, changed_at = EXCLUDED.changed_at
           WHERE today_follow_states.revision < EXCLUDED.revision`,
        [f.follower, f.target, f.revision, f.active, f.at],
    );
    return Number(n) > 0;
}

/** True when Network's last word for this pair was an unfollow. A failed read throws; it never means "follows". */
async function unfollowed(db, follower, target) {
    const row = await db.maybe('SELECT active FROM today_follow_states WHERE follower = $1 AND target_id = $2', [follower, target]);
    return !!row && row.active === false;
}

module.exports = { FOLLOW_TOPICS, parse, record, unfollowed };
