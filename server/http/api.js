'use strict';

/**
 * /api/v1 — OpenVibe.Today's JSON API.
 *
 *   GET    /events?channel=&from=&to=&limit=   public events, soonest first, cached 60 s
 *   GET    /events/:id                         one event (hidden/cancelled are 404 except to the owner)
 *   POST   /events                             schedule a stream or an event (signed in, Idempotency-Key honoured)
 *   PATCH  /events/:id                         change one (owner; seq + 1)
 *   DELETE /events/:id                         cancel one (owner; idempotent)
 *   POST   /events/:id/remind                  set a reminder (signed in)
 *   DELETE /events/:id/remind                  remove it
 *   GET    /me/reminders                       the caller's upcoming reminders
 *   GET    /me/agenda?days=14                  own + reminded + followed channels, or follows_unavailable
 *   GET    /me/feed                            the private ICS URL, created on first call
 *   POST   /me/feed/rotate                     replace it (the old URL is 404 at once)
 *   GET    /me/brief                           today's brief, built on demand when missing
 *   POST   /reminders/parse                    what plain words mean: { text, tz } → { title, summary, next_at, rule }
 *   GET    /reminders                          the caller's own reminders (active first)
 *   POST   /reminders                          set one from plain words: { text, tz, url?, source? }
 *   POST   /reminders/:id/done · /snooze       done, or later by { minutes }
 *   DELETE /reminders/:id                      remove it
 *
 * A person is the session cookie (today_at) or Authorization: Bearer <Network user token>, verified offline with
 * the Network JWKS. A write made with the session cookie must come from openvibe.today itself (403
 * today.cross_site). Errors are JSON: { code, message } (a validation refusal adds { field }).
 */
const express = require('express');
const { asyncRouter } = require('./router');
const { sameOrigin } = require('./principal');
const { parseTime, isIanaZone } = require('../events/validate');

/** Thrown inside the legacy list's transaction to roll its publication proof back for a 304. */
const NOT_MODIFIED = Object.freeze({ notModified: true });
const LEGACY_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function createApi(ctx) {
    const { config, s, principal, events, feeds, follows, agenda, brief, mine } = ctx;
    const r = asyncRouter();

    const invalid = (res, field, message) => res.status(400).json({ code: 'today.invalid', field, message });
    const refuse = (res, status, code, message) => res.status(status).json({ code, message });

    r.use(express.json({ limit: '64kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    r.use(principal.middleware);

    function person(req, res) {
        const p = req.principal;
        if (p.kind === 'anonymous') { refuse(res, 401, 'today.sign_in_required', 'Sign in at openvibe.today, or send a person\'s Network token as a Bearer.'); return null; }
        if (p.kind !== 'user') { refuse(res, 403, 'today.person_required', 'A schedule belongs to a person; an app, agent or service token cannot change one.'); return null; }
        if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) {
            refuse(res, 403, 'today.cross_site', 'A signed-in request that changes something must come from openvibe.today itself.');
            return null;
        }
        return p;
    }
    const requirePerson = (req, res, next) => (person(req, res) ? next() : undefined);

    // A person's own reminders: the person (as for everything else here), or a first-party service holding
    // today.reminder.write that names the person with X-OV-Subject (Vibe's "remind me…", plan L48). An app or a
    // module never can, and a service acts for one person per request. req.actor = { subject, source }.
    const USR = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
    function reminderActor(req, res, next) {
        const p = req.principal;
        if (p.kind === 'user') {
            if (!person(req, res)) return undefined;
            req.actor = { subject: p.subject, source: null };
            return next();
        }
        if (p.kind === 'app') {
            const caps = Array.isArray(p.claims && p.claims.cap) ? p.claims.cap : String((p.claims && p.claims.cap) || '').split(/[\s,]+/);
            if (!String(p.requester || '').startsWith('service:')) return refuse(res, 403, 'today.person_required', 'Only a first-party service may set a person\'s reminders, for that person.');
            if (!caps.includes('today.reminder.write')) return refuse(res, 403, 'capability.denied', 'This service does not hold today.reminder.write.');
            const named = String(req.get('x-ov-subject') || '');
            if (!USR.test(named)) return refuse(res, 400, 'today.subject_required', 'Name the person with X-OV-Subject: usr_…');
            req.actor = { subject: named, source: String(p.requester).slice('service:'.length).replace(/[^a-z0-9-]/g, '').slice(0, 30) || null };
            return next();
        }
        return refuse(res, 401, 'today.sign_in_required', 'Sign in at openvibe.today, or send a person\'s Network token as a Bearer.');
    }

    function jsonError(res, out) {
        return res.status(out.status || 400).json({ code: out.code || 'today.invalid', ...(out.field ? { field: out.field } : {}), message: out.message || 'invalid request' });
    }

    /** A query bound: an ISO time, or a date (read as UTC midnight) for convenience in a URL. */
    function queryTime(v) {
        const d = parseTime(v);
        if (d) return d;
        if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
            const x = new Date(`${v}T00:00:00Z`);
            return Number.isNaN(x.getTime()) ? null : x;
        }
        return null;
    }

    r.get('/ping', (_req, res) => res.json({ ok: true, service: config.service }));

    // ── Public reads ────────────────────────────────────────
    r.get('/events', async (req, res) => {
        const now = s.now();
        let from = new Date(now - 2 * 60 * 60_000);
        if (req.query.from != null && req.query.from !== '') {
            const d = queryTime(req.query.from);
            if (!d) return invalid(res, 'from', 'from must be an ISO time');
            from = d;
        }
        let to = new Date(now + 60 * 24 * 60 * 60_000);
        if (req.query.to != null && req.query.to !== '') {
            const d = queryTime(req.query.to);
            if (!d) return invalid(res, 'to', 'to must be an ISO time');
            to = d;
        }
        if (from.getTime() > to.getTime()) return invalid(res, 'from', 'from must not be later than to');
        const channel = typeof req.query.channel === 'string' && req.query.channel.trim() ? req.query.channel.trim().replace(/^@/, '').slice(0, 64) : null;
        const limit = req.query.limit == null || req.query.limit === '' ? 50 : Number.parseInt(req.query.limit, 10);
        if (!Number.isFinite(limit) || limit < 1) return invalid(res, 'limit', 'limit must be from 1 to 100');
        const query = { channel, from: from.toISOString(), to: to.toISOString(), limit };
        const page = (rows) => ({ from: query.from, to: query.to, count: rows.length, events: rows });
        res.set('Cache-Control', 'public, max-age=60');
        // HEAD shows no event: no proof.
        if (req.method === 'HEAD') return res.json(page(await events.listPublic({ ...query, witness: false })));
        // A GET records proof for exactly the rows it returns, in the same statement that reads them. Any
        // validator (strong, weak, a list or "*", which HEAD hands out without a body) can make the answer a
        // bodyless 304, so the decision is made inside the transaction and a 304 rolls the proof back: only an
        // actual 200 body is evidence of publication, and it is sent only after that proof commits.
        let payload = null;
        try {
            await s.tx(async () => {
                payload = JSON.stringify(page(await events.listPublic({ ...query, witness: true })));
                const etagFn = req.app && req.app.get('etag fn');
                if (etagFn) res.set('ETag', etagFn(payload, 'utf8'));
                if (req.fresh) throw NOT_MODIFIED;
            });
        } catch (err) {
            if (err !== NOT_MODIFIED) throw err;
            return res.status(304).end();
        }
        return res.type('json').send(payload);
    });

    r.get('/events/:id', async (req, res) => {
        const id = String(req.params.id || '');
        const p = req.principal;
        const absent = () => refuse(res, 404, 'today.not_found', 'No such event.');
        if (req.query.feed_status === '1') {
            res.set('Cache-Control', 'private, no-store').vary('Authorization');
            // Same signed principal middleware as the rest of the API; no cookie, delegated
            // person or other service can request the Network-owned reconciliation status.
            if (p.kind === 'app' && p.requester === 'service:network' && p.claims?.actor_type === 'service'
                && p.claims.project_id == null && p.claims.person == null
                && Array.isArray(p.claims.cap) && p.claims.cap.includes('today.feed.reconcile')) {
                // legacy_at: the time on Network's card (or its kept position) for an ID its older reader showed
                // before Today recorded proof. Only an exact ISO instant is considered; anything else is ignored.
                const legacyAt = typeof req.query.legacy_at === 'string' && LEGACY_AT.test(req.query.legacy_at)
                    ? req.query.legacy_at : null;
                const row = await events.forFeedReconciliation(id, { legacyAt });
                if (!row) return absent();
                // Internal reconciliation values are never cached or conditionally served.
                return res.type('json').end(JSON.stringify(row.event ? events.wire(row.event) : row));
            }
        }
        const subject = p.kind === 'user' ? p.subject : null;
        const row = await events.byIdForViewer(id, subject, { follows: subject ? follows.viewerFollows(subject, p.token) : null });
        if (!row || (row.status === 'cancelled' && row.owner_subject !== subject)) return absent();
        if (row.visibility === 'public' && row.status !== 'cancelled' && req.query.feed_status !== '1') {
            res.set('Cache-Control', 'public, max-age=60');
        }
        return res.json(events.wire(row));
    });

    // ── Writes ──────────────────────────────────────────────
    r.post('/events', requirePerson, async (req, res) => {
        const p = req.principal;
        const key = req.get('Idempotency-Key');
        if (key != null && key.length > 100) return invalid(res, 'idempotency_key', 'Idempotency-Key must be at most 100 characters');
        const out = await events.create({ subject: p.subject, username: p.username, body: req.body || {}, idempotencyKey: key || null, now: s.now() });
        if (!out.ok) return jsonError(res, out);
        res.set('Location', `/api/v1/events/${out.event.id}`);
        return res.status(out.replayed ? 200 : 201).json(out.event);
    });

    r.patch('/events/:id', requirePerson, async (req, res) => {
        const out = await events.patch({ id: String(req.params.id || ''), subject: req.principal.subject, body: req.body || {}, now: s.now() });
        if (!out.ok) return jsonError(res, out);
        return res.json(out.event);
    });

    r.delete('/events/:id', requirePerson, async (req, res) => {
        const out = await events.cancel({ id: String(req.params.id || ''), subject: req.principal.subject });
        if (!out.ok) return jsonError(res, out);
        return res.json(out.event);
    });

    // ── Reminders ───────────────────────────────────────────
    r.post('/events/:id/remind', requirePerson, async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const p = req.principal;
        const out = await events.remind({ subject: p.subject, id: String(req.params.id || ''), minutesBefore: b.minutes_before, now: s.now(), follows: follows.viewerFollows(p.subject, p.token) });
        if (!out.ok) return jsonError(res, out);
        return res.json({ event_id: out.reminder.event_id, remind_at: out.reminder.remind_at, minutes_before: out.reminder.minutes_before });
    });

    r.delete('/events/:id/remind', requirePerson, async (req, res) => {
        const out = await events.unremind({ subject: req.principal.subject, id: String(req.params.id || '') });
        return res.json(out);
    });

    r.get('/me/reminders', requirePerson, async (req, res) => {
        const p = req.principal;
        res.json({ reminders: await events.listReminders(p.subject, { follows: follows.viewerFollows(p.subject, p.token) }) });
    });

    // ── A person's own reminders (plan L48, R1) ────────────
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    r.post('/reminders/parse', reminderActor, (req, res) => {
        const b = body(req);
        const out = mine.preview({ text: b.text, tz: b.tz });
        return out.error ? res.status(422).json({ error: out.error }) : res.json(out);
    });
    r.get('/reminders', reminderActor, async (req, res) => {
        res.set('Cache-Control', 'private, no-store').json({ reminders: await mine.list(req.actor.subject) });
    });
    r.post('/reminders', reminderActor, async (req, res) => {
        const b = body(req);
        const out = await mine.create(req.actor.subject, { text: b.text, tz: b.tz, url: b.url, source: b.source || req.actor.source || 'today' });
        return out.error ? res.status(422).json({ error: out.error }) : res.status(201).json(out);
    });
    r.post('/reminders/:id/done', reminderActor, async (req, res) => {
        const out = await mine.done(req.actor.subject, String(req.params.id));
        return out ? res.json(out) : res.status(404).json({ error: 'No such reminder' });
    });
    r.post('/reminders/:id/snooze', reminderActor, async (req, res) => {
        const out = await mine.snooze(req.actor.subject, String(req.params.id), body(req).minutes);
        return out ? res.json(out) : res.status(404).json({ error: 'No such reminder' });
    });
    r.delete('/reminders/:id', reminderActor, async (req, res) => {
        return (await mine.remove(req.actor.subject, String(req.params.id))) ? res.status(204).end() : res.status(404).json({ error: 'No such reminder' });
    });

    // The person's agenda: the person, or a first-party service holding today.agenda.read that names the person with
    // X-OV-Subject (Vibe's "plan my day", plan L48 V3; contracts 0.280.0). Read-only, one person per request.
    function agendaActor(req, res, next) {
        const p = req.principal;
        if (p.kind === 'user') {
            if (!person(req, res)) return undefined;
            req.actor = { subject: p.subject, token: p.token };
            return next();
        }
        if (p.kind === 'app') {
            const caps = Array.isArray(p.claims && p.claims.cap) ? p.claims.cap : String((p.claims && p.claims.cap) || '').split(/[\s,]+/);
            if (!String(p.requester || '').startsWith('service:')) return refuse(res, 403, 'today.person_required', 'Only a first-party service may read a person\'s agenda, for that person.');
            if (!caps.includes('today.agenda.read')) return refuse(res, 403, 'capability.denied', 'This service does not hold today.agenda.read.');
            const named = String(req.get('x-ov-subject') || '');
            if (!USR.test(named)) return refuse(res, 400, 'today.subject_required', 'Name the person with X-OV-Subject: usr_…');
            req.actor = { subject: named, token: null };
            return next();
        }
        return person(req, res) ? next() : undefined;
    }
    r.get('/me/agenda', agendaActor, async (req, res) => {
        const raw = req.query.days == null || req.query.days === '' ? 14 : Number.parseInt(req.query.days, 10);
        if (!Number.isFinite(raw) || raw < 1 || raw > 60) return invalid(res, 'days', 'days must be a whole number from 1 to 60');
        const out = await agenda.forSubject({ subject: req.actor.subject, token: req.actor.token, days: raw, now: s.now() });
        res.set('Cache-Control', 'no-store');
        return res.json(out);
    });

    r.get('/me/feed', requirePerson, async (req, res) => {
        // Warm the follow cache with the person's own token so their token feed can include followed channels
        // while this process still knows them; a failure is the agenda's follows_unavailable, not this route's.
        if (req.principal.token) await follows.forSubject(req.principal.subject, req.principal.token).catch(() => {});
        const token = await feeds.getOrCreate(req.principal.subject);
        res.set('Cache-Control', 'no-store');
        return res.json({ url: feeds.url(config, token) });
    });

    r.post('/me/feed/rotate', requirePerson, async (req, res) => {
        if (req.principal.token) await follows.forSubject(req.principal.subject, req.principal.token).catch(() => {});
        const token = await feeds.rotate(req.principal.subject);
        return res.json({ url: feeds.url(config, token) });
    });

    r.get('/me/brief', requirePerson, async (req, res) => {
        const tz = typeof req.query.tz === 'string' && req.query.tz ? req.query.tz : 'UTC';
        if (!isIanaZone(tz)) return invalid(res, 'tz', 'tz must be a valid IANA time zone');
        const out = await brief.getOrBuild(req.principal.subject, { now: s.now(), tz, token: req.principal.token });
        return res.json(out);
    });

    return r;
}

module.exports = { createApi };
