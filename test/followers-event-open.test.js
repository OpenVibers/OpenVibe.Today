'use strict';
/**
 * A followers-only event opens for the people who follow its owner: the page, its calendar file, the API read and
 * a reminder (form and API). Anyone else, a signed-out visitor, and a follower while Network cannot answer still get
 * 404, and an unfollow closes it again. A reminder set as a follower is listed and named only while Network says
 * they follow (the reminder job, holding no token of theirs, names nothing and sends nothing after a seen unfollow).
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { TODAY_FOLLOWS_CACHE_MS: '0' } });
    try {
        const alice = t.network.addUser('alice');
        const bob = t.network.addUser('bob');
        const carol = t.network.addUser('carol');
        const startsAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
        const made = await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', title: 'Followers stream', starts_at: startsAt, tz: 'UTC', visibility: 'followers' } });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.json().id;
        t.network.setFollow(bob, alice.subject);
        // Bob's reminder as an upcoming, unsent row, whatever the check before did with it.
        const upcoming = async () => assert.strictEqual(Number(await t.ctx.s.db.exec(
            "UPDATE today_reminders SET remind_at = now() + interval '1 hour', sent_at = NULL WHERE event_id = $1 AND subject = $2",
            [id, bob.subject])), 1, 'bob has a reminder');
        const reminded = async (user) => (await t.get('/api/v1/me/reminders', { as: user })).json().reminders.some((x) => x.event_id === id);

        await check('a follower opens it from the agenda: the page, the calendar file and the API read', async () => {
            const me = await t.get('/me', { as: bob });
            assert.strictEqual(me.status, 200);
            assert.ok(me.text.includes(`/e/${id}`), 'the agenda links it');
            const page = await t.get(`/e/${id}`, { as: bob });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(page.text.includes('Followers stream'));
            assert.ok(!page.text.includes('Not on the calendar'));
            assert.ok(page.text.includes(`action="/e/${id}/remind"`), 'the reminder form is there');
            const ics = await t.get(`/e/${id}.ics`, { as: bob });
            assert.strictEqual(ics.status, 200);
            assert.match(ics.headers.get('content-type'), /text\/calendar/);
            assert.strictEqual(ics.headers.get('cache-control'), 'private, no-store');
            assert.ok(ics.text.includes('Followers stream'));
            const api = await t.get(`/api/v1/events/${id}`, { as: bob });
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.json().visibility, 'followers');
        });

        await check('a follower sets a reminder with the form and with the API', async () => {
            const form = await t.get(`/e/${id}/remind`, { as: bob, form: { minutes_before: '15' } });
            assert.strictEqual(form.status, 303);
            assert.ok(await reminded(bob), 'the form saved it');
            await t.get(`/api/v1/events/${id}/remind`, { as: bob, method: 'DELETE' });
            const api = await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 5 } });
            assert.strictEqual(api.status, 200, api.text);
            assert.strictEqual(api.json().minutes_before, 5);
        });

        await check('the reminder job sends the follower a notice that does not name the event', async () => {
            await t.ctx.s.db.exec("UPDATE today_reminders SET remind_at = now() - interval '1 minute' WHERE event_id = $1 AND subject = $2", [id, bob.subject]);
            const before = t.network.notifications.length;
            const r = await t.ctx.reminders.runOnce();
            assert.strictEqual(r.sent, 1, JSON.stringify(r));
            const n = t.network.notifications.slice(before).find((x) => x.url === `https://openvibe.today/e/${id}`);
            assert.ok(n, 'a notice for the event');
            assert.strictEqual(n.user_id, bob.id);
            assert.match(n.title, /^A followers-only event starts in \d+ min$/);
            assert.ok(!JSON.stringify(n).includes('Followers stream'), 'the notice carries no title');
            // Set again for the checks below: a future reminder, not yet sent.
            await t.get(`/api/v1/events/${id}/remind`, { as: bob, method: 'DELETE' });
            assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 200);
            assert.ok(await reminded(bob));
        });

        await check('someone who does not follow, and a signed-out visitor, still get 404', async () => {
            assert.strictEqual((await t.get(`/e/${id}`)).status, 404);
            assert.strictEqual((await t.get(`/e/${id}`, { as: carol })).status, 404);
            assert.strictEqual((await t.get(`/e/${id}.ics`, { as: carol })).status, 404);
            assert.strictEqual((await t.get(`/e/${id}.ics`)).status, 404);
            assert.strictEqual((await t.get(`/api/v1/events/${id}`, { as: carol })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: carol, json: { minutes_before: 5 } })).status, 404);
            await t.get(`/e/${id}/remind`, { as: carol, form: { minutes_before: '15' } });
            assert.ok(!(await reminded(carol)));
        });

        await check('while Network cannot answer, a follower gets 404, not the event', async () => {
            await upcoming();
            assert.ok(await reminded(bob), 'listed while Network answers');
            t.network.setDown(true);
            try {
                assert.strictEqual((await t.get('/api/v1/me/reminders', { as: bob })).status, 200, 'still signed in');
                assert.ok(!(await reminded(bob)), 'the reminder list does not show it');
                assert.strictEqual((await t.get(`/e/${id}`, { as: bob })).status, 404);
                assert.strictEqual((await t.get(`/e/${id}.ics`, { as: bob })).status, 404);
                assert.strictEqual((await t.get(`/api/v1/events/${id}`, { as: bob })).status, 404);
                assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 404);
            } finally {
                t.network.setDown(false);
            }
        });

        await check('after an unfollow it is closed again', async () => {
            t.network.setFollow(bob, alice.subject, false);
            assert.strictEqual((await t.get(`/e/${id}`, { as: bob })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/events/${id}`, { as: bob })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 404);
            assert.strictEqual((await t.get(`/e/${id}`, { as: alice })).status, 200, 'the owner still opens it');
        });

        await check('after an unfollow the reminder set as a follower shows and sends nothing of the event', async () => {
            await upcoming();
            const list = await t.get('/api/v1/me/reminders', { as: bob });
            assert.strictEqual(list.status, 200);
            assert.ok(!list.text.includes(id) && !list.text.includes('Followers stream'), list.text);
            const me = await t.get('/me', { as: bob });
            assert.strictEqual(me.status, 200);
            assert.ok(!me.text.includes('Followers stream'), 'the agenda page lists no title');
            await t.ctx.s.db.exec('UPDATE today_reminders SET remind_at = now() WHERE event_id = $1 AND subject = $2', [id, bob.subject]);
            const brief = await t.get('/api/v1/me/brief', { as: bob });
            assert.strictEqual(brief.status, 200, brief.text);
            assert.ok(!brief.text.includes('Followers stream'), brief.text);
            const before = t.network.requests.filter((x) => x.path === '/internal/notifications/upsert').length;
            const r = await t.ctx.reminders.runOnce();
            assert.strictEqual(r.sent, 0, JSON.stringify(r));
            assert.strictEqual(t.network.requests.filter((x) => x.path === '/internal/notifications/upsert').length, before, 'no notice');
            // The owner still sees her own event.
            assert.ok((await t.get('/me', { as: alice })).text.includes('Followers stream'));
        });
    } finally {
        await t.close();
    }
    done();
})();
