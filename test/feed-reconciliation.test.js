'use strict';
// Only synthetic objects and locally signed fixture service credentials. These tests
// assert the output allowlist and run the same verified principal/API as the app.
const assert = require('node:assert/strict');
const http = require('node:http');
const { serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const hour = 3600_000, day = 24 * hour, now = Date.parse('2026-12-20T12:00:00Z');
    const iso = (n) => new Date(n).toISOString();
    const t = await boot({ now: () => now });
    try {
        const db = t.ctx.s.db, alice = t.network.addUser('receipt-owner');
        const ids = { hidden: 'tev_RECSERVICE00000001', cancelled: 'tev_RECSERVICE00000002',
            removed: 'tev_RECSERVICE00000003', unknown: 'tev_RECSERVICE00000004',
            stillPublic: 'tev_RECSERVICE00000005', neverServed: 'tev_RECSERVICE00000006',
            legacy: 'tev_RECSERVICE00000007', unproven: 'tev_RECSERVICE00000008', headOnly: 'tev_RECSERVICE00000009' };
        const seed = (id, due, created, state = 'scheduled', visibility = 'public') =>
            db.exec("INSERT INTO today_events(id,owner_subject,kind,title,tz,visibility,status,starts_at,created_at,updated_at) VALUES ($1,$2,'event','Ordinary calendar fixture','UTC',$3,$4,$5,$6,$6)",
                [id,alice.subject,visibility,state,iso(due),iso(created)]);
        const mutate = (sql, ...args) => db.exec(sql, args);
        // Node fetch adds no-cache to a manually supplied validator. Use a plain
        // loopback HTTP request to exercise both actual wire variants.
        const conditional = (url, match, force = false) => new Promise((resolve,reject) => {
            const headers = { 'If-None-Match': match };
            if (force) headers['Cache-Control'] = 'no-cache';
            http.get(t.base + url,{headers},r => {
                const parts = [];
                r.on('data', c => parts.push(c));
                r.on('end', () => resolve({ status:r.statusCode, text:Buffer.concat(parts).toString() }));
                r.on('error',reject);
            }).on('error',reject);
        });
        const receipt = (id) => db.maybe('SELECT publicly_served, withdrawn FROM today_feed_publications WHERE source_id = $1', [id]);
        const route = (id) => '/api/v1/events/' + id;
        const status = (id, options) => t.get(route(id) + '?feed_status=1', options);
        const currentSecs = Math.floor(Date.now()/1000);
        const token = ({ site = 'network', audience = 'openvibe.today', includeCap = true } = {}) => serviceAuth.signServiceToken({
            iss: t.network.issuer(), sub:'svc:' + site, actor_type:'service', aud:[audience],
            cap:includeCap ? ['today.feed.reconcile'] : [],
            iat:currentSecs, exp:currentSecs + 300, jti:'tok_today_fixture_' + site,
        }, t.network.privatePem);
        const bearer = token();
        const feed = (limit,tag) => t.get('/api/v1/feed/public?limit=' + limit, tag ? { headers: { 'If-None-Match': tag } } : {});

        await check('only the verified Network service gets status, and ordinary hidden/terminal/unknown JSON is byte-identical', async () => {
            for (const [i,id] of [ids.hidden,ids.cancelled,ids.removed,ids.stillPublic].entries()) {
                await seed(id,now + (i+1)*hour,now-i*hour);
            }
            const original = await feed(50);
            assert.strictEqual(original.json().items.length,4);
            await mutate("UPDATE today_events SET visibility='followers', updated_at=$2 WHERE id=$1",ids.hidden,iso(now + 1000));
            await mutate("UPDATE today_events SET status='cancelled', updated_at=$2 WHERE id=$1",ids.cancelled,iso(now + 2000));
            await mutate("DELETE FROM today_events WHERE id=$1",ids.removed);

            let missing = null;
            for (const id of [ids.hidden,ids.cancelled,ids.removed,ids.unknown]) {
                for (const get of [() => t.get(route(id)), () => status(id), () => status(id,{ bearer: token({ site:'live' }) }),
                    () => status(id,{ bearer: token({ includeCap:false }) }),
                    () => t.get(route(id),{bearer})]) {
                    const reply = await get();
                    assert.strictEqual(reply.status,404);
                    if (!missing) missing = reply.text;
                    assert.strictEqual(reply.text,missing);
                    assert.match(reply.headers.get('cache-control'),/no-store/);
                }
            }
            const owner = await t.get(route(ids.cancelled),{as:alice});
            assert.strictEqual(owner.json().status,'cancelled');
            const remote = await status(ids.hidden,{bearer});
            assert.strictEqual(remote.status,200,remote.text);
            assert.strictEqual(remote.headers.get('cache-control'),'private, no-store');
            assert.match(remote.headers.get('vary'),/Authorization/i);
            assert.deepStrictEqual(remote.json(),{id:ids.hidden,status:'hidden',at:iso(now+1000)});
            assert.strictEqual(remote.headers.get('etag'),null);
            assert.deepStrictEqual((await status(ids.cancelled,{bearer})).json(),{id:ids.cancelled,status:'removed',at:iso(now+2000)});
            assert.deepStrictEqual((await status(ids.removed,{bearer})).json(),{id:ids.removed,status:'removed',at:iso(now)});
            assert.strictEqual((await status(ids.unknown,{bearer})).text,missing);
            assert.strictEqual((await status(ids.hidden,{bearer:token({ audience:'openvibe.live' })})).status,401);
            const retained = await status(ids.stillPublic,{bearer});
            assert.deepStrictEqual(retained.json(),(await t.get(route(ids.stillPublic))).json());
            assert.strictEqual(retained.headers.get('cache-control'),'private, no-store');
            assert.strictEqual(retained.headers.get('etag'),null);

            const out = await feed(1,original.headers.get('etag'));
            assert.strictEqual(out.status,200);
            assert.deepStrictEqual(out.json().items.map(e=>e.id),[ids.stillPublic]);
            assert.deepStrictEqual(out.json().withdrawn,[ids.hidden,ids.cancelled,ids.removed].map(id=>({id,type:'event'})));
            assert.ok(out.json().withdrawn.every(w=>Object.keys(w).length===2));
            assert.strictEqual((await feed(1,out.headers.get('etag'))).status,304);
            // Hidden becoming terminal changes only the authorized status, not the
            // public ETag or public 404 fingerprint.
            await mutate("UPDATE today_events SET status='cancelled', updated_at=$2 WHERE id=$1",ids.hidden,iso(now+3000));
            assert.strictEqual((await feed(1,out.headers.get('etag'))).status,304);
            assert.strictEqual((await t.get(route(ids.hidden))).text,missing);
            assert.deepStrictEqual((await status(ids.hidden,{bearer})).json(),{id:ids.hidden,status:'removed',at:iso(now+3000)});
        });

        await check('pre-upgrade candidate cannot restore beyond the limit; a real served receipt can', async () => {
            const id=ids.neverServed;
            await seed(id,now+95*day,now-7*hour);
            // This could have been bulk seeded/marked by 0007 or an earlier candidate.
            await mutate('INSERT INTO today_feed_publications(source_id,withdrawn) VALUES ($1,true)',id);
            let r=await feed(1);
            assert.strictEqual(r.status,200);
            assert.strictEqual(r.json().items.length,1);
            assert.ok(!r.text.includes(id));
            assert.deepStrictEqual(await receipt(id),{publicly_served:false,withdrawn:true});
            const tag=r.headers.get('etag');
            await mutate('UPDATE today_events SET starts_at=$2 WHERE id=$1',id,iso(now+20*hour));
            assert.strictEqual((await feed(1,tag)).status,304,'an unserved row returning to range does not change the narrow body');
            r=await feed(100);
            assert.ok(r.json().items.some(e=>e.id===id));
            assert.deepStrictEqual(await receipt(id),{publicly_served:true,withdrawn:false},'promoting a false receipt does not inherit its restoration bit');
            assert.ok(!(await feed(1)).json().restored.some(e=>e.id===id));
            await mutate("UPDATE today_events SET visibility='followers' WHERE id=$1",id);
            assert.ok((await feed(1)).json().withdrawn.some(e=>e.id===id));
            await mutate("UPDATE today_events SET visibility='public', starts_at=$2 WHERE id=$1",id,iso(now+32*hour));
            const wide=await feed(100);
            assert.strictEqual(wide.json().items.find(e=>e.id===id).at,iso(now-7*hour));
            r=await feed(1);
            const row=r.json().restored.find(e=>e.id===id);
            assert.strictEqual(row.at,iso(now-7*hour));
            assert.strictEqual(row.starts_at,iso(now+32*hour));
            assert.strictEqual((await feed(1,r.headers.get('etag'))).status,304);
        });

        await check('legacy public pages prove only returned rows; uncertain history never reports a terminal cause', async () => {
            await seed(ids.legacy,now+30*hour,now-5*hour);
            await seed(ids.unproven,now+40*hour,now-6*hour);
            const legacyList = '/api/v1/events?from='+encodeURIComponent(iso(now+28*hour))+
                '&to='+encodeURIComponent(iso(now+44*hour))+'&limit=1';
            const calls = [];
            const read = db.many;
            db.many = function(sql, args) {
                calls.push(String(sql));
                return read.call(db, sql, args);
            };
            let listed;
            try { listed = await t.get(legacyList); }
            finally { db.many = read; }
            const selections = calls.filter(sql => sql.includes('today_events'));
            assert.strictEqual(selections.length,1);
            assert.match(selections[0],/INSERT INTO today_feed_publications/,
                'legacy public rows and their proof use the same database snapshot');
            const legacyAfter = await conditional(legacyList,listed.headers.get('etag'));
            assert.strictEqual(legacyAfter.status,304,'ordinary conditional legacy reads are preserved');
            assert.deepStrictEqual(listed.json().events.map(r => r.id),[ids.legacy]);
            assert.deepStrictEqual(await receipt(ids.legacy),{publicly_served:true,withdrawn:false});
            assert.strictEqual(await receipt(ids.unproven),null);
            // Synthetic pre-upgrade ledger input is unverified, even when it carries an old withdrawal bit.
            await mutate('INSERT INTO today_feed_publications(source_id,withdrawn) VALUES ($1,true)',ids.unproven);
            for (const id of [ids.legacy,ids.unproven]) {
                await mutate("UPDATE today_events SET visibility='followers' WHERE id=$1",id);
            }
            const expected = (await t.get(route(ids.unknown))).text;
            const unprovenHidden = await status(ids.unproven,{bearer});
            assert.strictEqual(unprovenHidden.status,404);
            assert.strictEqual(unprovenHidden.text,expected);
            assert.strictEqual((await status(ids.legacy,{bearer})).json().status,'hidden');
            assert.ok((await feed(1)).json().withdrawn.some(row=>row.id===ids.legacy));
            assert.ok(!(await feed(1)).json().withdrawn.some(row=>row.id===ids.unproven));
            await mutate("UPDATE today_events SET status='cancelled' WHERE id=$1",ids.unproven);
            assert.strictEqual((await status(ids.unproven,{bearer})).text,expected);
            await mutate("DELETE FROM today_events WHERE id=$1",ids.unproven);
            assert.strictEqual((await status(ids.unproven,{bearer})).text,expected);
        });

        await check('a metadata-only read never creates publication proof', async () => {
            await seed(ids.headOnly,now+46*hour,now-9*hour);
            const list = '/api/v1/events?from='+encodeURIComponent(iso(now+45*hour))+
                '&to='+encodeURIComponent(iso(now+47*hour))+'&limit=1';
            const head = await t.get(list,{method:'HEAD'});
            assert.strictEqual(head.status,200);
            assert.strictEqual(head.text,'');
            assert.strictEqual(await receipt(ids.headOnly),null);
            const wildcard = await conditional(list,'*');
            assert.strictEqual(wildcard.status,304);
            assert.strictEqual(await receipt(ids.headOnly),null);
            const feedHead = await t.get('/api/v1/feed/public?limit=100',{method:'HEAD'});
            assert.strictEqual(feedHead.status,200);
            assert.strictEqual(feedHead.text,'');
            assert.strictEqual(await receipt(ids.headOnly),null);
            const feedWildcard = await conditional('/api/v1/feed/public?limit=100','*');
            assert.strictEqual(feedWildcard.status,304);
            assert.strictEqual(await receipt(ids.headOnly),null);
            const body = await conditional(list,'*',true);
            assert.strictEqual(body.status,200);
            assert.deepStrictEqual(JSON.parse(body.text).events.map(r => r.id),[ids.headOnly]);
            assert.deepStrictEqual(await receipt(ids.headOnly),{publicly_served:true,withdrawn:false});
        });

        await check('status storage failure is unavailable, never terminal', async () => {
            const old=db.maybe;
            db.maybe=async function(sql, params) {
                if (sql.includes('feed_publication_proof')) throw new Error('synthetic reader outage');
                return old.call(db,sql,params);
            };
            try {
                const r=await status(ids.hidden,{bearer});
                assert.strictEqual(r.status,500);
                assert.ok(!r.text.includes('"removed"'));
                assert.match(r.headers.get('cache-control'),/no-store/);
            } finally { db.maybe=old; }
        });
    } finally { await t.close(); }
    done();
})();
