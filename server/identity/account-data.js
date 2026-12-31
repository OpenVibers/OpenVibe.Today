'use strict';

/**
 * Account export and deletion → Today (ADR-033; openvibe-sdk/account-data). The rows a person owns are their
 * events, the reminders they set, their feed token's row, their briefs and their idempotency keys. Every subject
 * column stores the bare usr_ id.
 *
 * A feed token is a bearer capability for one calendar, so it is NOT exported: today_feeds exports only its
 * subject and created_at. On deletion the row goes, so the old URL is 404 at once.
 *
 * The order matters for the orphan cleanup in extraErase: the person's events are erased with their subject rows,
 * then reminders other people set on those events and still-pending outbox rows for those events go too.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');
const { NOTICED } = require('../events/store');

const TABLES = [
    { table: 'today_events', subject: 'owner_subject', value: (usr) => usr, file: 'events.json', erase: 'delete' },
    { table: 'today_reminders', subject: 'subject', value: (usr) => usr, file: 'reminders.json', erase: 'delete' },
    { table: 'today_reminder_retractions', subject: 'subject', value: (usr) => usr, file: 'reminder-retractions.json', erase: 'delete' },
    { table: 'today_my_reminders', subject: 'subject', value: (usr) => usr, file: 'my-reminders.json', erase: 'delete' },
    // The token itself is never exported; it is a bearer capability for the person's calendar.
    { table: 'today_feeds', subject: 'subject', value: (usr) => usr, file: 'feeds.json', columns: ['subject', 'created_at'], erase: 'delete' },
    { table: 'today_briefs', subject: 'subject', value: (usr) => usr, file: 'briefs.json', erase: 'delete' },
    { table: 'today_idempotency', subject: 'subject', value: (usr) => usr, file: 'idempotency.json', erase: 'delete' },
    // Signed stream attribution, quarantined pre-migration evidence and N-1
    // channel snapshots are erased too. None is a calendar export or a login.
    { table: 'today_live_streams', subject: 'owner_subject', value: (usr) => usr, file: null, erase: 'delete' },
    { table: 'today_live_owner_review', subject: 'legacy_subject', value: (usr) => usr, file: null, erase: 'delete' },
    { table: 'today_channels', subject: 'subject', value: (usr) => usr, file: null, erase: 'delete' },
    // The address of a calendar a person imported is theirs alone: it can carry a secret, so it is erased with the
    // account and never exported.
    { table: 'today_calendar_imports', subject: 'subject', value: (usr) => usr, file: null, erase: 'delete' },
    // Network's last follow or unfollow of a channel, kept for the reminder job: exported as the follower's, erased
    // with either side of the pair.
    { table: 'today_follow_states', subject: 'follower', value: (usr) => usr, file: 'follow-states.json', erase: 'delete' },
    { table: 'today_follow_states', subject: 'target_id', value: (usr) => usr, file: null, erase: 'delete' },
];

async function extraErase(t) {
    // The erased events' reminders other people were already sent leave notices at Network: withdraw those too.
    await t.exec(`INSERT INTO today_reminder_retractions (subject, event_id, noticed_at)
                  SELECT subject, event_id, ${NOTICED} FROM today_reminders
                  WHERE ${NOTICED} IS NOT NULL AND event_id NOT IN (SELECT id FROM today_events)
                  ON CONFLICT (subject, event_id) DO NOTHING`);
    await t.exec('DELETE FROM today_reminders WHERE event_id NOT IN (SELECT id FROM today_events)');
    await t.exec("DELETE FROM today_outbox WHERE payload->>'event_id' NOT IN (SELECT id FROM today_events)");
}

function create({ db, log = console } = {}) {
    return createAccountData({
        db,
        service: 'today',
        tables: TABLES,
        note: 'A feed token is a bearer capability for one calendar and is not exported.',
        extraErase,
        log,
    });
}

module.exports = { create, TABLES, TOPICS, extraErase };
