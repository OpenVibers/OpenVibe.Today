'use strict';

/**
 * Today's public feed source (plan 10c, feed coverage v2): GET /api/v1/feed/public, served through
 * openvibe-shared/feed-source so OpenVibe.Network's site-feeds poller reads Today the same way it reads every
 * other open site.
 *
 * It publishes only upcoming public, non-cancelled events in the same 60-day window as Today's public events
 * API and Network's older Today reader: visibility = 'public', status <> 'cancelled', starts_at > now, and
 * starts_at <= now + 60 days. The row query selects only the fields the cards need, so owner subjects, private
 * schedules, reminders, follows and feed tokens are never read or returned; no actor is attached.
 *
 * Each card keeps the older Today reader's shape and words so Network's site-feeds id matches its existing
 * today/event row: title "Coming up: <plain title>", text "Starts <YYYY-MM-DD HH:MM> UTC · <plain description>"
 * and at = valid created_at (falling back to updated_at), not starts_at, and the canonical /e/:id page URL.
 * Markup, control characters and runs of whitespace are cleaned from the text and bounded (140/220 characters);
 * malformed rows (bad id, blank title, bad or out-of-window dates, no usable at) are skipped, never fatal.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');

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
        out.push({
            id,
            type: 'event',
            kind: 'event',
            title: `Coming up: ${title}`,
            text: [whenLabel(startsMs), description].filter(Boolean).join(' · '),
            url: `${ORIGIN}/e/${encodeURIComponent(id)}`,
            at: new Date(occurredMs).toISOString(),
        });
    }
    return out;
}

/**
 * Build Today's feed handler and its list({ limit }):
 *   list() → newest public upcoming events by created_at (then id), at most 1..100 rows
 *   handler → the openvibe-shared/feed-source Express route (CORS *, cache 60 s, ETag/304, 503 feed.unavailable)
 */
function createTodayFeed({ s, log = console, now } = {}) {
    const clock = typeof now === 'function' ? now : (() => s.now());
    const db = s.db;

    async function list({ limit = 50 } = {}) {
        const asked = clampLimit(limit);
        const nowMs = Number(clock());
        const at = Number.isFinite(nowMs) ? nowMs : Date.now();
        const nowIso = new Date(at).toISOString();
        const untilIso = new Date(at + WINDOW_MS).toISOString();
        const rows = await db.many(
            `SELECT id, title, description, starts_at, created_at, updated_at
             FROM today_events
             WHERE visibility = 'public' AND status <> 'cancelled'
               AND starts_at > $1::timestamptz AND starts_at <= $2::timestamptz
             ORDER BY created_at DESC, id DESC
             LIMIT $3`,
            [nowIso, untilIso, asked],
        );
        return feedItems(rows, { now: at });
    }

    const handler = createFeedSource({
        site: SITE, siteName: SITE_NAME, origin: ORIGIN, list,
        now: () => {
            const t = Number(clock());
            return Number.isFinite(t) ? t : Date.now();
        },
        log,
    });
    return { handler, list, path: PATH };
}

module.exports = {
    createTodayFeed, feedItems, cleanText, whenLabel, clampLimit,
    SITE, SITE_NAME, ORIGIN, FEED_PATH, PATH, MAX_LIMIT, WINDOW_DAYS, TITLE_MAX, DESCRIPTION_MAX,
};
