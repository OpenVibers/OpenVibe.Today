'use strict';
// An event whose end time has passed leaves Coming up on the home page, for a visitor and for a signed-in person alike
// (plan card 35 SRC-05: "Ended entry still appeared under Coming up"). Only Live's "done" marked a stream as over; a
// plain event keeps status "scheduled" after it ends, so it stayed listed, counted and published as an Event node for
// up to two hours.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const H = 3600_000;
let clock = Date.parse('2026-12-21T12:00:00Z');

(async () => {
    const t = await boot({ now: () => clock });
    const alice = t.network.addUser('alice');
    const make = async (title, fromNow, length) => {
        const r = await t.get('/api/v1/events', { as: alice, json: { kind: 'event', title, starts_at: new Date(clock + fromNow).toISOString(), ends_at: new Date(clock + fromNow + length).toISOString(), tz: 'UTC' } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    const finished = await make('Morning Coffee Chat', 1 * H, H);
    const running = await make('Long Workshop', 1 * H, 3 * H);
    const later = await make('Evening Quiz Night', 5 * H, H);
    // 1.5 h on: the coffee chat ended 30 min ago, the workshop is still on, the quiz has not started.
    clock += 2.5 * H;
    const comingUp = (html) => (String(html).match(/<section class="td-coming" id="td-upcoming"[\s\S]*?<\/section>/) || [''])[0];
    const words = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    try {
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
    } finally {
        await t.close();
        done('home-ended-events');
    }
})().catch((err) => { console.error(err); process.exit(1); });
