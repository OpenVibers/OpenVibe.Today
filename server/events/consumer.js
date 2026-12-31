'use strict';

/**
 * OpenVibe.Events → Today. POST /internal/events is this service's subscription endpoint (loopback only; nginx
 * answers 404 for /internal).
 *
 *   live.stream.started   the owner's nearest scheduled stream within 2 h of its start goes live
 *   live.stream.ended     only that signed stream and its linked schedule become done
 *   network.account.export_requested / network.account.deleted
 *                         handed to openvibe-sdk/account-data (server/identity/account-data.js), which keeps
 *                         its own idempotency and sends the export part / deletion confirmation to Network
 *   network.follow.created / network.follow.deleted
 *                         the latest follow state of a person and a channel owner (server/identity/follow-states.js),
 *                         which the reminder job reads; subscribed only with TODAY_FOLLOW_EVENTS=1
 *
 * Every other inbound event id is recorded in today_processed in the same transaction as its effect, so a replay
 * changes nothing. A delivery is verified with the v2 signature (replay window, raw body) exactly as Help's
 * consumer verifies. The boot-time half, startSubscriptions(), creates any missing subscriptions at Events.
 */
const express = require('express');
const { http, serviceAuth } = require('openvibe-contracts');
const { parseDelivery } = require('openvibe-sdk/events');
const followStates = require('../identity/follow-states');

const LIVE_TOPICS = Object.freeze(['live.stream.started', 'live.stream.ended']);
const TOPICS = Object.freeze([...LIVE_TOPICS, ...require('openvibe-sdk/account-data').TOPICS]);
const EVENT_ID_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The topics to subscribe to: the follow topics join only when config.follows.events is on (off by default). */
function topicsFor(config, accountTopics = require('openvibe-sdk/account-data').TOPICS) {
    const follow = config && config.follows && config.follows.events ? followStates.FOLLOW_TOPICS : [];
    return [...LIVE_TOPICS, ...accountTopics, ...follow];
}

function createEventsConsumer({ config, s, accountData, accountSend = null, now = s.now, log = console }) {
    const db = s.db;
    const secrets = (config.events.secrets || []).filter((x) => typeof x === 'string' && x.length >= 32);
    const topics = topicsFor(config, accountData.TOPICS);
    const stats = { received: 0, applied: 0, duplicates: 0, ignored: 0, refused: 0, failed: 0, last_at: null };
    const router = express.Router();

    function record(eventId, atIso) {
        return db.exec('INSERT INTO today_processed (event_id, processed_at) VALUES ($1, $2::timestamptz) ON CONFLICT (event_id) DO NOTHING', [eventId, atIso]);
    }

    // The v2 signature authenticates delivery, not an arbitrary channel name.
    // Live emits a stream id plus a user actor and/or channel.subject. Missing
    // or contradictory evidence must not grant access or move a schedule.
    function liveIdentity(event) {
        const p = event.payload || {};
        if (event.source !== 'live') return null;
        const id = p.stream_id;
        if (!(typeof id === 'string' || Number.isSafeInteger(id)) || !/^[1-9][0-9]{0,18}$/.test(String(id))) return null;
        const revision = event.event_type === 'live.stream.started' ? 1 : 2;
        if (event.subject && (event.subject.type !== 'stream' || String(event.subject.id) !== String(id)
            || (event.subject.revision != null && event.subject.revision !== revision))) return null;
        const supplied = p.channel?.subject;
        const actor = event.actor?.type === 'user' ? event.actor.id : null;
        if (supplied && (supplied.type !== 'user' || !supplied.id || (actor && supplied.id !== actor))) return null;
        const subject = supplied?.id || actor;
        if (typeof subject !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject)) return null;
        const start = typeof p.started_at === 'string' ? Date.parse(p.started_at) : NaN;
        if (revision === 1 && !Number.isFinite(start)) return null;
        return { sourceId: 'stream:' + id, subject, revision, start };
    }

    async function applyLive(event) {
        const identity = liveIdentity(event);
        const atIso = new Date(now()).toISOString();
        const ignored = why => ({ duplicate: false, outcome: 'ignored:' + why });
        return s.tx(async () => {
            if (!await record(event.event_id, atIso)) return { duplicate: true, outcome: null };
            if (!identity) return ignored('identity');
            const { sourceId, subject, revision, start } = identity;
            await db.exec('INSERT INTO today_live_streams (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [sourceId]);
            const proof = await db.one('SELECT * FROM today_live_streams WHERE source_id = $1 FOR UPDATE', [sourceId]);
            if (proof.owner_subject && proof.owner_subject !== subject) return ignored('owner');
            if (proof.revision >= revision) return ignored('obsolete');

            // Only a public import with the exact stream key follows the bus.
            // An end arriving first is terminal even if the public list lags.
            await db.exec(
                `UPDATE today_events SET owner_subject = $1, seq = seq + 1, updated_at = $2::timestamptz,
                        status = CASE WHEN $4::boolean AND status = 'live' THEN 'done' ELSE status END
                 WHERE source = 'live' AND source_id = $3
                   AND (owner_subject <> $1 OR ($4::boolean AND status = 'live'))`,
                [subject, atIso, sourceId, revision === 2],
            );

            let scheduledId = proof.scheduled_id;
            if (revision === 1) {
                const row = await db.maybe(
                    `SELECT id FROM today_events
                     WHERE owner_subject = $1 AND source IS NULL AND kind = 'stream' AND status = 'scheduled'
                       AND starts_at BETWEEN $2::timestamptz - interval '2 hours' AND $2::timestamptz + interval '2 hours'
                     ORDER BY ABS(EXTRACT(EPOCH FROM (starts_at - $2::timestamptz))), starts_at, id
                     LIMIT 1 FOR UPDATE`,
                    [subject, new Date(start).toISOString()],
                );
                scheduledId = row?.id || null;
            }
            await db.exec(
                'UPDATE today_live_streams SET owner_subject = $2, revision = $3, scheduled_id = $4 WHERE source_id = $1',
                [sourceId, subject, revision, scheduledId],
            );
            if (!scheduledId) return ignored('no_event');
            const next = revision === 1 ? 'live' : 'done';
            const changed = await db.exec(
                `UPDATE today_events SET status = $3, seq = seq + 1, updated_at = $4::timestamptz
                 WHERE id = $1 AND owner_subject = $2 AND source IS NULL AND kind = 'stream' AND status = $5`,
                [scheduledId, subject, next, atIso, revision === 1 ? 'scheduled' : 'live'],
            );
            return changed ? { duplicate: false, outcome: next, event_id: scheduledId } : ignored('no_event');
        });
    }

    router.post('/', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
        const ctx = http.requestContext(req.headers);
        const problem = (status, code, detail) => http.sendProblem(res, status, code, { detail, ctx });
        if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) return problem(403, 'today.internal_only', 'internal route');
        if (!secrets.length) return problem(503, 'today.events_disabled', 'TODAY_EVENTS_SECRET is not set');
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        let delivery = null;
        for (const secret of secrets) { delivery = parseDelivery(raw, req.headers, secret, { requireV2: true, now: now() }); if (delivery) break; }
        if (!delivery) { stats.refused++; return problem(401, 'today.bad_signature', 'X-OpenVibe-Signature-V2 does not verify or is outside the replay window'); }
        const event = delivery.event;
        if (!event || !EVENT_ID_RE.test(String(event.event_id || '')) || typeof event.event_type !== 'string') { stats.refused++; return problem(400, 'today.bad_delivery', 'body must be { event: <envelope>, seq }'); }
        stats.received++;
        stats.last_at = new Date(now()).toISOString();

        if (accountData.TOPICS.includes(event.event_type)) {
            let outcome;
            try {
                outcome = await accountData.apply(event, { send: accountSend });
            } catch (err) {
                stats.failed++;
                log.error(`[OpenVibe.Today] account event ${event.event_id} failed:`, err.message);
                return problem(503, 'today.event_failed', 'processing failed; it will be retried');
            }
            if (String(outcome).startsWith('ignored:')) stats.ignored++; else stats.applied++;
            return res.json({ event_id: event.event_id, outcome });
        }

        if (followStates.FOLLOW_TOPICS.includes(event.event_type)) {
            let outcome;
            try {
                outcome = await s.tx(async () => {
                    if (!await record(event.event_id, new Date(now()).toISOString())) return null;
                    const f = followStates.parse(event);
                    if (!f) return 'ignored:identity';
                    return await followStates.record(db, f) ? (f.active ? 'followed' : 'unfollowed') : 'ignored:obsolete';
                });
            } catch (err) {
                stats.failed++;
                log.error(`[OpenVibe.Today] event ${event.event_id} (${event.event_type}) failed:`, err.message);
                return problem(503, 'today.event_failed', 'processing failed; it will be retried');
            }
            if (outcome === null) { stats.duplicates++; return res.json({ event_id: event.event_id, duplicate: true, outcome: null }); }
            if (outcome.startsWith('ignored:')) stats.ignored++; else stats.applied++;
            return res.json({ event_id: event.event_id, duplicate: false, outcome });
        }

        if (!LIVE_TOPICS.includes(event.event_type)) {
            const inserted = await record(event.event_id, new Date(now()).toISOString());
            stats.ignored++;
            if (!inserted) { stats.duplicates++; return res.json({ event_id: event.event_id, duplicate: true, outcome: null }); }
            return res.json({ event_id: event.event_id, outcome: 'ignored:type' });
        }

        let result;
        try {
            result = await applyLive(event);
        } catch (err) {
            stats.failed++;
            log.error(`[OpenVibe.Today] event ${event.event_id} (${event.event_type}) failed:`, err.message);
            return problem(503, 'today.event_failed', 'processing failed; it will be retried');
        }
        if (result.duplicate) { stats.duplicates++; return res.json({ event_id: event.event_id, duplicate: true, outcome: null }); }
        if (String(result.outcome).startsWith('ignored:')) stats.ignored++; else stats.applied++;
        return res.json({ event_id: event.event_id, duplicate: false, outcome: result.outcome, ...(result.event_id ? { affected: result.event_id } : {}) });
    });

    /** The subscriptions this service needs: the two live topics, the two account topics, and the follow topics when on. */
    function startSubscriptions({ port = config.port, secret = secrets[0] || '', eventsUrl = config.events.url, fetchImpl = globalThis.fetch } = {}) {
        if (!eventsUrl || !secret || !config.oauth.clientSecret || process.env.TODAY_EVENTS_SUBSCRIBE === '0') return null;
        const base = String(eventsUrl).replace(/\/+$/, '');
        const endpoint = config.events.endpoint || `http://127.0.0.1:${port}/internal/events`;
        const tokens = serviceAuth.createTokenClient({
            tokenUrl: `${config.networkInternalUrl}/oauth/token`,
            clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret,
            audience: 'openvibe.events',
            scope: 'events.subscription.manage',
            fetchImpl,
        });
        const call = async (method, path, body) => {
            const res = await fetchImpl(`${base}${path}`, {
                method,
                headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(15000),
            });
            const json = await res.json().catch(() => ({}));
            return { status: res.status, ok: res.ok, body: json };
        };
        const attempt = async () => {
            const listed = await call('GET', '/api/v1/subscriptions');
            if (!listed.ok) throw new Error(`listing subscriptions: ${listed.status}`);
            const mine = (listed.body.subscriptions || []).filter((x) => x.endpoint === endpoint);
            for (const topic of topics) {
                if (mine.some((x) => x.topic_pattern === topic)) continue;
                const r = await call('POST', '/api/v1/subscriptions', { topic_pattern: topic, endpoint, secret });
                if (!r.ok && r.status !== 409) throw new Error(`subscribing to ${topic}: ${r.status} ${r.body.code || ''}`);
                if (r.ok) log.log(`[OpenVibe.Today] subscription created: ${r.body.id} (topic ${topic}, endpoint ${endpoint})`);
            }
        };
        const delays = [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000];
        let i = 0;
        let timer = null;
        let stopped = false;
        const run = () => {
            timer = null;
            if (stopped) return;
            attempt().catch((err) => {
                if (stopped) return;
                if (++i < delays.length) { timer = setTimeout(run, delays[i]); if (timer.unref) timer.unref(); } else log.warn('[OpenVibe.Today] subscriptions not created:', err.message);
            });
        };
        timer = setTimeout(run, delays[0]); if (timer.unref) timer.unref();
        return { topics, endpoint, stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
    }

    return { router, topics, stats: () => ({ ...stats, enabled: secrets.length > 0 }), startSubscriptions };
}

/** The boot-time half on its own (Help's shape): create the missing subscriptions for `topics`. */
function startSubscriptions({
    config, port = config.port, secret = '', eventsUrl = config.events.url, fetchImpl = globalThis.fetch,
    topics = topicsFor(config), log = console,
} = {}) {
    if (!eventsUrl || !secret || !config.oauth.clientSecret || process.env.TODAY_EVENTS_SUBSCRIBE === '0') return null;
    const base = String(eventsUrl).replace(/\/+$/, '');
    const endpoint = config.events.endpoint || `http://127.0.0.1:${port}/internal/events`;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.events',
        scope: 'events.subscription.manage',
        fetchImpl,
    });
    const call = async (method, path, body) => {
        const res = await fetchImpl(`${base}${path}`, {
            method,
            headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(15000),
        });
        const json = await res.json().catch(() => ({}));
        return { status: res.status, ok: res.ok, body: json };
    };
    const attempt = async () => {
        const listed = await call('GET', '/api/v1/subscriptions');
        if (!listed.ok) throw new Error(`listing subscriptions: ${listed.status}`);
        const mine = (listed.body.subscriptions || []).filter((x) => x.endpoint === endpoint);
        for (const topic of topics) {
            if (mine.some((x) => x.topic_pattern === topic)) continue;
            const r = await call('POST', '/api/v1/subscriptions', { topic_pattern: topic, endpoint, secret });
            if (!r.ok && r.status !== 409) throw new Error(`subscribing to ${topic}: ${r.status} ${r.body.code || ''}`);
            if (r.ok) log.log(`[OpenVibe.Today] subscription created: ${r.body.id} (topic ${topic}, endpoint ${endpoint})`);
        }
    };
    const delays = [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000];
    let i = 0;
    let timer = null;
    let stopped = false;
    const run = () => {
        timer = null;
        if (stopped) return;
        attempt().catch((err) => {
            if (stopped) return;
            if (++i < delays.length) { timer = setTimeout(run, delays[i]); if (timer.unref) timer.unref(); }
            else log.warn('[OpenVibe.Today] subscriptions not created:', err.message);
        });
    };
    timer = setTimeout(run, delays[0]); if (timer.unref) timer.unref();
    return { topics, endpoint, stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}

module.exports = { createEventsConsumer, startSubscriptions, topicsFor, LIVE_TOPICS, TOPICS, EVENT_ID_RE };
