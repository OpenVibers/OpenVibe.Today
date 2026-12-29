'use strict';

/**
 * Network notifications for a due reminder, sent as keyed notices (one row per person and key) so a retry never makes a
 * second one, and withdrawn again when the event is cancelled. A reminder row stores the person's usr_ subject; Network
 * wants its numeric user id, resolved in batches through POST /internal/identity/resolve-batch and cached. Both calls
 * use this service's own client-credentials token for audience openvibe.network (identity.subject.resolve and
 * network.notifications.push).
 */
const { serviceAuth } = require('openvibe-contracts');

function createNotifier({ config, s, fetchImpl = globalThis.fetch, log = console }) {
    const cache = new Map();   // subject -> { at, expires, userId }
    const ttl = config.notifications.resolveCacheMs;
    const canSend = Boolean(config.oauth.clientSecret);
    const identityTokens = canSend ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl,
    }) : null;
    const pushTokens = canSend ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.notifications.push', fetchImpl,
    }) : null;

    async function resolveUserIds(subjects) {
        const out = new Map();
        const missing = [];
        for (const subject of subjects) {
            const hit = cache.get(subject);
            if (hit && (ttl === 0 || hit.expires > s.now())) { out.set(subject, hit.userId); } else missing.push(subject);
        }
        const unique = [...new Set(missing)].filter((x) => typeof x === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(x));
        for (let i = 0; i < unique.length; i += 500) {
            const batch = unique.slice(i, i + 500);
            const res = await fetchImpl(`${config.networkInternalUrl}/internal/identity/resolve-batch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await identityTokens.authHeaders()) },
                body: JSON.stringify({ subject_ids: batch }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) throw new Error(`identity resolve-batch ${res.status}`);
            const body = await res.json().catch(() => null);
            // Only Network's own answer says a person is absent: { results } naming every subject asked, null for one
            // it has no user for. Anything else (an HTML or empty 200 from something in between, a subject left out,
            // a projection without a user id) is an error and is not cached, so a withdrawal is kept and retried.
            const results = body && typeof body.results === 'object' && body.results && !Array.isArray(body.results) ? body.results : null;
            if (!results) throw new Error(`identity resolve-batch ${res.status}: not a Network answer`);
            const found = new Map();
            for (const subject of batch) {
                if (!Object.prototype.hasOwnProperty.call(results, subject)) throw new Error(`identity resolve-batch ${res.status}: ${subject} not answered`);
                const user = results[subject];
                if (user === null) { found.set(subject, null); continue; }
                const userId = user && typeof user === 'object' ? Number(user.network_user_id) : NaN;
                if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`identity resolve-batch ${res.status}: no user id for ${subject}`);
                found.set(subject, userId);
            }
            for (const [subject, userId] of found) {
                cache.set(subject, { at: s.now(), expires: s.now() + ttl, userId });
                out.set(subject, userId);
            }
        }
        return out;
    }

    /** Network's keys are lower case; a ULID is case-insensitive, so the event id lower-cased is still unique. */
    const reminderKey = (eventId) => `reminder:${String(eventId).toLowerCase()}`;

    /**
     * POST one keyed notice route (network.notification-upsert-request@1). The same (person, key) is one row at
     * Network, so a retry after a lost answer updates the row in place instead of notifying a second time.
     */
    async function post(path, body, { notFound = false } = {}) {
        const res = await fetchImpl(`${config.networkInternalUrl}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await pushTokens.authHeaders()) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
        });
        const json = await res.json().catch(() => null);
        // Only Network's own "no row with that key" is an empty answer; a bare 404 (a missing route) is an error.
        if (notFound && res.status === 404 && json && json.error === 'not_found') return { not_found: true };
        if (!res.ok) throw new Error(`notification ${path.split('/').pop()} ${res.status}`);
        // Network answers every success with { ok: true }; anything else (an empty or HTML 200 from something in
        // between) is not proof the notice was saved or withdrawn.
        if (!json || json.ok !== true) throw new Error(`notification ${path.split('/').pop()} ${res.status}: not a Network answer`);
        return json;
    }

    /** `unnamed`: a followers-only event the person may no longer follow, so the notice does not carry its title. */
    function titleFor(event, now, { unnamed = false } = {}) {
        const name = unnamed ? 'A followers-only event' : event.title;
        if (event.status === 'live') return `${name} is live now`;
        const minutes = Math.max(0, Math.round((new Date(event.starts_at).getTime() - now) / 60_000));
        return `${name} starts in ${minutes} min`;
    }

    async function sendReminder({ subject, event, now = s.now(), unnamed = false }) {
        if (!canSend) throw new Error('TODAY_OAUTH_CLIENT_SECRET is not set: Today cannot send a notification');
        const ids = await resolveUserIds([subject]);
        const userId = ids.get(subject);
        if (!userId) {
            log.warn(`[OpenVibe.Today] reminder for ${subject}: Network has no user id for that subject`);
            return { ok: false, reason: 'no_user' };
        }
        const title = titleFor(event, now, { unnamed });
        const body = {
            user_id: userId,
            type: 'TODAY_REMINDER',
            category: event.kind === 'stream' && !unnamed ? 'stream' : 'system',
            priority: 'normal',
            icon: '⏰',
            title,
            service: 'today',
            url: `${String(config.baseUrl).replace(/\/+$/, '')}/e/${event.id}`,
        };
        const out = await post('/internal/notifications/upsert', { ...body, key: reminderKey(event.id) });
        if (out.skipped) return { ok: false, reason: String(out.skipped) };
        return { ok: true, user_id: userId, title, created: Boolean(out.created) };
    }

    /**
     * Withdraw the notice a cancelled (or erased) event's reminder left: the keyed row is marked resolved and read and
     * expires now. A row Network never made (it was sent before notices were keyed, or the send never landed) is
     * `not_found`, which is done; any other answer throws, so the caller keeps the retraction for the next tick.
     */
    async function retractReminder({ subject, eventId, now = s.now() }) {
        if (!canSend) throw new Error('TODAY_OAUTH_CLIENT_SECRET is not set: Today cannot withdraw a notification');
        const userId = (await resolveUserIds([subject])).get(subject);
        if (!userId) return { ok: true, reason: 'no_user' };
        const out = await post('/internal/notifications/resolve',
            { user_id: userId, key: reminderKey(eventId), expires_at: new Date(now).toISOString() }, { notFound: true });
        return out.not_found ? { ok: true, reason: 'not_found' } : { ok: true, reason: 'resolved' };
    }

    /** A person's own reminder: their words as the title, a link back to where it came from (or their reminders). */
    async function sendMine({ subject, reminder, occurrence = null }) {
        if (!canSend) throw new Error('TODAY_OAUTH_CLIENT_SECRET is not set: Today cannot send a notification');
        const ids = await resolveUserIds([subject]);
        const userId = ids.get(subject);
        if (!userId) {
            log.warn(`[OpenVibe.Today] reminder for ${subject}: Network has no user id for that subject`);
            return { ok: false, reason: 'no_user' };
        }
        const base = String(config.baseUrl).replace(/\/+$/, '');
        const body = {
            user_id: userId,
            type: 'TODAY_REMINDER',
            category: 'system',
            priority: 'normal',
            icon: '⏰',
            title: String(reminder.title).slice(0, 200),
            ...(reminder.repeats ? { message: `${reminder.summary}. Snooze or stop it on openvibe.today.` } : {}),
            service: 'today',
            url: reminder.url || `${base}/me#reminders`,
        };
        // One keyed row per occurrence: a retry after a lost answer updates it instead of notifying twice.
        const at = Date.parse(occurrence || '');
        const out = await post('/internal/notifications/upsert',
            { ...body, key: `mine:${String(reminder.id).toLowerCase()}:${Number.isFinite(at) ? at : s.now()}` });
        if (out.skipped) return { ok: false, reason: String(out.skipped) };
        return { ok: true, user_id: userId, title: body.title };
    }

    function clear(subject = null) { if (subject) cache.delete(subject); else cache.clear(); }

    return { sendReminder, sendMine, retractReminder, reminderKey, resolveUserIds, clear, titleFor, canSend };
}

module.exports = { createNotifier };
