'use strict';

/**
 * Today's events and reminders in PostgreSQL. An event and the outbox row that announces it are written in one
 * transaction; a repeated Idempotency-Key returns the event it made the first time. Every change bumps seq (the ICS
 * SEQUENCE). A cancelled event stays readable (status cancelled) so calendars can remove it.
 */
const { ids } = require('openvibe-contracts');
const { newEventId } = require('../db');
const { validateCreate, validatePatch } = require('./validate');

const MAX_FUTURE = 60;

class StoreRefusal extends Error {
    constructor(status, code, field, message) {
        super(message);
        this.status = status; this.code = code; this.field = field;
    }
}

const iso = (v) => (v == null ? null : (v instanceof Date ? v.toISOString() : String(v)));

/** The JSON shape the API returns. */
function wire(row) {
    if (!row) return null;
    return {
        id: row.id,
        owner_subject: row.owner_subject,
        kind: row.kind,
        channel: row.channel || null,
        title: row.title,
        description: row.description == null ? null : row.description,
        starts_at: iso(row.starts_at),
        ends_at: iso(row.ends_at),
        tz: row.tz,
        status: row.status,
        visibility: row.visibility,
        url: row.url || null,
        source: row.source || null,
        source_id: row.source_id || null,
        source_url: row.source_url || null,
        source_kind: row.source_kind || null,
        seq: Number(row.seq) || 0,
        created_at: iso(row.created_at),
        updated_at: iso(row.updated_at),
    };
}

/** The payload of an Events envelope (never the owner: the envelope's subject carries that). */
function payloadOf(row) {
    return {
        event_id: row.id,
        kind: row.kind,
        channel: row.channel || null,
        title: row.title,
        starts_at: iso(row.starts_at),
        ends_at: iso(row.ends_at),
        tz: row.tz,
        status: row.status,
        visibility: row.visibility,
        url: row.url || null,
        seq: Number(row.seq) || 0,
    };
}

function createEventsStore({ s, log = console }) {
    const db = s.db;
    const nowIso = () => new Date(s.now()).toISOString();

    async function insertOutbox(topic, row) {
        const eventId = ids.newId('event', s.now());
        await db.exec(
            `INSERT INTO today_outbox (event_id, topic, payload, created_at, next_attempt_at)
             VALUES ($1, $2, $3::jsonb, $4::timestamptz, $4::timestamptz)`,
            [eventId, topic, JSON.stringify(payloadOf(row)), nowIso()],
        );
        return eventId;
    }

    async function byId(id) {
        return await db.maybe('SELECT * FROM today_events WHERE id = $1', [id]);
    }

    /** True when `follows(owner)` (identity/follows viewerFollows) says yes; a missing check or any error is no. */
    async function followsOwner(follows, owner) {
        if (typeof follows !== 'function') return false;
        try { return (await follows(owner)) === true; } catch { return false; }
    }

    /**
     * The event as this viewer may see it, or null. A followers-only event is for its owner and, when `follows` is
     * given, for a viewer Network says follows the owner; the row is read again after that answer.
     */
    async function byIdForViewer(id, subject, { follows = null } = {}) {
        const row = await byId(id);
        if (!row) return null;
        if (row.visibility !== 'followers' || (subject && row.owner_subject === subject)) return row;
        if (!subject || !(await followsOwner(follows, row.owner_subject))) return null;
        const again = await byId(id);
        return again && again.owner_subject === row.owner_subject ? again : null;
    }

    /**
     * Service-only reconciliation of an ID Network already holds. No reason is guessed for an unknown row.
     *
     * An ID is confirmed by proof of publication (publicly_served), or by a verified legacy position: a card the
     * older Network reader made before proof existed is confirmed only when Network presents the same position
     * (legacyAt, the card's time) that migration 0009 recorded for an event that was public at some point. A
     * confirmed legacy position is promoted to proof so the public feed withdraws and restores it from then on. An
     * unconfirmed ID (never public, wrong or missing position, no receipt) answers null exactly like an unknown one.
     */
    async function forFeedReconciliation(id, { legacyAt = null } = {}) {
        const presented = legacyAt == null ? NaN : Date.parse(String(legacyAt));
        return await s.tx(async () => {
            const row = await db.maybe(`SELECT e.id, e.visibility, e.status, e.updated_at,
                     CASE WHEN e.visibility = 'public' AND e.status <> 'cancelled' THEN to_jsonb(e) END AS public_event,
                     p.publicly_served AS feed_publication_proof, p.legacy_at AS feed_legacy_at
                FROM (SELECT $1::text AS id) requested
                LEFT JOIN today_events e ON e.id = requested.id
                LEFT JOIN today_feed_publications p ON p.source_id = requested.id`, [id]);
            const recorded = row?.feed_legacy_at == null ? NaN : new Date(row.feed_legacy_at).getTime();
            const legacy = row?.feed_publication_proof === false && Number.isFinite(presented)
                && Number.isFinite(recorded) && presented === recorded;
            if (legacy) {
                await db.exec(`UPDATE today_feed_publications SET publicly_served = true, withdrawn = false
                    WHERE source_id = $1 AND NOT publicly_served`, [id]);
            }
            const proven = row?.feed_publication_proof === true || legacy;
            if (!row?.id) {
                // A recorded public ID that no longer exists was removed; this is an observation time,
                // not a claim about when or why it was erased. A miss without proof stays 404.
                return proven ? { id, status: 'removed', at: nowIso() } : null;
            }
            if (row.public_event) {
                // Network may show it again: a later withdrawal is named for its full period.
                if (proven) {
                    await db.exec(`UPDATE today_feed_publications SET withdrawn_at = NULL
                        WHERE source_id = $1 AND withdrawn_at IS NOT NULL`, [id]);
                }
                // PostgreSQL JSON serializes timestamptz differently from typed row columns.
                // Restore the ordinary event wire's dates before handing it to wire().
                const event = row.public_event;
                for (const key of ['starts_at', 'ends_at', 'created_at', 'updated_at']) {
                    if (event[key] != null) event[key] = new Date(event[key]);
                }
                return { event };
            }
            if (!proven) return null;
            return { id, status: row.status === 'cancelled' ? 'removed' : 'hidden',
                at: new Date(row.updated_at).toISOString() };
        });
    }

    async function listPublic({ channel = null, from, to, limit = 50, kinds = null, exceptKinds = null, endingAfter = null, witness = false } = {}) {
        const args = [from, to, Math.min(200, Math.max(1, Number(limit) || 50))];
        let endingIdx = 0;
        if (endingAfter) { args.push(endingAfter); endingIdx = args.length; }
        // A stream that is live now stays on the public list however long ago it started; everything else is
        // bounded by the window. With `endingAfter` (the upcoming feeds), whatever is over leaves in SQL before LIMIT:
        // a stream Live reported ended (`done` keeps its scheduled ends_at, so it may have ended early or have no end)
        // and an event whose end has passed: its own, or an hour after it starts when it has none (as its ICS DTEND
        // and JSON-LD endDate say). A stream Live still reports `live` stays past its scheduled end.
        let where = "visibility = 'public' AND status <> 'cancelled' AND ((starts_at >= $1::timestamptz AND starts_at <= $2::timestamptz) OR (status = 'live' AND starts_at <= $2::timestamptz)";
        if (endingIdx) where += ` OR (ends_at IS NOT NULL AND ends_at > $${endingIdx}::timestamptz AND starts_at <= $2::timestamptz)`;
        where += ")";
        if (endingIdx) where += ` AND status <> 'done' AND (status = 'live' OR COALESCE(ends_at, starts_at + interval '1 hour') > $${endingIdx}::timestamptz)`;
        if (channel) { args.push(channel); where += ` AND LOWER(channel) = LOWER($${args.length})`; }
        if (Array.isArray(kinds) && kinds.length) { args.push(kinds); where += ` AND kind = ANY($${args.length}::text[])`; }
        if (Array.isArray(exceptKinds) && exceptKinds.length) { args.push(exceptKinds); where += ` AND kind <> ALL($${args.length}::text[])`; }
        const pageSql = `SELECT * FROM today_events WHERE ${where} ORDER BY starts_at ASC, id ASC LIMIT $3`;
        // The legacy public feed must not await a second receipt write after reading the
        // page. Publish proof for precisely the rows in this same authoritative snapshot.
        const rows = await db.many(witness ? `WITH public_page AS MATERIALIZED (${pageSql}),
            witnessed AS (
                INSERT INTO today_feed_publications (source_id, publicly_served)
                SELECT id, true FROM public_page WHERE id ~ '^[A-Za-z0-9._:~-]{1,160}$'
                ON CONFLICT (source_id) DO UPDATE SET publicly_served = true,
                    withdrawn = today_feed_publications.withdrawn AND today_feed_publications.publicly_served,
                    withdrawn_at = NULL
                WHERE NOT today_feed_publications.publicly_served OR today_feed_publications.withdrawn_at IS NOT NULL
            )
            SELECT * FROM public_page ORDER BY starts_at ASC, id ASC` : pageSql, args);
        return rows.map(wire);
    }

    async function listChannel(channel, { from, to, includeCancelled = false } = {}) {
        const args = [channel, from, to];
        const cancelled = includeCancelled ? '' : " AND status <> 'cancelled'";
        return (await db.many(
            `SELECT * FROM today_events WHERE LOWER(channel) = LOWER($1) AND visibility = 'public'${cancelled}
             AND starts_at >= $2::timestamptz AND starts_at <= $3::timestamptz ORDER BY starts_at ASC, id ASC`,
            args,
        )).map(wire);
    }

    async function countScheduledFuture(subject) {
        const row = await db.one(
            "SELECT COUNT(*)::int AS n FROM today_events WHERE owner_subject = $1 AND status = 'scheduled' AND starts_at > $2::timestamptz",
            [subject, nowIso()],
        );
        return Number(row.n) || 0;
    }

    async function create({ subject, username, body, idempotencyKey = null, now = s.now() }) {
        const check = validateCreate(body, { now, username });
        if (!check.ok) return check;
        const key = typeof idempotencyKey === 'string' && idempotencyKey ? idempotencyKey : null;
        try {
            return await s.tx(async () => {
                if (key) {
                    const claim = await db.maybe(
                        `INSERT INTO today_idempotency (subject, key, event_id, created_at)
                         VALUES ($1, $2, NULL, $3::timestamptz) ON CONFLICT (subject, key) DO NOTHING
                         RETURNING subject`,
                        [subject, key, nowIso()],
                    );
                    if (!claim) {
                        const prior = await db.maybe(
                            `SELECT e.* FROM today_idempotency i JOIN today_events e ON e.id = i.event_id
                             WHERE i.subject = $1 AND i.key = $2`,
                            [subject, key],
                        );
                        if (prior) return { ok: true, event: wire(prior), replayed: true };
                        throw new StoreRefusal(409, 'today.idempotency_in_progress', 'idempotency_key', 'a request with this key is still being handled; retry shortly');
                    }
                }
                if (await countScheduledFuture(subject) >= MAX_FUTURE) {
                    throw new StoreRefusal(409, 'today.too_many', 'events', `at most ${MAX_FUTURE} scheduled future events per owner`);
                }
                const id = newEventId();
                const row = await db.one(
                    `INSERT INTO today_events
                       (id, owner_subject, kind, channel, title, description, starts_at, ends_at, tz, status, visibility, url, seq, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, 'scheduled', $10, $11, 0, $12::timestamptz, $12::timestamptz)
                     RETURNING *`,
                    [id, subject, check.fields.kind, check.fields.channel, check.fields.title, check.fields.description,
                        check.fields.starts_at, check.fields.ends_at, check.fields.tz, check.fields.visibility, check.fields.url, nowIso()],
                );
                if (key) await db.exec('UPDATE today_idempotency SET event_id = $1 WHERE subject = $2 AND key = $3', [id, subject, key]);
                await insertOutbox('today.event.scheduled', row);
                return { ok: true, event: wire(row), replayed: false };
            });
        } catch (err) {
            if (err instanceof StoreRefusal) return { ok: false, status: err.status, code: err.code, field: err.field, message: err.message };
            throw err;
        }
    }

    async function patch({ id, subject, body, now = s.now() }) {
        try {
            return await s.tx(async () => {
                const row = await db.maybe('SELECT * FROM today_events WHERE id = $1 FOR UPDATE', [id]);
                if (!row || row.owner_subject !== subject) throw new StoreRefusal(404, 'today.not_found', null, 'no such event');
                if (row.status === 'cancelled' || row.status === 'done') throw new StoreRefusal(409, 'today.locked', 'status', 'an event that is cancelled or done cannot be changed');
                const check = validatePatch(body, row, { now });
                if (!check.ok) return check;
                const after = await db.one(
                    `UPDATE today_events SET title = $1, description = $2, starts_at = $3::timestamptz, ends_at = $4::timestamptz,
                       tz = $5, visibility = $6, seq = seq + 1, updated_at = $7::timestamptz
                     WHERE id = $8 RETURNING *`,
                    [check.fields.title, check.fields.description, check.fields.starts_at, check.fields.ends_at,
                        check.fields.tz, check.fields.visibility, nowIso(), id],
                );
                await insertOutbox('today.event.updated', after);
                return { ok: true, event: wire(after) };
            });
        } catch (err) {
            if (err instanceof StoreRefusal) return { ok: false, status: err.status, code: err.code, field: err.field, message: err.message };
            throw err;
        }
    }

    async function cancel({ id, subject }) {
        try {
            return await s.tx(async () => {
                const row = await db.maybe('SELECT * FROM today_events WHERE id = $1 FOR UPDATE', [id]);
                if (!row || row.owner_subject !== subject) throw new StoreRefusal(404, 'today.not_found', null, 'no such event');
                if (row.status === 'cancelled') return { ok: true, event: wire(row), already: true };
                const after = await db.one(
                    `UPDATE today_events SET status = 'cancelled', seq = seq + 1, updated_at = $1::timestamptz
                     WHERE id = $2 RETURNING *`,
                    [nowIso(), id],
                );
                await recordRetractions(db, [id], nowIso());
                await db.exec('DELETE FROM today_reminders WHERE event_id = $1', [id]);
                await insertOutbox('today.event.cancelled', after);
                return { ok: true, event: wire(after), already: false };
            });
        } catch (err) {
            if (err instanceof StoreRefusal) return { ok: false, status: err.status, code: err.code, field: err.field, message: err.message };
            throw err;
        }
    }

    // ── Reminders ───────────────────────────────────────────
    function validateMinutes(v) {
        if (v == null || v === '') return { ok: true, value: 10 };
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 1440) return { ok: false, status: 400, code: 'today.invalid', field: 'minutes_before', message: 'minutes_before must be a whole number from 0 to 1440' };
        return { ok: true, value: n };
    }

    async function remind({ subject, id, minutesBefore, now = s.now(), follows = null }) {
        const minutes = validateMinutes(minutesBefore);
        if (!minutes.ok) return minutes;
        // Network is asked before the transaction, never inside it; the row is checked again in it.
        const before = await byId(id);
        const follower = !!before && before.visibility === 'followers' && before.owner_subject !== subject
            && await followsOwner(follows, before.owner_subject) ? before.owner_subject : null;
        try {
            return await s.tx(async () => {
                const row = await db.maybe('SELECT * FROM today_events WHERE id = $1', [id]);
                if (!row || (row.visibility === 'followers' && row.owner_subject !== subject
                    && row.owner_subject !== follower)) throw new StoreRefusal(404, 'today.not_found', null, 'no such event');
                if (row.status === 'cancelled' || row.status === 'done') throw new StoreRefusal(409, 'today.locked', 'status', 'a cancelled or done event cannot be reminded');
                const remindAt = new Date(new Date(row.starts_at).getTime() - minutes.value * 60_000).toISOString();
                // Set again after it was removed: the withdrawal that removal queued would hide the new notice (same
                // key), so the reminder takes that record back and a later removal or cancellation withdraws it.
                const queued = await db.maybe(
                    'DELETE FROM today_reminder_retractions WHERE subject = $1 AND event_id = $2 RETURNING noticed_at',
                    [subject, id],
                );
                const saved = await db.one(
                    `INSERT INTO today_reminders (subject, event_id, remind_at, sent_at, created_at, noticed_at)
                     VALUES ($1, $2, $3::timestamptz, NULL, $4::timestamptz, $5::timestamptz)
                     ON CONFLICT (subject, event_id) DO UPDATE SET remind_at = EXCLUDED.remind_at, sent_at = NULL,
                       noticed_at = GREATEST(today_reminders.noticed_at, EXCLUDED.noticed_at)
                     RETURNING *`,
                    [subject, id, remindAt, nowIso(), queued ? iso(queued.noticed_at) : null],
                );
                return { ok: true, reminder: { event_id: id, remind_at: iso(saved.remind_at), minutes_before: minutes.value }, event: wire(row) };
            });
        } catch (err) {
            if (err instanceof StoreRefusal) return { ok: false, status: err.status, code: err.code, field: err.field, message: err.message };
            throw err;
        }
    }

    /**
     * Remove a person's reminder. Its row is the only record that a notice may have reached them, so a reminder whose
     * send was tried has that notice withdrawn in the same transaction (a later cancellation would find nobody).
     */
    async function unremind({ subject, id }) {
        return await s.tx(async () => {
            await db.exec(
                `INSERT INTO today_reminder_retractions (subject, event_id, noticed_at, created_at)
                 SELECT subject, event_id, ${NOTICED}, $3::timestamptz FROM today_reminders
                 WHERE subject = $1 AND event_id = $2 AND ${NOTICED} IS NOT NULL
                 ON CONFLICT (subject, event_id) DO UPDATE
                   SET noticed_at = GREATEST(today_reminder_retractions.noticed_at, EXCLUDED.noticed_at),
                       gen = today_reminder_retractions.gen + 1`,
                [subject, id, nowIso()],
            );
            const n = await db.exec('DELETE FROM today_reminders WHERE subject = $1 AND event_id = $2', [subject, id]);
            return { ok: true, removed: Number(n) > 0 };
        });
    }

    /**
     * A person's upcoming reminders. A followers-only event of someone else is listed only while `follows` (identity/
     * follows viewerFollows, the person's own token) says they follow its owner: set as a follower and unfollowed, or
     * asked while Network is down, the reminder stays but its event is not shown.
     */
    async function listReminders(subject, { now = s.now(), follows = null } = {}) {
        const rows = await db.many(
            `SELECT r.event_id, r.remind_at, r.sent_at, r.created_at, e.*
             FROM today_reminders r JOIN today_events e ON e.id = r.event_id
             WHERE r.subject = $1 AND r.remind_at >= $2::timestamptz AND e.status IN ('scheduled', 'live')
             ORDER BY r.remind_at ASC, r.event_id ASC`,
            [subject, new Date(now).toISOString()],
        );
        const allowed = new Map();
        const shown = [];
        for (const r of rows) {
            if (r.visibility !== 'public' && r.owner_subject !== subject) {
                if (r.visibility !== 'followers') continue;
                if (!allowed.has(r.owner_subject)) allowed.set(r.owner_subject, await followsOwner(follows, r.owner_subject));
                if (!allowed.get(r.owner_subject)) continue;
            }
            shown.push(r);
        }
        return shown.map((r) => ({
            event_id: r.event_id,
            remind_at: iso(r.remind_at),
            sent_at: iso(r.sent_at),
            minutes_before: Math.max(0, Math.round((new Date(r.starts_at).getTime() - new Date(r.remind_at).getTime()) / 60_000)),
            event: wire(r),
        }));
    }

    /** Due reminders with their events, soonest first. The job claims each row before sending. */
    async function dueReminders(now = s.now(), limit = 100) {
        return await db.many(
            `SELECT r.subject, r.event_id, r.remind_at, e.*
             FROM today_reminders r JOIN today_events e ON e.id = r.event_id
             WHERE r.sent_at IS NULL AND r.remind_at <= $1::timestamptz AND e.status IN ('scheduled', 'live')
             ORDER BY r.remind_at ASC, r.event_id ASC LIMIT $2`,
            [new Date(now).toISOString(), Math.min(500, Math.max(1, limit))],
        );
    }

    /** Claim one due reminder atomically; null when another run already took it. */
    async function claimReminder(subject, eventId, now = s.now()) {
        const row = await db.maybe(
            `UPDATE today_reminders r SET sent_at = $3::timestamptz, noticed_at = $3::timestamptz
             WHERE r.subject = $1 AND r.event_id = $2 AND r.sent_at IS NULL
               AND EXISTS (SELECT 1 FROM today_events e WHERE e.id = r.event_id AND e.status IN ('scheduled', 'live'))
             RETURNING r.*`,
            [subject, eventId, new Date(now).toISOString()],
        );
        if (!row) return null;
        return { reminder: row, event: await byId(eventId) };
    }

    /**
     * Put a claimed reminder back when the notification could not be sent. noticed_at stays: Network may have saved the
     * notice and only the answer was lost, so a cancellation before the next try must still withdraw it.
     */
    async function releaseReminder(subject, eventId) {
        await db.exec('UPDATE today_reminders SET sent_at = NULL WHERE subject = $1 AND event_id = $2', [subject, eventId]);
    }

    /**
     * After a send was tried (answered or not): when the event was cancelled or erased meanwhile, the notice may have
     * landed after the cancellation recorded (or the job already withdrew) it, so ask for the withdrawal again.
     */
    async function settleReminder(subject, eventId, noticedAt) {
        await db.exec(
            `INSERT INTO today_reminder_retractions (subject, event_id, noticed_at)
             SELECT $1, $2, $3::timestamptz
             WHERE NOT EXISTS (SELECT 1 FROM today_events WHERE id = $2 AND status <> 'cancelled')
             ON CONFLICT (subject, event_id) DO UPDATE SET gen = today_reminder_retractions.gen + 1`,
            [subject, eventId, new Date(noticedAt).toISOString()],
        );
    }

    /** Withdraw a notice that was tried (the person unfollowed while it was on its way): the job resolves it later. */
    async function withdrawNotice(subject, eventId, noticedAt) {
        await db.exec(
            `INSERT INTO today_reminder_retractions (subject, event_id, noticed_at)
             VALUES ($1, $2, $3::timestamptz)
             ON CONFLICT (subject, event_id) DO UPDATE SET gen = today_reminder_retractions.gen + 1`,
            [subject, eventId, new Date(noticedAt).toISOString()],
        );
    }

    /** Notices to withdraw, claimed at least `settleMs` ago so a send still in flight has landed first. */
    async function dueRetractions(now = s.now(), { limit = 100, settleMs = 60_000 } = {}) {
        return await db.many(
            `SELECT subject, event_id, gen FROM today_reminder_retractions WHERE noticed_at <= $1::timestamptz
             ORDER BY noticed_at ASC, subject ASC, event_id ASC LIMIT $2`,
            [new Date(now - settleMs).toISOString(), Math.min(500, Math.max(1, limit))],
        );
    }

    /** Forget a withdrawn notice, unless it was asked for again (gen moved) while the job was withdrawing it. */
    async function retracted(subject, eventId, gen = 0) {
        await db.exec('DELETE FROM today_reminder_retractions WHERE subject = $1 AND event_id = $2 AND gen = $3',
            [subject, eventId, Number(gen) || 0]);
    }

    return {
        wire, payloadOf, byId, byIdForViewer, forFeedReconciliation, listPublic, listChannel,
        countScheduledFuture, create, patch, cancel,
        remind, unremind, listReminders, dueReminders, claimReminder, releaseReminder, settleReminder, withdrawNotice, dueRetractions,
        retracted, MAX_FUTURE,
    };
}

/**
 * Every reminder whose send was tried may have left a notice at Network (sent, or tried with the answer lost, or sent
 * before the person set a new time): record each to be withdrawn by the reminder job. Called inside the transaction
 * that cancels the events (by their owner here, or by an import), so a crash keeps both or neither. Rows from before
 * noticed_at existed fall back to sent_at.
 */
const NOTICED = 'GREATEST(sent_at, noticed_at)';
async function recordRetractions(db, eventIds, atIso) {
    if (!eventIds.length) return;
    await db.exec(
        `INSERT INTO today_reminder_retractions (subject, event_id, noticed_at, created_at)
         SELECT subject, event_id, ${NOTICED}, $2::timestamptz FROM today_reminders
         WHERE event_id = ANY($1::text[]) AND ${NOTICED} IS NOT NULL
         ON CONFLICT (subject, event_id) DO NOTHING`,
        [eventIds, atIso],
    );
}

module.exports = { createEventsStore, wire, payloadOf, StoreRefusal, MAX_FUTURE, recordRetractions, NOTICED };
