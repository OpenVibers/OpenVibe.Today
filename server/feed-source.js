'use strict';

/**
 * Today's public feed source (plan 10c, feed coverage v2): GET /api/v1/feed/public, shaped like
 * openvibe-shared/feed-source so OpenVibe.Network's site-feeds poller reads Today the same way it reads every
 * other open site.
 *
 * It publishes only upcoming public, non-cancelled events in the same 60-day window as Today's public events
 * API and Network's older Today reader: visibility = 'public', status <> 'cancelled', starts_at > now, and
 * starts_at <= now + 60 days. The row query selects only the fields the cards need; private schedules, reminders,
 * follows and feed tokens are never read or returned. A public event's owner subject is carried as the feed
 * actor when it is a user subject so Network keeps the legacy card's attribution and can exclude test accounts
 * immediately in either reader order.
 *
 * Each card keeps the older Today reader's shape and words so Network's site-feeds id matches its existing
 * today/event row: title "Coming up: <plain title>", text "Starts <YYYY-MM-DD HH:MM> UTC · <plain description>"
 * and at = valid created_at (falling back to updated_at), not starts_at, and the canonical /e/:id page URL.
 * Markup, control characters and runs of whitespace are cleaned from the text and bounded (140/220 characters);
 * malformed rows (bad id, blank title, bad or out-of-window dates, no usable at) are skipped, never fatal.
 *
 * Withdrawals and aging: every event actually served in a 200 body is recorded in the internal
 * `today_feed_publications` table (event id only, never content); HEAD and 304 answers record nothing. A later
 * response includes `withdrawn: [{ type: 'event', id }]` for each
 * previously-served event that became followers-only, cancelled or deleted — at every position (oldest, newest,
 * last item, empty feed, beyond the page limit and across 304 refreshes). Events that merely age out because
 * they started remain public history and are never withdrawn. A previously-served event moved beyond the
 * 60-day window is instead withdrawn until it returns. A withdrawal is named for WITHDRAWN_KEEP_DAYS (30) from the
 * first 200 body that names it (`withdrawn_at`), then left out, so the list and the query stay bounded; the receipt
 * itself is kept for reconciliation. Serving the event publicly again clears that time, so a later withdrawal is
 * named for the full period again. Receipts from before `withdrawn_at` existed stay listed until a body names them.
 * Withdrawal always wins
 * over `items` and `restored` before serialization and the ETag is computed. A withdrawn event made public and
 * upcoming again returns inside `items` at its original position/timestamp when inside the page, or as a full
 * item in `restored` with its original `at` when below the page limit so Network can restore it at the original
 * position. Terminal reasons belong only to the authenticated reconciliation lookup.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');

const SITE = 'today';
const SITE_NAME = 'Today';
const ORIGIN = 'https://openvibe.today';
const PATH = FEED_PATH;
const MAX_LIMIT = 100;
const WINDOW_DAYS = 60;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60_000;
const WITHDRAWN_KEEP_DAYS = 30;
const WITHDRAWN_KEEP_MS = WITHDRAWN_KEEP_DAYS * 24 * 60 * 60_000;
const TITLE_MAX = 140;
const DESCRIPTION_MAX = 220;
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const CURRENT_SQL = `SELECT id, owner_subject, title, description, starts_at, created_at, updated_at
    FROM today_events
    WHERE visibility = 'public' AND status <> 'cancelled'
      AND starts_at > $1::timestamptz AND starts_at <= $2::timestamptz
    ORDER BY created_at DESC, id DESC
    LIMIT $3`;
// Only witnessed public cards can be withdrawn or restored. 0007's old seed rows
// are deliberately unverified; pre-upgrade Network cards use its own known-ID reconciliation.
// A withdrawal first named before $4 (now - 30 days) is no longer listed.
const WITHDRAWN_SQL = `SELECT p.source_id
    FROM today_feed_publications p
    LEFT JOIN today_events e ON e.id = p.source_id
    WHERE p.publicly_served AND (p.withdrawn_at IS NULL OR p.withdrawn_at > $4::timestamptz)
      AND (e.id IS NULL OR e.status = 'cancelled'
       OR e.visibility <> 'public' OR e.starts_at > $2::timestamptz)`;
const RESTORED_SQL = `SELECT e.id, e.owner_subject, e.title, e.description, e.starts_at, e.created_at, e.updated_at
    FROM today_feed_publications p
    JOIN today_events e ON e.id = p.source_id
    WHERE p.publicly_served AND p.withdrawn
      AND e.visibility = 'public' AND e.status <> 'cancelled'
      AND e.starts_at > $1::timestamptz AND e.starts_at <= $2::timestamptz`;
// One database snapshot gives the chosen page, restorations and tombstones the same visibility.
const SNAPSHOT_SQL = `WITH upcoming AS (${CURRENT_SQL}),
    retired AS (${WITHDRAWN_SQL}), republished AS (${RESTORED_SQL})
    SELECT
        COALESCE((SELECT jsonb_agg(u ORDER BY u.created_at DESC, u.id DESC) FROM upcoming u), '[]'::jsonb) AS items,
        COALESCE((SELECT jsonb_agg(r.source_id ORDER BY r.source_id) FROM retired r), '[]'::jsonb) AS withdrawn,
        COALESCE((SELECT jsonb_agg(r ORDER BY r.created_at DESC, r.id DESC) FROM republished r), '[]'::jsonb) AS restored`;
// The first body that names a withdrawal starts its period; later bodies keep that time.
const MARK_WITHDRAWN_SQL = `UPDATE today_feed_publications SET withdrawn = true, withdrawn_at = COALESCE(withdrawn_at, $2::timestamptz)
    WHERE publicly_served AND (NOT withdrawn OR withdrawn_at IS NULL) AND source_id = ANY($1::text[])`;
// An event public again (in or past the window's start) is no longer withdrawn: a later withdrawal starts a new period.
const CLEAR_WITHDRAWN_AT_SQL = `UPDATE today_feed_publications p SET withdrawn_at = NULL
    FROM today_events e
    WHERE p.withdrawn_at IS NOT NULL AND e.id = p.source_id
      AND e.visibility = 'public' AND e.status <> 'cancelled' AND e.starts_at <= $1::timestamptz`;

/** Plain words for a feed card: no markup, no control characters, one line, trimmed and bounded. */
function cleanText(value, max) {
    return String(value == null ? '' : value)
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
        .trim();
}

const timeOf = (value) => {
    if (value == null || value === '') return NaN;
    const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
    return Number.isFinite(ms) ? ms : NaN;
};

/** "Starts 2026-12-20 14:00 UTC", the same label Network's older Today reader wrote on each card. */
function whenLabel(startsMs) {
    return `Starts ${new Date(startsMs).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

function clampLimit(limit) {
    const n = Number.parseInt(String(limit == null ? '' : limit), 10);
    return Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, n)) : 50;
}

function sortItems(items) {
    items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return items;
}

/** Rows from today_events (or a test stand-in) → feed-source items, in input order. */
function feedItems(rows, { now = Date.now() } = {}) {
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== 'object') continue;
        if (row.visibility != null && row.visibility !== 'public') continue;
        if (row.status === 'cancelled') continue;
        const id = typeof row.id === 'string' ? row.id : '';
        if (!ID_RE.test(id)) continue;
        const title = cleanText(row.title, TITLE_MAX);
        if (!title) continue;
        const startsMs = timeOf(row.starts_at);
        if (!Number.isFinite(startsMs) || startsMs <= nowMs || startsMs > nowMs + WINDOW_MS) continue;
        const createdMs = timeOf(row.created_at);
        const occurredMs = Number.isFinite(createdMs) ? createdMs : timeOf(row.updated_at);
        if (!Number.isFinite(occurredMs)) continue;
        const description = cleanText(row.description, DESCRIPTION_MAX);
        const item = {
            id,
            type: 'event',
            kind: 'event',
            title: `Coming up: ${title}`,
            text: [whenLabel(startsMs), description].filter(Boolean).join(' · '),
            url: `${ORIGIN}/e/${encodeURIComponent(id)}`,
            at: new Date(occurredMs).toISOString(),
            starts_at: new Date(startsMs).toISOString(),
        };
        // Public event owner as attribution (same subject the legacy reader uses); non-user system owners have none.
        const owner = SUBJECT_RE.test(String(row.owner_subject || '')) ? String(row.owner_subject) : null;
        if (owner) item.actor = { subject: owner };
        out.push(item);
    }
    return out;
}

/**
 * Record events served by Today's legacy public events API (GET /api/v1/events, used by Network's older Today
 * reader) in the same internal publication receipt, so a legacy-only event that later becomes followers-only,
 * cancelled or deleted is explicitly withdrawn by the feed source. Only valid event ids are stored.
 */
async function recordServed(db, ids) {
    if (!db || typeof db.query !== 'function') return 0;
    const valid = [...new Set((Array.isArray(ids) ? ids : [])
        .map((v) => (typeof v === 'string' ? v : (v && typeof v === 'object' ? v.id : '')))
        .filter((id) => typeof id === 'string' && ID_RE.test(id)))];
    if (!valid.length) return 0;
    await db.query(
        `INSERT INTO today_feed_publications (source_id, publicly_served)
         SELECT unnest($1::text[]), true
         ON CONFLICT (source_id) DO UPDATE SET publicly_served = true, withdrawn = false
         WHERE NOT today_feed_publications.publicly_served`,
        [valid],
    );
    return valid.length;
}

/**
 * If-None-Match against this response's ETag: "*", or any listed strong or weak (W/) validator with the same
 * opaque tag. A superset of Express's own freshness test, so a 200 decided here is never turned into a 304.
 */
function validatorMatches(header, tag) {
    const raw = String(header || '').trim();
    if (!raw) return false;
    if (raw === '*') return true;
    const want = String(tag).replace(/^W\//, '');
    return raw.split(',').some((v) => v.trim().replace(/^W\//, '') === want);
}

/**
 * Build Today's feed handler and its list({ limit }):
 *   list() → newest public upcoming events by created_at (then id), at most 1..100 rows
 *   handler → CORS *, cache 60 s, ETag/304, 503 feed.unavailable, plus explicit withdrawals and restorations
 */
function createTodayFeed({ s, log = console, now } = {}) {
    const clock = typeof now === 'function' ? now : (() => s.now());
    const db = s.db;
    const clockMs = () => {
        const t = Number(clock());
        return Number.isFinite(t) ? t : Date.now();
    };

    async function list({ limit = 50 } = {}) {
        const asked = clampLimit(limit);
        const at = clockMs();
        const nowIso = new Date(at).toISOString();
        const untilIso = new Date(at + WINDOW_MS).toISOString();
        const rows = await db.many(CURRENT_SQL, [nowIso, untilIso, asked]);
        return feedItems(rows, { now: at });
    }

    /**
     * Current public items + explicit withdrawals + restored outside-page republished events. Read, tracking
     * and withdrawal query run in one transaction; withdrawal wins over items/restored before serialization.
     *
     * accept(out), when given, runs inside the same transaction before anything is recorded and returns the
     * exact public body about to be sent as a 200 ({ itemIds, withdrawnIds }), or null when no body goes out
     * (HEAD, 304). Proof is written only for that body, and the body is sent only after the proof commits.
     */
    async function serve({ limit = 50, witness = true, accept = null } = {}) {
        if (typeof db.tx !== 'function' || typeof db.query !== 'function') {
            throw new TypeError('createTodayFeed.serve: db.tx and db.query are required');
        }
        const asked = clampLimit(limit);
        const at = clockMs();
        const nowIso = new Date(at).toISOString();
        const untilIso = new Date(at + WINDOW_MS).toISOString();
        return await db.tx(async () => {
            const keepIso = new Date(at - WITHDRAWN_KEEP_MS).toISOString();
            const snapshot = await db.maybe(SNAPSHOT_SQL, [nowIso, untilIso, asked, keepIso]);
            if (!snapshot) throw new Error('public feed snapshot missing');
            const withdrawn = (Array.isArray(snapshot?.withdrawn) ? snapshot.withdrawn : [])
                .filter((id) => typeof id === 'string' && ID_RE.test(id))
                .sort((a, b) => a.localeCompare(b))
                .map((id) => ({ id, type: 'event' }));
            const wkeys = new Set(withdrawn.map((r) => r.id));
            const items = feedItems(snapshot?.items, { now: at }).filter((it) => !wkeys.has(it.id));
            const served = new Set(items.map((it) => it.id));
            const restored = feedItems(snapshot?.restored, { now: at })
                .filter((it) => !served.has(it.id) && !wkeys.has(it.id));
            const out = { items, withdrawn, restored: sortItems(restored) };
            let sent = { itemIds: [...served], withdrawnIds: [...wkeys] };
            if (typeof accept === 'function') sent = accept(out) || null;
            if (witness && sent) {
                const retired = (Array.isArray(sent.withdrawnIds) ? sent.withdrawnIds : []).filter((id) => wkeys.has(id));
                if (retired.length) await db.query(MARK_WITHDRAWN_SQL, [retired, nowIso]);
                await db.query(CLEAR_WITHDRAWN_AT_SQL, [untilIso]);
                // Record only cards in the public body actually sent, never preliminary
                // candidates, HEAD metadata or a 304. Previously verified restorations stay durable.
                await recordServed(db, (Array.isArray(sent.itemIds) ? sent.itemIds : []).filter((id) => served.has(id)));
            }
            return out;
        });
    }

    /** The public body and its ETag for one serve() result; withdrawal wins over items and restored. */
    function render(out, limit) {
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
            if (!w || w.type !== 'event' || !ID_RE.test(String(w.id || ''))) continue;
            const id = String(w.id);
            if (wseen.has(id)) continue;
            wseen.add(id);
            withdrawn.push({ id, type: 'event' });
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin: ORIGIN });
            if (!it) continue;
            if (wseen.has(it.id) || seen.has(it.id)) continue;
            const startsMs = x && x.starts_at != null ? Date.parse(String(x.starts_at)) : NaN;
            if (Number.isFinite(startsMs)) it.starts_at = new Date(startsMs).toISOString();
            seen.add(it.id);
            items.push(it);
            if (items.length >= limit) break;
        }
        sortItems(items);
        const restored = [];
        const rseen = new Set();
        for (const x of Array.isArray(out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin: ORIGIN });
            if (!it) continue;
            if (wseen.has(it.id) || seen.has(it.id) || rseen.has(it.id)) continue;
            const startsMs = x && x.starts_at != null ? Date.parse(String(x.starts_at)) : NaN;
            if (Number.isFinite(startsMs)) it.starts_at = new Date(startsMs).toISOString();
            rseen.add(it.id);
            restored.push(it);
        }
        sortItems(restored);
        const body = JSON.stringify({ site: SITE, site_name: SITE_NAME, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        return { body, tag, itemIds: items.map((it) => it.id), withdrawnIds: withdrawn.map((w) => w.id) };
    }

    async function handler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        const head = String(req.method || 'GET').toUpperCase() === 'HEAD';
        const validators = (req.get && req.get('if-none-match')) || '';
        let page = null;
        try {
            // A validator proves nothing about publication: HEAD hands out the same ETag with no body. Only a
            // 200 that carries the body records proof, and only for the items inside that body.
            await serve({ limit, witness: !head, accept: (out) => {
                page = render(out, limit);
                page.notModified = validatorMatches(validators, page.tag);
                return head || page.notModified ? null : page;
            } });
            if (!page) throw new Error('public feed page missing');
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${SITE}: ${err && err.message}`);
            res.set({ 'Cache-Control': 'no-store' });
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        res.set({ 'Cache-Control': 'public, max-age=60', ETag: page.tag });
        if (page.notModified) return res.status(304).end();
        return res.status(200).send(`${page.body.slice(0, -1)},"generated_at":"${new Date(clockMs()).toISOString()}"}`);
    }

    return { handler, list, serve, path: PATH };
}

module.exports = {
    createTodayFeed, feedItems, recordServed, validatorMatches, cleanText, whenLabel, clampLimit,
    SITE, SITE_NAME, ORIGIN, FEED_PATH, PATH, MAX_LIMIT, WINDOW_DAYS, WITHDRAWN_KEEP_DAYS, TITLE_MAX, DESCRIPTION_MAX,
};
