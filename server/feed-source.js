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
 * Withdrawals and aging: every event actually served is recorded in the internal `today_feed_publications`
 * table (event id only, never content). A later response includes `withdrawn: [{ type: 'event', id }]` for each
 * previously-served event that became followers-only, cancelled or deleted — at every position (oldest, newest,
 * last item, empty feed, beyond the page limit and across 304 refreshes). Events that merely age out because
 * they started or left the 60-day window remain public history and are never withdrawn. Withdrawal always wins
 * over `items` and `restored` before serialization and the ETag is computed. A withdrawn event made public and
 * upcoming again returns inside `items` at its original position/timestamp when inside the page, or as a full
 * item in `restored` with its original `at` when below the page limit so Network can restore it at the original
 * position.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { decodePayload } = require('./http/principal');

const SITE = 'today';
const SITE_NAME = 'Today';
const ORIGIN = 'https://openvibe.today';
const PATH = FEED_PATH;
const MAX_LIMIT = 100;
const WINDOW_DAYS = 60;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60_000;
const TITLE_MAX = 140;
const DESCRIPTION_MAX = 220;
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// Terminal withdrawal status (cancelled or erased) is only for OpenVibe.Network's reconciler, never anonymous readers.
const FEED_RECONCILE_CAP = 'today.feed.reconcile';

const CURRENT_SQL = `SELECT id, owner_subject, title, description, starts_at, created_at, updated_at
    FROM today_events
    WHERE visibility = 'public' AND status <> 'cancelled'
      AND starts_at > $1::timestamptz AND starts_at <= $2::timestamptz
    ORDER BY created_at DESC, id DESC
    LIMIT $3`;
// A tracked event is stale and must be withdrawn when it disappeared, became followers-only/cancelled, or was
// rescheduled beyond the 60-day upcoming window (its old card has a wrong start). A still-public event that merely
// started (starts_at <= window end, including the past) is aging history and keeps its card.
const MARK_WITHDRAWN_SQL = `UPDATE today_feed_publications p
    SET withdrawn = true
    WHERE p.withdrawn = false
      AND NOT EXISTS (
        SELECT 1 FROM today_events e
        WHERE e.id = p.source_id AND e.visibility = 'public' AND e.status <> 'cancelled'
          AND e.starts_at <= $1::timestamptz
      )`;
const WITHDRAWN_SQL = `SELECT p.source_id,
           (e.id IS NULL OR e.status = 'cancelled') AS permanent
    FROM today_feed_publications p
    LEFT JOIN today_events e ON e.id = p.source_id
    WHERE e.id IS NULL
       OR e.status = 'cancelled'
       OR e.visibility <> 'public'
       OR e.starts_at > $1::timestamptz
    ORDER BY p.source_id ASC`;
const RESTORED_SQL = `SELECT e.id, e.owner_subject, e.title, e.description, e.starts_at, e.created_at, e.updated_at
    FROM today_feed_publications p
    JOIN today_events e ON e.id = p.source_id
    WHERE p.withdrawn = true
      AND e.visibility = 'public' AND e.status <> 'cancelled'
      AND e.starts_at > $1::timestamptz AND e.starts_at <= $2::timestamptz
    ORDER BY e.created_at DESC, e.id DESC`;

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
        `INSERT INTO today_feed_publications (source_id)
         SELECT unnest($1::text[]) ON CONFLICT (source_id) DO NOTHING`,
        [valid],
    );
    return valid.length;
}

/**
 * Build Today's feed handler and its list({ limit }):
 *   list() → newest public upcoming events by created_at (then id), at most 1..100 rows
 *   handler → CORS *, cache 60 s, ETag/304, 503 feed.unavailable, plus explicit withdrawals and restorations
 */
function createTodayFeed({ s, log = console, now, principal = null } = {}) {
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
     */
    async function serve({ limit = 50, includeTerminal = false } = {}) {
        if (typeof db.tx !== 'function' || typeof db.query !== 'function') {
            throw new TypeError('createTodayFeed.serve: db.tx and db.query are required');
        }
        const asked = clampLimit(limit);
        const at = clockMs();
        const nowIso = new Date(at).toISOString();
        const untilIso = new Date(at + WINDOW_MS).toISOString();
        return await db.tx(async () => {
            const rows = await db.many(CURRENT_SQL, [nowIso, untilIso, asked]);
            const page = feedItems(rows, { now: at });
            const candidateIds = [...new Set(page.map((it) => it.id))];
            // Record every current page candidate BEFORE the withdrawal check: a first read of an event that becomes
            // followers-only/cancelled between the page read and the check is then explicitly withdrawn (and
            // filtered from items), rather than leaking into items and only being noticed on a later poll. Rows
            // never served on a page get no receipt here; pre-upgrade public rows are seeded by migration 0007.
            if (candidateIds.length) {
                await db.query(
                    `INSERT INTO today_feed_publications (source_id)
                     SELECT unnest($1::text[]) ON CONFLICT (source_id) DO NOTHING`,
                    [candidateIds],
                );
            }
            // Default withdrawn flags survive other readers' GETs; inside the page a restored row is in items,
            // outside the page it keeps arriving in restored at its original timestamp until every reader has it.
            const rrows = await db.many(RESTORED_SQL, [nowIso, untilIso]);
            // The final withdrawal pass runs after all item/restoration reads, so an event made private, cancelled,
            // deleted or rescheduled beyond the window during this read is named in withdrawn and filtered out of
            // both lists; still-public aging history stays.
            await db.query(MARK_WITHDRAWN_SQL, [untilIso]);
            const wrows = await db.many(WITHDRAWN_SQL, [untilIso]);
            const withdrawn = (Array.isArray(wrows) ? wrows : [])
                .filter((r) => r && typeof r === 'object' && r.source_id != null)
                .map((r) => {
                    const permanent = includeTerminal
                        && (r.permanent === true || r.permanent === 1 || r.permanent === '1' || r.permanent === 't' || r.permanent === 'true');
                    return { id: String(r.source_id), type: 'event', ...(permanent ? { permanent: true } : {}) };
                })
                .filter((r) => ID_RE.test(r.id))
                .sort((a, b) => a.id.localeCompare(b.id));
            const wkeys = new Set(withdrawn.map((r) => r.id));
            // Withdrawal wins over the page/restored lists before serialization and ETag.
            const items = page.filter((it) => !wkeys.has(it.id));
            const served = new Set(items.map((it) => it.id));
            const restored = feedItems(rrows, { now: at })
                .filter((it) => !served.has(it.id) && !wkeys.has(it.id));
            return { items, withdrawn, restored: sortItems(restored) };
        });
    }

    async function isReconcileService(req) {
        const header = String((req.headers && req.headers.authorization) || '');
        if (!header.startsWith('Bearer ') || !principal || typeof principal.resolve !== 'function') return false;
        const token = header.slice(7).trim();
        const payload = decodePayload(token);
        if (!payload || typeof payload.sub !== 'string' || !payload.sub.startsWith('svc:')) return false;
        let resolved;
        try { resolved = await principal.resolve(req); } catch { return false; }
        if (!resolved || resolved.error || !resolved.principal || resolved.principal.kind !== 'app') return false;
        const p = resolved.principal;
        if (!String(p.requester || '').startsWith('service:')) return false;
        const caps = Array.isArray(p.claims && p.claims.cap) ? p.claims.cap : String((p.claims && p.claims.cap) || '').split(/[\s,]+/);
        return caps.includes(FEED_RECONCILE_CAP);
    }

    async function handler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', Vary: 'Authorization' });
        const limit = clampLimit(req.query && req.query.limit);
        const serviceReconcile = await isReconcileService(req);
        let out;
        try {
            out = await serve({ limit, includeTerminal: serviceReconcile });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${SITE}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
            if (!w || w.type !== 'event' || !ID_RE.test(String(w.id || ''))) continue;
            const id = String(w.id);
            if (wseen.has(id)) continue;
            wseen.add(id);
            withdrawn.push({ id, type: 'event', ...(serviceReconcile && w.permanent === true ? { permanent: true } : {}) });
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
        res.set({
            'Cache-Control': serviceReconcile ? 'private, no-store' : 'public, max-age=60',
            ETag: tag,
        });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${new Date(clockMs()).toISOString()}"}`);
    }

    return { handler, list, serve, path: PATH };
}

module.exports = {
    createTodayFeed, feedItems, recordServed, cleanText, whenLabel, clampLimit, FEED_RECONCILE_CAP,
    SITE, SITE_NAME, ORIGIN, FEED_PATH, PATH, MAX_LIMIT, WINDOW_DAYS, TITLE_MAX, DESCRIPTION_MAX,
};
