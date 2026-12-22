'use strict';
// An event whose end time has passed leaves Coming up on the home page, for a visitor and for a signed-in person alike
// (plan card 35 SRC-05: "Ended entry still appeared under Coming up"). Only Live's "done" marked a stream as over; a
// plain event keeps status "scheduled" after it ends, so it stayed listed, counted and published as an Event node for
// up to two hours. Live's own "live" outranks the planned end; an event with no end ends an hour after it starts; and
// ended rows leave before the page's 20-row LIMIT, so they never hide what is still to come.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const H = 3600_000;
const START = Date.parse('2026-12-21T12:00:00Z');
let clock = START;

(async () => {
    const t = await boot({ now: () => clock });
    const alice = t.network.addUser('alice');
    const make = async (title, fromNow, length, kind = 'event') => {
        const json = { kind, title, starts_at: new Date(clock + fromNow).toISOString(), tz: 'UTC' };
        if (length != null) json.ends_at = new Date(clock + fromNow + length).toISOString();
        const r = await t.get('/api/v1/events', { as: alice, json });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    const reset = async () => { await t.ctx.s.db.exec('DELETE FROM today_events'); clock = START; };
    const comingUp = (html) => (String(html).match(/<section class="td-coming" id="td-upcoming"[\s\S]*?<\/section>/) || [''])[0];
    const words = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const jsonLd = (html) => (String(html).match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/) || ['', ''])[1];
    try {
        const finished = await make('Morning Coffee Chat', 1 * H, H);
        const running = await make('Long Workshop', 1 * H, 3 * H);
        const later = await make('Evening Quiz Night', 5 * H, H);
        // 1.5 h on: the coffee chat ended 30 min ago, the workshop is still on, the quiz has not started.
        clock += 2.5 * H;
        for (const [who, opts] of [['a visitor', {}], ['a signed-in person', { as: alice }]]) {
            await check(`home for ${who}: an ended event is not coming up, an ongoing and a later one are`, async () => {
                const r = await t.get('/', opts);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                const section = comingUp(r.text);
                assert.ok(section.includes('Evening Quiz Night'), 'the later event is listed');
                assert.ok(section.includes('Long Workshop'), 'the event still on is listed');
                assert.ok(!section.includes('Morning Coffee Chat'), 'the ended event is not under Coming up');
                assert.ok(!r.text.includes(`/e/${finished.id}`), 'no link or Event node for the ended event anywhere on the page');
                assert.ok(r.text.includes(`/e/${running.id}`) && r.text.includes(`/e/${later.id}`));
                assert.match(words(r.text), /\b2 coming up\b/, 'the hero counts only what is still on or to come');
            });
        }
        await check('the ended event keeps its own public page', async () => {
            const r = await t.get(`/e/${finished.id}`);
            assert.strictEqual(r.status, 200);
            assert.ok(r.text.includes('Morning Coffee Chat'));
        });

        await check('a stream Live still reports live stays listed, counted and published past its planned end', async () => {
            await reset();
            // Planned 13:00-13:30, Live says it is on; at 15:30 it runs two hours over and started 2.5 h ago.
            const overrun = await make('Overrunning Jam', 1 * H, 0.5 * H, 'stream');
            clock = START + 1 * H;
            await t.ctx.s.db.exec("UPDATE today_events SET status = 'live' WHERE id = $1", [overrun.id]);
            clock = START + 3.5 * H;
            const r = await t.get('/');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.ok(comingUp(r.text).includes('Overrunning Jam'), 'the live stream is under Coming up');
            assert.match(words(r.text), /\b1 live now\b/, 'and counted live now');
            assert.ok(jsonLd(r.text).includes(`/e/${overrun.id}`), 'and published as an Event node');
        });

        await check('an event with no end time ends an hour after it starts', async () => {
            await reset();
            const gone = await make('Open Mic', 1 * H, null);
            const on = await make('Late Talk', 2 * H, null);
            // 1.5 h after the open mic started (still inside the two-hour window), 30 min after the talk started.
            clock = START + 2.5 * H;
            const r = await t.get('/');
            const section = comingUp(r.text);
            assert.ok(!section.includes('Open Mic'), 'an hour after its start an event with no end is over');
            assert.ok(!r.text.includes(`/e/${gone.id}`), 'and has no Event node');
            assert.ok(section.includes('Late Talk') && r.text.includes(`/e/${on.id}`), 'within its first hour it is still on');
            assert.match(words(r.text), /\b1 coming up\b/);
        });

        await check('ended rows do not take the 20 places: the 21st, still to come, is listed', async () => {
            await reset();
            for (let i = 0; i < 20; i++) await make(`Short Session ${i}`, 1 * H + i * 60_000, 10 * 60_000);
            const next = await make('After Twenty', 3 * H, H);
            // All twenty ended, their starts are still inside the two-hour window.
            clock = START + 2 * H;
            const r = await t.get('/');
            const section = comingUp(r.text);
            assert.ok(section.includes('After Twenty') && jsonLd(r.text).includes(`/e/${next.id}`), 'the next event is listed and published');
            assert.ok(!section.includes('Short Session'), 'no ended session is listed');
            assert.match(words(r.text), /\b1 coming up\b/);
        });
    } finally {
        await t.close();
        done('home-ended-events');
    }
})().catch((err) => { console.error(err); process.exit(1); });
