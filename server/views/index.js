'use strict';
/**
 * The Today room's pages (plan 2026-10-28 §5.3, v1: the authority, schedules, Remind, ICS and the brief). Server-
 * rendered and whole without JavaScript: every action is a plain form or link. public/js/today.js adds the reader's
 * own time beside each event's, picks the device's time zone on the schedule form, and copies the feed URL.
 *
 *   home({ upcoming, now })                          the front door: the day's ring, what is coming, three scenes
 *   channel({ username, rows, now })                 a channel's schedule and its calendar
 *   event({ e, end, reminder, own, signedIn, path }) one event: when, Remind, Add to calendar, Watch, Cancel (owner)
 *   me({ name, agenda, reminders, feedUrl, now })    the person's agenda, reminders, calendars and private feed
 *   week({ name, week, problems, country, countries }) the person's week, day by day (server/week.js, plan L48 R3)
 *   brief({ out, name, tz })                         the day's brief
 *   schedule({ values, problem, picked })            the schedule form
 *   signIn({ title, text, next })                    a page that needs an account
 *   developers()                                     the API, the feeds and the topics
 *   notFound()
 * Each returns HTML for the page body; server/http/pages.js sends it through the layout.
 */
const kit = require('openvibe-shared/kit');
const sc = require('openvibe-shared/showcase');
const rooms = require('openvibe-shared/rooms');
const { esc } = require('../render/html');

const ROOM = rooms.get('today');
const DAY = 24 * 60 * 60_000;

/** Parts of an instant in a zone (UTC when the zone is unknown). */
function parts(iso, tz) {
    const d = new Date(iso);
    const f = (zone) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
        .formatToParts(d).map((p) => [p.type, p.value]));
    try { return f(tz || 'UTC'); } catch { return f('UTC'); }
}
const timeText = (p) => `${p.hour}:${p.minute} ${p.dayPeriod || ''}`.trim();
function dayKey(iso, tz) {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)); } catch { return String(iso).slice(0, 10); }
}
function dayLabel(iso, tz, now) {
    const k = dayKey(iso, tz);
    if (k === dayKey(new Date(now).toISOString(), tz)) return 'Today';
    if (k === dayKey(new Date(now + DAY).toISOString(), tz)) return 'Tomorrow';
    const p = parts(iso, tz);
    return `${p.weekday}, ${p.month} ${p.day}`;
}
/** "8:00 PM – 9:30 PM PDT" in the event's zone. */
function range(e, end) {
    const a = parts(e.starts_at, e.tz);
    const b = parts(end, e.tz);
    return `${timeText(a)} – ${timeText(b)} ${b.timeZoneName}`;
}
const statusPill = (st) => (st === 'live' ? '<span class="td-pill is-live">Live now</span>'
    : st === 'cancelled' ? '<span class="td-pill is-off">Cancelled</span>'
        : st === 'done' ? '<span class="td-pill is-done">Ended</span>' : '');

/** A date tile: MON / 28. */
function tile(iso, tz) {
    const p = parts(iso, tz);
    return `<span class="td-tile" aria-hidden="true"><span class="td-tile-m">${esc(p.month)}</span><span class="td-tile-d">${esc(p.day)}</span></span>`;
}

/** One event as a row in a list. */
function row(e, { now, showChannel = true } = {}) {
    const p = parts(e.starts_at, e.tz);
    const tags = [e.own ? '<span class="td-tag">Yours</span>' : '', e.reminded ? '<span class="td-tag is-remind">Reminder set</span>' : '', e.visibility === 'followers' ? '<span class="td-tag">Followers</span>' : ''].join('');
    return `<li class="td-ev td-ev-${esc(e.status)}">
<a class="td-ev-link" href="/e/${esc(e.id)}">
${tile(e.starts_at, e.tz)}
<span class="td-ev-body"><span class="td-ev-title">${esc(e.title)}</span>
<span class="td-ev-meta"><time datetime="${esc(e.starts_at)}" data-local="time">${esc(timeText(p))} ${esc(p.timeZoneName)}</time>${showChannel && e.channel ? `<span>@${esc(e.channel)}</span>` : ''}${e.kind === 'event' ? '<span>Event</span>' : ''}</span></span>
<span class="td-ev-end">${statusPill(e.status)}${tags}</span>
</a></li>`;
}

/** Events grouped by day (in each event's zone), soonest first. */
function days(rows, { now, empty, showChannel = true } = {}) {
    if (!rows.length) return `<div class="td-empty">${kit.icon('calendar')}<p>${esc(empty)}</p></div>`;
    const groups = [];
    for (const e of rows) {
        const label = dayLabel(e.starts_at, e.tz, now);
        const g = groups[groups.length - 1];
        if (g && g.label === label) g.rows.push(e); else groups.push({ label, rows: [e] });
    }
    return groups.map((g) => `<section class="td-day" aria-label="${esc(g.label)}"><h3 class="td-day-h">${esc(g.label)}</h3><ul class="td-evs">${g.rows.map((e) => row(e, { now, showChannel })).join('')}</ul></section>`).join('');
}

/** The day's ring: 24 hours, today's events as dots at their hour, and "now" as a hand. Drawn in UTC; today.js turns it
 * to the reader's own clock (the dots move to their local hours, the hand follows the time). */
function ring(rows, now) {
    const today = dayKey(new Date(now).toISOString(), 'UTC');
    const hourOf = (iso) => { const d = new Date(iso); return d.getUTCHours() + d.getUTCMinutes() / 60; };
    const dots = rows.filter((e) => e.status !== 'cancelled' && dayKey(e.starts_at, 'UTC') === today).slice(0, 12)
        .map((e, i) => `<i class="td-ring-dot${e.status === 'live' ? ' is-live' : ''}" data-at="${esc(e.starts_at)}" style="--a:${(hourOf(e.starts_at) / 24 * 360).toFixed(1)}deg;--i:${i}" title="${esc(e.title)}"></i>`);
    // A quiet day still shows the ring's shape: a few sample hours, marked as examples.
    const sample = dots.length ? '' : [9, 13.5, 19, 21].map((h, i) => `<i class="td-ring-dot is-sample" style="--a:${(h / 24 * 360).toFixed(1)}deg;--i:${i}"></i>`).join('');
    const ticks = Array.from({ length: 24 }, (_, h) => `<b class="td-ring-tick${h % 6 === 0 ? ' is-major' : ''}" style="--a:${h * 15}deg"></b>`).join('');
    const nowDeg = (hourOf(new Date(now).toISOString()) / 24 * 360).toFixed(1);
    return `<div class="td-ring" aria-hidden="true" data-ring style="--now:${nowDeg}deg">
<span class="td-ring-face"></span>${ticks}${dots.join('')}${sample}
<span class="td-ring-hand"></span><span class="td-ring-hub"></span>
<span class="td-ring-label td-ring-l0">00</span><span class="td-ring-label td-ring-l6">06</span><span class="td-ring-label td-ring-l12">12</span><span class="td-ring-label td-ring-l18">18</span>
</div>`;
}

/**
 * The week's public holidays, one line per holiday and day: its English name and the countries that keep it, the ones
 * most countries share first. The same for every visitor (the page is cached), so no country is guessed.
 */
function holidaysWeek(rows, now) {
    const groups = new Map();
    for (const e of rows) {
        const day = dayKey(e.starts_at, e.tz);
        // The dataset spells some names two ways ("All Saints' Day", "All Saints Day"): one line for both.
        const key = `${day}|${String(e.title).replace(/['\u2019]/g, '').toLowerCase()}`;
        const cc = String(e.source_id || '').split(':')[1] || '';
        const g = groups.get(key) || { day, title: e.title, at: e.starts_at, tz: e.tz, countries: [], id: e.id };
        if (cc && !g.countries.includes(cc)) g.countries.push(cc);
        groups.set(key, g);
    }
    if (!groups.size) return '';
    let names = null;
    const name = (cc) => { try { names = names || new Intl.DisplayNames(['en'], { type: 'region' }); return names.of(cc) || cc; } catch { return cc; } };
    const byDay = new Map();
    for (const g of groups.values()) { const list = byDay.get(g.day) || []; list.push(g); byDay.set(g.day, list); }
    const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 7);
    return `<section class="td-coming td-holidays" id="td-holidays" aria-labelledby="td-hol-h"><div class="td-head-row"><h2 id="td-hol-h">Upcoming holidays</h2><a class="td-more" href="https://date.nager.at" rel="noopener">From Nager.Date${kit.icon('chevron')}</a></div>
<ol class="td-hol-days">${days.map(([, list]) => `<li class="td-hol-day"><span class="td-hol-date">${esc(dayLabel(list[0].at, list[0].tz, now))}</span><ul>${list.sort((a, b) => b.countries.length - a.countries.length || a.title.localeCompare(b.title)).map((g) => {
        const all = g.countries.map(name).sort();
        const shown = all.length > 4 ? `${all.slice(0, 3).join(', ')} and ${all.length - 3} more` : all.join(', ');
        return `<li><a href="/e/${esc(g.id)}"><b>${esc(g.title)}</b><span title="${esc(all.join(', '))}">${esc(shown)}</span></a></li>`;
    }).join('')}</ul></li>`).join('')}</ol></section>`;
}


/** One live agent card: its last frame, the task and the current step (S7). Every value is text. */
function agentCard(a) {
    const step = a.current_step && a.current_step.title ? `<span class="td-agent-step">${esc(a.current_step.title)}</span>` : '';
    const viewers = a.viewers ? `<span class="td-agent-viewers">${esc(String(a.viewers))} watching</span>` : '';
    return `<li class="td-agent"><a class="td-agent-link" href="${esc(a.page_url || '#')}">
<span class="td-agent-media">${a.last_frame_url ? `<img src="${esc(a.last_frame_url)}" alt="" loading="lazy">` : '<span class="td-agent-noimg">No frame yet</span>'}<span class="td-agent-label">AI agent</span>${viewers}</span>
<span class="td-agent-body"><b class="td-agent-title">${esc(a.title || 'An AI agent stream')}</b>
${a.task && a.task.title ? `<span class="td-agent-task">${esc(a.task.title)}</span>` : ''}${step}</span></a></li>`;
}

/** The Agents live block: public live agent streams (followed first, then most watched), the next 24 hours of
 *  schedules, and — for the person signed in — the digest card of their own agents. Never mixed with people's streams. */
function agentsLive({ agents = null, schedules = null, digest = null, now = Date.now() } = {}) {
    const live = (agents && Array.isArray(agents.agents)) ? agents.agents : [];
    const planned = (schedules && Array.isArray(schedules.schedules)) ? schedules.schedules : [];
    const reports = (digest && Array.isArray(digest.reports)) ? digest.reports : [];
    if (!live.length && !planned.length && !reports.length) return '';
    const shown = live.slice(0, 3);
    const rest = live.slice(3);
    const cards = shown.length ? `<ul class="td-agents">${shown.map(agentCard).join('')}</ul>` : '';
    // The counted fold: never a silent cut, and it works without JavaScript.
    const more = rest.length ? `<details class="td-agent-fold"><summary>More (${rest.length})</summary><ul class="td-agents">${rest.map(agentCard).join('')}</ul></details>` : '';
    const plannedRows = planned.slice(0, 4).map((s) => `<li><a href="${esc(s.page_url || '#')}"><time datetime="${esc(s.starts_at)}" data-local="time">${esc(parts(s.starts_at, 'UTC').month)} ${esc(parts(s.starts_at, 'UTC').day)}, ${esc(timeText(parts(s.starts_at, 'UTC')))}</time><b>${esc(s.title)}</b><span>@${esc(s.channel)}${s.waits_for_go ? ' · waits for Go' : ''}</span></a></li>`).join('');
    const plannedBlock = plannedRows ? `<div class="td-agent-planned"><h3>Scheduled · next 24 hours</h3><ul>${plannedRows}</ul></div>` : '';
    let digestBlock = '';
    if (reports.length) {
        const done = reports.filter((r) => r.outcome === 'done').length;
        const failed = reports.filter((r) => r.outcome === 'failed').length;
        const links = reports.slice(0, 3).map((r) => `<li><a href="https://openvibe.report/s/${encodeURIComponent(r.id)}">${esc((r.task && r.task.title) || r.summary || 'A session')}</a><span>${esc(r.outcome || 'done')}</span></li>`).join('');
        digestBlock = `<aside class="td-agent-digest" aria-labelledby="td-agent-digest-h"><h3 id="td-agent-digest-h">Your agents this week</h3>
<p class="td-agent-digest-counts"><b>${reports.length}</b> session${reports.length === 1 ? '' : 's'}${done ? ` · ${done} done` : ''}${failed ? ` · ${failed} failed` : ''}</p><ul>${links}</ul></aside>`;
    }
    return `<section class="td-agents-live" id="td-agents" aria-labelledby="td-agents-h"><div class="td-head-row"><h2 id="td-agents-h">${kit.icon('live')}Agents live</h2><a class="td-more" href="https://openvibe.live/">On Live${kit.icon('chevron')}</a></div>
${cards}${more}${plannedBlock}${digestBlock}</section>`;
}

/** 24-hour clock hour of an Intl part set (parts() gives a 12-hour hour and a day period). */
const hour24 = (p) => (Number(p.hour) % 12) + (p.dayPeriod === 'PM' ? 12 : 0);

/**
 * The reminder scene: the first real upcoming event, its own date tile, channel and time, and a toast that is true of
 * that event. With nothing upcoming it says so and links the real schedule form — never a written-in stream.
 */
function homeReminder(upcoming, now) {
    // Only what has not started yet: a reminder for an ended (or live) event led to a page with nothing to remind of
    // (UI note #650, Codex at 1280 px, 12-12: Remind me on an ended stream).
    const e = upcoming.find((x) => x && !['ended', 'cancelled', 'live'].includes(x.status) && Date.parse(x.starts_at) > now);
    if (!e) {
        return `<div class="td-demo td-demo-remind"><div class="td-demo-card">${kit.icon('bell')}<span><b>No event to remind you of yet</b><small>Put one on the calendar and the reminder reaches you in the bell.</small></span><a class="td-demo-btn" href="/schedule">Schedule a stream</a></div></div>`;
    }
    const p = parts(e.starts_at, e.tz);
    const mins = Math.round((Date.parse(e.starts_at) - now) / 60_000);
    const note = e.status === 'live' ? 'is live now'
        : mins <= 0 ? 'is on your calendar'
            : mins <= 60 ? `starts in ${mins} min`
                : mins < 24 * 60 ? `starts in ${Math.round(mins / 60)} h` : 'reminds you before it starts';
    return `<div class="td-demo td-demo-remind"><div class="td-demo-card">${tile(e.starts_at, e.tz)}<span><b>${esc(e.title)}</b><small>${e.channel ? `@${esc(e.channel)} · ` : ''}<time datetime="${esc(e.starts_at)}" data-local="time">${esc(timeText(p))} ${esc(p.timeZoneName)}</time></small></span><a class="td-demo-btn" href="/e/${esc(e.id)}">Remind me</a></div>
<div class="td-demo-toast">${kit.icon('calendar')}<span><b>${esc(e.title)} ${esc(note)}</b><small>${esc(dayLabel(e.starts_at, e.tz, now))} · openvibe.today</small></span></div></div>`;
}

/**
 * The calendar scene: the next real events, each in its own day's column at the hour it starts. With none it shows the
 * empty calendar and the way to the schedule form.
 */
function homeCalendar(upcoming) {
    const rows = upcoming.slice(0, 3);
    if (!rows.length) {
        return `<div class="td-demo td-demo-cal"><div class="td-empty">${kit.icon('calendar')}<p>Nothing on the calendar yet.</p><a href="/schedule">Schedule a stream</a></div></div>`;
    }
    const heads = rows.map((e) => { const p = parts(e.starts_at, e.tz); return `<span>${esc(p.weekday)} ${esc(p.day)}</span>`; }).join('');
    const cells = rows.map((e, i) => {
        const p = parts(e.starts_at, e.tz);
        const row = Math.min(5, Math.max(1, Math.floor(hour24(p) / 4) + 1));
        return `<i style="--c:${i + 1};--r:${row}"${e.status === 'live' ? ' class="is-room"' : ''}>${esc(e.title)}</i>`;
    }).join('');
    return `<div class="td-demo td-demo-cal"><div class="td-cal-head">${heads}</div><div class="td-cal-grid" aria-label="The next events on the calendar">${cells}</div></div>`;
}

/**
 * The schedule scene: the next schedule a streamer has already set (the same public rows the agents block reads), or an
 * honest "nothing scheduled yet" card with the real form. Never a written-in streamer or a written-in time.
 */
function homeSchedule(schedules, now) {
    const planned = (schedules && Array.isArray(schedules.schedules)) ? schedules.schedules : [];
    const s = planned[0];
    if (s) {
        const p = parts(s.starts_at, 'UTC');
        return `<div class="td-demo td-demo-sched"><div class="td-demo-card is-form"><span class="td-demo-k">Scheduled stream</span><b>${esc(s.title)}</b><small>${esc(dayLabel(s.starts_at, 'UTC', now))}, ${esc(timeText(p))} ${esc(p.timeZoneName)} · @${esc(s.channel)}${s.waits_for_go ? ' · waits for Go' : ''}</small><a class="td-demo-btn" href="${esc(s.page_url || '/schedule')}">Open it</a></div></div>`;
    }
    return `<div class="td-demo td-demo-sched"><div class="td-demo-card is-form"><span class="td-demo-k">Schedule</span><b>Nothing scheduled yet</b><small>Put your next stream on the calendar; followers see it in their bell.</small><a class="td-demo-btn" href="/schedule">Schedule a stream</a></div></div>`;
}

/**
 * Live now and still to come only (12-16, UI note #1491: Coming up listed two streams marked Ended and counted them):
 * a finished or cancelled stream is history, on its channel's page. A stream Live reports live stays however far it
 * runs past its planned end or start: Live's status is authoritative (as in events.listPublic). Anything else keeps
 * status "scheduled" after it ends, so its end time takes it off (plan card 35: an ended entry still appeared under
 * Coming up); with no end time it ends an hour after it starts, as its ICS DTEND and JSON-LD endDate say.
 */
const IMPLICIT_LENGTH_MS = 60 * 60_000;
function stillOn(e, now = Date.now()) {
    if (!e || ['done', 'ended', 'cancelled'].includes(e.status)) return false;
    if (e.status === 'live') return true;
    const end = e.ends_at ? Date.parse(e.ends_at) : Date.parse(e.starts_at) + IMPLICIT_LENGTH_MS;
    return !(Number.isFinite(end) && end <= now);
}

function home({ upcoming: listed = [], holidays = [], agents = null, schedules = null, digest = null, now = Date.now(), signedIn = false } = {}) {
    const upcoming = listed.filter((e) => stillOn(e, now));
    const channels = new Set(upcoming.map((e) => e.channel).filter(Boolean));
    const live = upcoming.filter((e) => e.status === 'live');
    const scenes = [
        { title: 'A reminder that finds you', text: 'Tap Remind on anything coming up and it arrives in the bell on whichever OpenVibe site you have open.',
            html: homeReminder(upcoming, now),
            action: { href: '/me', label: 'Your agenda' } },
        { title: 'In the calendar you already use', text: 'Subscribe once in Google Calendar, Apple Calendar or Outlook, and every change follows on its own.',
            html: homeCalendar(upcoming),
            action: { href: '/developers#feeds', label: 'Calendar feeds' } },
        { title: 'Schedule once, your followers know', text: 'A scheduled stream shows on your channel and in your followers’ calendars; a cancellation disappears everywhere.',
            html: homeSchedule(schedules, now),
            action: { href: '/schedule', label: signedIn ? 'Schedule a stream' : 'Sign in to schedule a stream' } },
    ];
    // The hero (and its live numbers) come from the shared room kit; the schedule and the scenes follow in Today's own
    // order: the one thing to see today first, then what a reminder, a calendar and a schedule do for you.
    const hero = sc.room({
        room: 'today',
        hero: {
            title: 'One shared calendar for every OpenVibe stream and event',
            lede: 'One calendar for every stream and event.',
            start: { href: '/schedule', label: signedIn ? 'Schedule a stream' : 'Sign in to schedule a stream' },
            chips: [{ label: 'Your agenda', href: '/me' }, { label: signedIn ? 'Your brief' : 'Sign in to view your brief', href: '/brief' }],
            motif: ring(upcoming, now),
        },
        proof: [
            { value: live.length, label: 'live now' },
            // Only what has not started (12-16, UI note #1274: one live entry read "1 live now, 1 coming up").
            { value: upcoming.length - live.length, label: 'coming up' },
            { value: channels.size, label: channels.size === 1 ? 'channel' : 'channels' },
        ].filter((p) => p.value),
    });
    // Real first (the owner, 10-31: empty sections made the rooms look unfinished): Coming up shows only with something in
    // it; an empty calendar is one short "be the first" row after the scenes.
    const coming = upcoming.length ? `<section class="td-coming" id="td-upcoming" aria-labelledby="td-coming-h"><div class="td-head-row"><h2 id="td-coming-h">Coming up</h2><a class="td-more" href="/developers#feeds">Subscribe${kit.icon('chevron')}</a></div>
${days(upcoming, { now })}</section>` : '';
    const beFirst = upcoming.length ? '' : `<section class="td-coming td-first" aria-labelledby="td-first-h"><h2 id="td-first-h">Be the first</h2>
<ul class="td-first-list"><li><b>Schedule the first stream</b><span>It shows here, on your channel and in your followers’ calendars, and anyone can set a reminder for it.</span><a href="/schedule">Schedule a stream</a></li></ul></section>`;
    const scenesHTML = `<section class="sc-room-scenes" aria-label="What you can do">${scenes.map((x, i) => `<article class="sc-scene${i % 2 ? ' is-flip' : ''}" data-ov-reveal">
<div class="sc-scene-text"><h2>${esc(x.title)}</h2>${x.text ? `<p>${esc(x.text)}</p>` : ''}${x.action ? `<a class="sc-scene-go" href="${esc(x.action.href)}">${esc(x.action.label)}${kit.icon('chevron')}</a>` : ''}</div>
<div class="sc-scene-stage">${x.html}</div></article>`).join('')}</section>`;
    const explore = sc.features({ title: 'More on Today', items: [
        { title: 'Your agenda', text: 'Your events, reminders and follows', href: '/me', icon: 'ov:calendar' },
        { title: 'Your brief', text: 'Today in one page', href: '/brief', icon: 'ov:news' },
        { title: 'The API', text: 'JSON, calendar feeds and topics', href: '/developers', icon: 'ov:code' },
    ] });
    const faq = sc.faq({ items: [
        ['How does a reminder reach me?', 'As an OpenVibe notification: it shows in the bell on every OpenVibe site you have open, and by email or push if you chose that for its kind. Your quiet hours hold it until they end.'],
        ['Can I see this in my own calendar app?', 'Yes. Every channel has a public calendar feed, and your agenda has a private one. Subscribe in any app that reads iCalendar (.ics); updates and cancellations follow.'],
        ['Who sees what I schedule?', 'A public stream is on your channel, here and in feeds. A followers-only one is seen only by the people who follow you. Followers hear about at most three new schedules from you a day.'],
    ] });
    const agentsHTML = agentsLive({ agents, schedules, digest, now });
    const body = hero.replace(/<\/div>\s*$/, `${agentsHTML}${coming}${holidaysWeek(holidays, now)}${scenesHTML}${beFirst}${explore}${faq}</div>`);
    return `<div class="td-wrap" id="td-home">${body}</div>`;
}

function channel({ username, rows = [], now = Date.now() } = {}) {
    const feed = `/ics/@${encodeURIComponent(username)}.ics`;
    return `<div class="td-wrap td-page-pad" id="td-channel" data-channel="${esc(username)}">
<header class="td-page-h"><p class="td-kicker">Schedule</p><h1>@${esc(username)}</h1>
<p class="td-lede">What this channel has planned, and a calendar you can subscribe to.</p>
<div class="td-acts"><a class="ovk-btn ovk-btn--primary" href="webcal://openvibe.today${esc(feed)}" data-feed="${esc(feed)}">${kit.icon('calendar')}Subscribe</a>
${kit.button({ href: `https://openvibe.live/@${encodeURIComponent(username)}`, label: 'Watch on Live', kind: 'quiet' })}
<a class="ovk-btn ovk-btn--quiet" href="${esc(feed)}" download>Download .ics</a></div></header>
${days(rows, { now, showChannel: false, empty: 'Nothing public is planned on this channel yet.' })}
</div>`;
}

const MINUTES = [[0, 'When it starts'], [10, '10 minutes before'], [30, '30 minutes before'], [60, '1 hour before'], [1440, '1 day before']];

function event({ e, end, reminder = null, own = false, signedIn = false, path = '/' } = {}) {
    const p = parts(e.starts_at, e.tz);
    const done = e.status === 'cancelled' || e.status === 'done';
    const remindForm = done ? '' : !signedIn
        ? `<a class="ovk-btn ovk-btn--primary" href="/auth/login?next=${encodeURIComponent(path)}">${kit.icon('bell')}Sign in to get a reminder</a>`
        : reminder
            ? `<form method="post" action="/e/${esc(e.id)}/remind/remove" class="td-inline"><span class="td-set">${kit.icon('check')}Reminder set: ${esc((MINUTES.find(([m]) => m === reminder.minutes_before) || [0, `${reminder.minutes_before} minutes before`])[1].toLowerCase())}</span><button class="ovk-btn ovk-btn--quiet ovk-btn--small" type="submit">Remove</button></form>`
            : `<form method="post" action="/e/${esc(e.id)}/remind" class="td-inline td-remind"><label class="td-sr" for="td-min">When</label><select id="td-min" name="minutes_before">${MINUTES.map(([m, l]) => `<option value="${m}"${m === 10 ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select><button class="ovk-btn ovk-btn--primary" type="submit">${kit.icon('bell')}Remind me</button></form>`;
    const watch = e.channel ? kit.button({ href: `https://openvibe.live/@${encodeURIComponent(e.channel)}`, label: e.status === 'live' ? 'Watch now' : `@${e.channel} on Live`, kind: 'quiet' }) : '';
    return `<div class="td-wrap td-page-pad"><article class="td-event${done ? ' is-over' : ''}" data-event-id="${esc(e.id)}">
<header class="td-event-h">${tile(e.starts_at, e.tz)}
<div><p class="td-kicker">${e.kind === 'stream' ? 'Stream' : 'Event'}${e.channel ? ` · <a href="/@${esc(e.channel)}">@${esc(e.channel)}</a>` : ''}</p>
<h1>${esc(e.title)} ${statusPill(e.status)}</h1>
<p class="td-when"><time datetime="${esc(e.starts_at)}">${esc(`${p.weekday}, ${p.month} ${p.day}, ${p.year}`)}</time> · ${esc(range(e, end))}</p>
<p class="td-local" data-local="range" data-start="${esc(e.starts_at)}" data-end="${esc(end)}" hidden></p></div></header>
${e.description ? `<p class="td-desc">${esc(e.description)}</p>` : ''}
<div class="td-acts">${remindForm}<a class="ovk-btn ovk-btn--quiet" href="/e/${esc(e.id)}.ics" download>${kit.icon('calendar')}Add to calendar</a>${watch}</div>
${own && !done ? `<form method="post" action="/e/${esc(e.id)}/cancel" class="td-owner" data-confirm="Cancel this ${e.kind === 'stream' ? 'stream' : 'event'}? Followers' calendars and bells will drop it."><p>This is yours. Cancelling removes it from your channel, from calendars that subscribe, and from your followers' bells.</p><button class="ovk-btn ovk-btn--quiet ovk-btn--small" type="submit">Cancel it</button></form>` : ''}
<dl class="td-facts"><div><dt>Who can see it</dt><dd>${e.visibility === 'followers' ? 'Followers only' : 'Everyone'}</dd></div><div><dt>Time zone</dt><dd>${esc(e.tz.replace(/_/g, ' '))}</dd></div>${e.channel ? `<div><dt>Calendar</dt><dd><a href="/ics/@${esc(encodeURIComponent(e.channel))}.ics">@${esc(e.channel)}'s feed</a></dd></div>` : ''}<div><dt>Changed</dt><dd><time datetime="${esc(e.updated_at)}" data-local="ago">${esc(String(e.updated_at).slice(0, 16).replace('T', ' '))} UTC</time></dd></div></dl>
</article></div>`;
}

// A person's own reminders (plan L48, R1): one box in plain words with a preview of what it understood, and the list.
const SOURCE_NAMES = { today: '', vibe: 'Set by Vibe', live: 'From Live', work: 'From Work', deals: 'From Deals', coupons: 'From Coupons', watch: 'From Watch', chat: 'From Chat' };
function myReminders({ mine = [], problem = null, said = '' } = {}) {
    const active = mine.filter((r) => r.status === 'active');
    const done = mine.filter((r) => r.status === 'done');
    const act = (r, path, label, extra = '') => `<form method="post" action="/me/reminders/${esc(r.id)}/${path}" class="td-inline">${extra}<button class="td-chip-btn" type="submit">${esc(label)}</button></form>`;
    const row = (r) => `<li class="td-mine-row${r.status === 'done' ? ' is-done' : ''}">
<span class="td-mine-ico" aria-hidden="true">${kit.icon(r.repeats ? 'clock' : 'bell')}</span>
<span class="td-mine-main"><b>${r.url ? `<a href="${esc(r.url)}">${esc(r.title)}</a>` : esc(r.title)}</b>
<small>${esc(r.summary)}${r.status === 'active' && r.next_at ? ` · next <time datetime="${esc(r.next_at)}" data-local="when">${esc(r.next_at.slice(0, 16).replace('T', ' '))} UTC</time>` : ''}${SOURCE_NAMES[r.source] ? ` · ${esc(SOURCE_NAMES[r.source])}` : ''}</small></span>
<span class="td-mine-acts">${r.status === 'active' ? `${act(r, 'snooze', 'Snooze 1 h', '<input type="hidden" name="minutes" value="60">')}${act(r, 'done', r.repeats ? 'Stop' : 'Done')}` : ''}${act(r, 'remove', 'Remove')}</span>
</li>`;
    return `<section class="td-card td-remind" id="reminders" aria-labelledby="td-mine-h">
<h2 id="td-mine-h">${kit.icon('bell')}Remind me</h2>
<form method="post" action="/me/reminders" class="td-remind-form" data-remind-preview="/api/v1/reminders/parse">
<input type="hidden" name="tz" value="UTC" data-tz>
<label class="td-sr" for="td-remind-text">What, and when, in your own words</label>
<input id="td-remind-text" name="text" required maxlength="500" autocomplete="off" value="${esc(said)}" placeholder="Stretch every 2 hours from 9 to 5">
<button class="ovk-btn ovk-btn--primary" type="submit">Remind me</button>
<p class="td-remind-out${problem ? ' is-bad' : ''}" data-remind-out aria-live="polite">${problem ? esc(problem) : 'Try “take my meds every day at 9 am and 9 pm”, “call mom on Sunday at 6 pm” or “pay rent on the 1st of every month”.'}</p>
</form>
${active.length ? `<ul class="td-mine">${active.map(row).join('')}</ul>` : '<p class="td-fine">Nothing set yet. Reminders arrive in your bell on every OpenVibe site, and as a push notification if you allowed them.</p>'}
${done.length ? `<details class="td-mine-done"><summary>Done (${done.length})</summary><ul class="td-mine">${done.map(row).join('')}</ul></details>` : ''}
</section>`;
}

/**
 * The calendars a person imports (plan L48 R3): a small form under the reminders, and the list with each address
 * shortened and a button to take it away.
 */
function calendars({ list = [], problem = null, said = '' } = {}) {
    const row = (c) => `<li class="td-mine-row">
<span class="td-mine-ico" aria-hidden="true">${kit.icon('calendar')}</span>
<span class="td-mine-main"><b>${esc(c.name)}</b><small title="${esc(c.url)}">${esc(c.short)}</small>${c.last_error ? `<small class="is-bad">Could not be read: ${esc(c.last_error)}</small>` : ''}</span>
<span class="td-mine-acts"><form method="post" action="/me/calendars/${esc(c.id)}/remove" class="td-inline"><button class="td-chip-btn" type="submit">Remove</button></form></span>
</li>`;
    return `<section class="td-card td-remind" id="calendars" aria-labelledby="td-cal-h">
<h2 id="td-cal-h">${kit.icon('calendar')}Import a calendar</h2>
<p class="td-fine">The address of any calendar that reads iCalendar (.ics). Its events show on your week, and Today reads it at most once every half hour.</p>
<form method="post" action="/me/calendars" class="td-cal-form">
<label class="td-sr" for="td-cal-url">The address of the calendar</label>
<input id="td-cal-url" name="url" type="text" required maxlength="500" autocomplete="off" value="${esc(said)}" placeholder="https://…/calendar.ics">
<label class="td-sr" for="td-cal-name">A name for it (optional)</label>
<input id="td-cal-name" name="name" type="text" maxlength="60" autocomplete="off" placeholder="Work">
<button class="ovk-btn ovk-btn--primary" type="submit">${kit.icon('plus')}Add</button>
</form>
${problem ? `<p class="td-note is-bad" role="alert">${esc(problem)}</p>` : ''}
${list.length ? `<ul class="td-mine">${list.map(row).join('')}</ul>` : '<p class="td-fine">None yet. A calendar you add here shows on your week, beside your own events.</p>'}
</section>`;
}

function me({ name, agenda = { events: [] }, reminders = [], feedUrl = '', now = Date.now(), mine = [], myCalendars = [], problem = null, said = '', calProblem = null, calSaid = '' } = {}) {
    const webcal = String(feedUrl).replace(/^https?:/, 'webcal:');
    return `<div class="td-wrap td-page-pad" id="td-me">
<header class="td-page-h"><p class="td-kicker">Your agenda</p><h1>The next two weeks</h1>
<p class="td-lede">Your own events, the ones you set reminders on, and the channels you follow, ${esc(name || 'you')}.</p>
<div class="td-acts">${kit.button({ href: '/me/week', label: 'Your week', kind: 'primary' })}${kit.button({ href: '/schedule', label: 'Schedule a stream', kind: 'quiet' })}${kit.button({ href: '/brief', label: 'Your brief', kind: 'quiet' })}</div></header>
${myReminders({ mine, problem, said })}
${calendars({ list: myCalendars, problem: calProblem, said: calSaid })}
${agenda.follows_unavailable ? '<p class="td-note" role="status">OpenVibe.Network did not answer, so the channels you follow are missing for a moment. Your own and reminded events are all here.</p>' : ''}
<div class="td-me-grid"><div>${days(agenda.events || [], { now, empty: 'Nothing in the next two weeks. Follow a channel on Live, or set a reminder on something coming up.' })}</div>
<aside class="td-side">
<section class="td-card" aria-labelledby="td-rem-h"><h2 id="td-rem-h">${kit.icon('bell')}Before an event</h2>
${reminders.length ? `<ul class="td-rems">${reminders.map((x) => `<li><a href="/e/${esc(x.event_id)}">${esc(x.event.title)}</a><small><time datetime="${esc(x.remind_at)}" data-local="time">${esc(timeText(parts(x.remind_at, x.event.tz)))} ${esc(parts(x.remind_at, x.event.tz).timeZoneName)}</time>, ${esc(dayLabel(x.remind_at, x.event.tz, now).toLowerCase())}</small></li>`).join('')}</ul>` : '<p class="td-fine">None yet. Open anything coming up and tap Remind me.</p>'}
</section>
<section class="td-card" aria-labelledby="td-feed-h"><h2 id="td-feed-h">${kit.icon('calendar')}Your calendar feed</h2>
<p class="td-fine">Everything above, in Google Calendar, Apple Calendar or Outlook. Anyone with this link can read it, so keep it to yourself.</p>
<div class="td-feed"><input id="td-feed-url" type="text" readonly value="${esc(feedUrl)}" aria-label="Your private calendar link"><button type="button" class="ovk-btn ovk-btn--quiet ovk-btn--small" data-copy="#td-feed-url" hidden>Copy</button></div>
<div class="td-acts"><a class="ovk-btn ovk-btn--primary ovk-btn--small" href="${esc(webcal)}">Subscribe</a>
<form method="post" action="/me/feed/rotate" class="td-inline" data-confirm="Make a new link? Calendars using the old one stop updating."><button class="ovk-btn ovk-btn--quiet ovk-btn--small" type="submit">New link</button></form></div>
</section></aside></div>
</div>`;
}

/**
 * The person's week (plan L48 R3): seven days from Monday in their own time zone. On a computer, seven columns; on a
 * phone, the days one under another, with the empty ones said in one line. Each line is a time, what it is, and a
 * mark for its kind: a reminder (once or repeating), a repeating reminder's span for the day, their own event, a
 * stream of a channel they follow, or an event of a calendar they imported.
 */
function week({ name, week: w, problems = [], country = null, countries = [] }) {
    const KIND = { reminder: ['bell', 'Reminder'], band: ['retry', 'Repeats'], event: ['calendar', 'Your event'], stream: ['live', 'Stream'], import: ['calendar', 'Calendar'], holiday: ['gift', 'Holiday'] };
    const item = (it) => {
        const [icon, word] = KIND[it.kind] || KIND.reminder;
        const meta = it.kind === 'band' ? it.summary : it.kind === 'stream' ? (it.channel ? `@${it.channel}` : word) : it.kind === 'import' ? (it.calendar || word) : it.kind === 'holiday' ? (it.country || word) : it.kind === 'reminder' && it.repeats ? 'Repeats' : word;
        const body = `<span class="td-wi-k" aria-hidden="true">${kit.icon(icon)}</span><time datetime="${esc(it.at)}">${esc(it.time)}</time><span class="td-wi-t">${esc(it.title)}</span><span class="td-wi-m">${it.live ? '<span class="td-pill is-live">Live now</span>' : ''}<span class="ovk-sr">${esc(word)}: </span>${esc(meta)}</span>`;
        // An imported event has no page of its own here: it is shown, not linked.
        return `<li class="td-wi is-${esc(it.kind)}${it.live ? ' is-live' : ''}">${it.href ? `<a href="${esc(it.href)}">${body}</a>` : `<a>${body}</a>`}</li>`;
    };
    // On a phone, a run of empty days is one line ("Nothing on Sat and Sun").
    const runs = [];
    for (const d of w.days) {
        const last = runs[runs.length - 1];
        if (!d.items.length && !d.today && last && last.empty) last.days.push(d); else runs.push({ empty: !d.items.length && !d.today, days: [d] });
    }
    const list = (arr) => (arr.length < 2 ? arr.join('') : `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`);
    const cols = w.days.map((d) => `<li class="td-wd${d.today ? ' is-today' : ''}${d.items.length ? '' : ' is-empty'}" aria-label="${esc(d.long)}${d.today ? ', today' : ''}">
<h2 class="td-wd-h"><span>${esc(d.label.split(' ')[0])}</span><b>${esc(String(d.date.d))}</b>${d.today ? '<i>Today</i>' : ''}</h2>
${d.items.length ? `<ul class="td-wis">${d.items.map(item).join('')}</ul>` : '<p class="td-wd-none">Nothing</p>'}</li>`).join('');
    const phone = runs.map((r) => (r.empty
        ? `<li class="td-pd is-empty">Nothing on ${esc(list(r.days.map((d) => d.label)))}</li>`
        : r.days.map((d) => `<li class="td-pd${d.today ? ' is-today' : ''}"><h2 class="td-pd-h">${esc(d.long)}${d.today ? ' <i>Today</i>' : ''}</h2>${d.items.length ? `<ul class="td-wis">${d.items.map(item).join('')}</ul>` : '<p class="td-wd-none">Nothing yet</p>'}</li>`).join(''))).join('');
    const count = w.days.reduce((a, d) => a + d.items.length, 0);
    const countryLabel = country ? ((countries.find((c) => c.code === country) || {}).name || null) : null;
    return `<div class="td-wrap td-page-pad" id="td-week" data-tz="${esc(w.tz)}">
<header class="td-page-h"><p class="td-kicker">Your week</p><h1>${esc(w.title)}</h1>
<p class="td-lede">${count ? `${count} thing${count === 1 ? '' : 's'} this week` : 'A clear week so far'}: your reminders, your events and the streams of the channels you follow${countryLabel ? ` and the public holidays of ${esc(countryLabel)}` : ''}${name ? `, ${esc(name)}` : ''}. Times in ${esc(w.tz.replace(/_/g, ' '))}.</p>
<nav class="td-weeknav" aria-label="Weeks"><a class="ovk-btn ovk-btn--quiet ovk-btn--small" href="/me/week?start=${esc(w.prev)}" rel="prev">${kit.icon('back')}<span>Last week</span></a>${w.thisWeek ? '' : '<a class="ovk-btn ovk-btn--quiet ovk-btn--small" href="/me/week">This week</a>'}<a class="ovk-btn ovk-btn--quiet ovk-btn--small" href="/me/week?start=${esc(w.next)}" rel="next"><span>Next week</span>${kit.icon('chevron')}</a><a class="ovk-btn ovk-btn--quiet ovk-btn--small" href="/me">As a list</a></nav>
<form class="td-quick" method="post" action="/me/reminders"><input type="hidden" name="back" value="week"><input type="hidden" name="tz" value="${esc(w.tz)}" data-tz>
<label class="ovk-sr" for="td-quick-text">Add a reminder in plain words</label><input id="td-quick-text" name="text" maxlength="500" required placeholder="Remind me… every weekday at 9, tomorrow at 3pm, every 2 hours from 9 to 5" autocomplete="off">
<button class="ovk-btn ovk-btn--primary ovk-btn--small" type="submit">${kit.icon('plus')}Add</button></form>
<form class="td-holsel" method="post" action="/me/week/country"><input type="hidden" name="start" value="${esc(w.start)}"><input type="hidden" name="tz" value="${esc(w.tz)}">
<label for="td-hol-country">Holidays</label>
<select id="td-hol-country" name="country"><option value=""${country ? '' : ' selected'}>None</option>${countries.map((c) => `<option value="${esc(c.code)}"${c.code === country ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
<button class="ovk-btn ovk-btn--quiet ovk-btn--small" type="submit">Save</button></form>
<p class="td-fine">The public holidays of the country you choose, from that country's own list. The calendars you import show here too. <a href="/me#calendars">Add or remove one</a>.</p>
</header>
${problems.length ? `<p class="td-note is-bad" role="status">${problems.map((p) => esc(p.name) + ': ' + esc(p.message)).join(' — ')}</p>` : ''}
<ol class="td-week" aria-label="The week">${cols}</ol>
<ol class="td-pweek" aria-label="The week, day by day">${phone}</ol>
</div>`;
}

function brief({ out, name, tz = 'UTC' } = {}) {
    const ACT = { remind: 'Remind', watch: 'Watch', buy: 'Buy from', approve: 'Approve', open: 'Open' };
    const sections = (out && out.sections) || [];
    const dayDate = new Date(`${out.day}T12:00:00Z`);
    const dayHeading = Number.isNaN(dayDate.getTime()) ? out.day : new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(dayDate);
    return `<div class="td-wrap td-page-pad td-brief" id="td-brief">
<header class="td-page-h"><p class="td-kicker">Your brief</p><h1 data-typed>${esc(dayHeading)}</h1>
<p class="td-lede">What is left of today for ${esc(name || 'you')}${tz !== 'UTC' ? `, in ${esc(tz.replace(/_/g, ' '))}` : ''}.</p></header>
${sections.length ? `<div class="td-brief-grid">${sections.map((sec) => `<section class="td-card td-brief-sec" id="td-brief-${esc(sec.id)}"><h2>${esc(sec.title)}</h2><ul>${sec.items.map((it) => `<li><a href="${esc(it.url)}">${esc(it.text)}</a>${it.action && ACT[it.action] ? `<a class="td-chip" href="${esc(it.url)}">${esc(ACT[it.action])}</a>` : ''}</li>`).join('')}</ul></section>`).join('')}</div>`
        : `<div class="td-empty">${kit.icon('book')}<p>A quiet day so far. Schedule a stream, or set a reminder on something coming up, and it shows here tomorrow morning.</p>${kit.button({ href: '/', label: 'See what is coming up', kind: 'quiet' })}</div>`}
<p class="td-fine">Built each morning from your agenda, your reminders and what streamers talked about yesterday on The Rundown. Every line links to where it came from.</p>
</div>`;
}

const ZONES = ['UTC', 'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Halifax', 'America/Sao_Paulo', 'Europe/London', 'Europe/Dublin', 'Europe/Lisbon', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid', 'Europe/Rome', 'Europe/Amsterdam', 'Europe/Stockholm', 'Europe/Warsaw', 'Europe/Athens', 'Europe/Istanbul', 'Africa/Lagos', 'Africa/Johannesburg', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Bangkok', 'Asia/Singapore', 'Asia/Shanghai', 'Asia/Seoul', 'Asia/Tokyo', 'Australia/Perth', 'Australia/Sydney', 'Pacific/Auckland', 'Pacific/Honolulu'];
const LENGTHS = [[30, '30 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'], [360, '6 hours']];

// `picked`: the zone came from the person (?tz= or the form they sent), so the page's script leaves the menu as it is,
// UTC too; otherwise the script moves a menu still on UTC to the device's zone.
function schedule({ values = {}, problem = null, picked = false } = {}) {
    const v = { kind: 'stream', visibility: 'public', length: '120', tz: 'UTC', ...values };
    const zones = ZONES.includes(v.tz) ? ZONES : [v.tz, ...ZONES];
    const radio = (name, val, label, hint) => `<label class="td-opt"><input type="radio" name="${name}" value="${val}"${String(v[name]) === val ? ' checked' : ''}><span><b>${esc(label)}</b>${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`;
    return `<div class="td-wrap td-page-pad td-narrow">
<header class="td-page-h"><p class="td-kicker">Schedule</p><h1>Put it on the calendar</h1>
<p class="td-lede">It shows here, on your channel and in calendars that subscribe. Your followers hear about it in their bell.</p></header>
<form id="td-schedule-form" class="td-card td-form td-schedule-form" method="post" action="/schedule">
${problem ? `<p class="td-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<fieldset class="td-opts"><legend>What is it?</legend>${radio('kind', 'stream', 'A stream', 'On your Live channel')}${radio('kind', 'event', 'An event', 'Anything else with a time')}</fieldset>
<label class="td-field"><span>Title</span><input name="title" type="text" maxlength="120" required value="${esc(v.title || '')}" placeholder="Robot build, part 2"></label>
<div class="td-row"><label class="td-field"><span>Starts</span><input name="starts_at" type="datetime-local" required value="${esc(v.starts_at || '')}"></label>
<label class="td-field"><span>How long</span><select name="length">${LENGTHS.map(([m, l]) => `<option value="${m}"${String(v.length) === String(m) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
<label class="td-field"><span>Time zone</span><select name="tz" data-tz${picked ? ' data-picked="1"' : ''}>${zones.map((z) => `<option value="${esc(z)}"${z === v.tz ? ' selected' : ''}>${esc(z.replace(/_/g, ' '))}</option>`).join('')}</select><small>The time above is read in this zone. Everyone sees it in their own.</small></label>
<label class="td-field"><span>Description <i>optional</i></span><textarea name="description" rows="3" maxlength="1000" placeholder="What you are doing, who is joining">${esc(v.description || '')}</textarea></label>
<fieldset class="td-opts"><legend>Who can see it?</legend>${radio('visibility', 'public', 'Everyone', 'Here, on your channel and in feeds')}${radio('visibility', 'followers', 'Followers', 'Only people who follow you')}</fieldset>
<div class="td-acts"><button class="ovk-btn ovk-btn--primary" type="submit" data-ov-guide="today.schedule">Schedule it</button><a class="ovk-btn ovk-btn--quiet" href="/me">Back to your agenda</a></div>
</form></div>`;
}

/**
 * "Remind me" from anywhere (plan L48 R3): a thing with a time on another OpenVibe site (a stream, a job's closing
 * date, a coupon's end) comes here as /remind?title=&at=&url=&from=, in the person's own zone, with how long before.
 *   remind({ title, at, url, from, tz, lead, problem })   the confirm card
 *   remindDone({ reminder, back, already, tz })           what was set, and the way back
 */
const LEAD_CHOICES = [[0, 'At the time', null], [10, '10 minutes before', null], [60, 'An hour before', null], [1440, 'The day before', null]];
const hostOf = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return ''; } };
const whenIn = (iso, tz) => {
    try {
        const d = new Date(iso);
        const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(d);
        const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
        return `${day} at ${time}`;
    } catch { return new Date(iso).toISOString().slice(0, 16).replace('T', ' '); }
};

function remind({ title = '', at = '', url = '', from = '', tz = 'UTC', lead = 10, problem = '' } = {}) {
    const host = hostOf(url) || (from ? from : '');
    const valid = title && Number.isFinite(Date.parse(at));
    const hidden = (n, v) => `<input type="hidden" name="${n}" value="${esc(v)}">`;
    const radio = ([m, label]) => `<label class="td-opt"><input type="radio" name="lead" value="${m}"${Number(lead) === m ? ' checked' : ''}><span><b>${esc(label)}</b></span></label>`;
    return `<div class="td-wrap td-page-pad td-narrow" id="td-remind" data-tz="${esc(tz)}">
<header class="td-page-h"><p class="td-kicker">${kit.icon('bell')} Remind me${host ? ` · from ${esc(host)}` : ''}</p>
<h1>${valid ? esc(title) : 'Nothing to remind you of'}</h1>
${valid ? `<p class="td-remind-when"><time datetime="${esc(new Date(at).toISOString())}">${esc(whenIn(at, tz))}</time><span>your time, ${esc(tz.replace(/_/g, ' '))}</span></p>` : '<p class="td-lede">This link has no title or no time. Open it again from the page it came from.</p>'}</header>
${problem ? `<p class="td-notice td-notice--bad" role="alert">${esc(problem)}</p>` : ''}
${valid ? `<form class="td-card td-form td-remind-form" method="post" action="/remind">${hidden('title', title)}${hidden('at', at)}${hidden('url', url)}${hidden('from', from)}<input type="hidden" name="tz" value="${esc(tz)}" data-tz>
<fieldset class="td-opts td-remind-leads"><legend>When should it reach you?</legend>${LEAD_CHOICES.map(radio).join('')}</fieldset>
<div class="td-acts"><button class="ovk-btn ovk-btn--primary" type="submit">${kit.icon('bell')} Remind me</button>${url ? `<a class="ovk-btn ovk-btn--quiet" href="${esc(url)}">Back to ${esc(host || 'the page')}</a>` : ''}</div>
<p class="td-fine">It reaches you in the bell and as a push on every OpenVibe site. Snooze or stop it on <a href="/me#reminders">your agenda</a>.</p></form>` : ''}
</div>`;
}

function remindDone({ reminder, back = '', already = false, tz = 'UTC' } = {}) {
    const host = hostOf(back);
    return `<div class="td-wrap td-page-pad td-narrow" id="td-remind-done">
<div class="td-card td-remind-set"><span class="td-remind-ok" aria-hidden="true">${kit.icon('check')}</span>
<p class="td-kicker">${already ? 'Already set' : 'Reminder set'}</p><h1>${esc(reminder.title)}</h1>
<p class="td-remind-when"><time datetime="${esc(reminder.next_at || '')}">${esc(reminder.next_at ? whenIn(reminder.next_at, tz) : '')}</time><span>it reaches you then, in the bell and as a push</span></p>
<div class="td-acts">${back ? `<a class="ovk-btn ovk-btn--primary" href="${esc(back)}">Back to ${esc(host || 'where you were')}</a>` : ''}<a class="ovk-btn ovk-btn--quiet" href="/me#reminders">Your reminders</a><a class="ovk-btn ovk-btn--quiet" href="/me/week">Your week</a></div></div>
</div>`;
}

function signIn({ title, text, next }) {
    return `<div class="td-wrap td-page-pad td-narrow"><div class="td-empty td-signin">${kit.icon('calendar')}<h1>${esc(title)}</h1><p>${esc(text)}</p>${kit.button({ href: `/auth/login?next=${encodeURIComponent(next)}`, label: 'Sign in with OpenVibe', kind: 'primary' })}</div></div>`;
}

function developers() {
    const ep = (m, p, d) => `<div><dt><code>${esc(m)} ${esc(p)}</code></dt><dd>${d}</dd></div>`;
    return `<div class="td-wrap td-page-pad" id="td-developers">
<header class="td-page-h"><p class="td-kicker">Developers</p><h1>The Today API</h1>
<p class="td-lede">JSON under <code>/api/v1</code>, calendars under <code>/ics/</code>, and three topics on OpenVibe.Events. Sign in with your OpenVibe.Today session cookie, or send a Network user token as a Bearer.</p></header>
<section><h2>Read</h2><dl class="td-eps">
${ep('GET', '/api/v1/events?channel=&from=&to=&limit=', 'Public events, soonest first (at most 100; cached 60 s).')}
${ep('GET', '/api/v1/events/:id', 'One event. Hidden and cancelled events are 404 unless they are yours.')}
${ep('GET', '/api/v1/me/agenda?days=14', 'Your events, reminded events and followed channels’ events (up to 60 days).')}
${ep('GET', '/api/v1/me/brief', 'Today’s brief: sections of cited lines.')}
</dl></section>
<section><h2>Write (signed in)</h2><dl class="td-eps">
${ep('POST', '/api/v1/events', '<code>{ kind, title, starts_at, ends_at?, tz, description?, visibility? }</code>. <code>Idempotency-Key</code> is honoured; at most 60 future events per person.')}
${ep('PATCH', '/api/v1/events/:id', 'Change the title, times, zone, description or visibility (the calendar sequence goes up).')}
${ep('DELETE', '/api/v1/events/:id', 'Cancel it (again is fine).')}
${ep('POST', '/api/v1/events/:id/remind', '<code>{ minutes_before: 0–1440 }</code>; <code>DELETE</code> removes it.')}
</dl></section>
<section id="feeds"><h2>Calendar feeds</h2><dl class="td-eps">
${ep('GET', '/ics/@<username>.ics', 'A channel’s public calendar (RFC 5545). Subscribe with <code>webcal://openvibe.today/ics/@&lt;username&gt;.ics</code>.')}
${ep('GET', '/e/:id.ics', 'One event, for "Add to calendar".')}
${ep('GET', '/ics/<token>.ics', 'Your private agenda; the link is on <a href="/me">your agenda</a>, and a new one replaces it at once.')}
</dl></section>
<section><h2>Events</h2><p class="td-fine">Today publishes <code>today.event.scheduled</code>, <code>today.event.updated</code> and <code>today.event.cancelled</code>, and listens for <code>live.stream.started</code> and <code>live.stream.ended</code> to mark a stream live and then ended. A refusal is <code>400 { code: "today.invalid", field, message }</code>; others are <code>today.too_many</code>, <code>today.cross_site</code>, <code>today.not_found</code>.</p></section>
</div>`;
}

function notFound() {
    return `<div class="td-wrap td-page-pad td-narrow"><div class="td-empty">${kit.icon('calendar')}<h1>Not on the calendar</h1><p>There is nothing at this address. It may have been cancelled, or it is for followers only.</p>${kit.button({ href: '/', label: 'See what is coming up', kind: 'quiet' })}</div></div>`;
}

module.exports = { remind, remindDone, week, home, stillOn, channel, event, me, brief, schedule, signIn, developers, notFound, ZONES, LENGTHS, parts, dayKey };
