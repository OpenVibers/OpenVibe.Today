'use strict';
/**
 * The migrations directory is applied at boot by openvibe-sdk/db, which refuses two files with the same number
 * ("migrate: two migrations numbered 0010") and a new file numbered below one already applied. Main's numbers are
 * applied in production and keep them; a branch migration takes the next free number after them.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../server/db');
const { check, done } = require('./helpers/boot');

const FILE_RE = /^(\d{4,})_([a-z0-9_-]+)\.sql$/;   // the SDK's own file rule (openvibe-sdk/db migrate.js)
const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

(async () => {
    await check('migrate::unique-main-and-branch-prefix: every migration has its own number, in sequence', async () => {
        const ids = files.map((f) => {
            const m = FILE_RE.exec(f);
            assert.ok(m, `${f} is not named NNNN_description.sql`);
            return m[1];
        });
        assert.strictEqual(new Set(ids).size, ids.length, `duplicate migration number in ${files.join(', ')}`);
        ids.forEach((id, i) => assert.strictEqual(Number(id), i + 1, `${files[i]} breaks the sequence`));
    });

    await check('main\'s applied migrations keep their numbers; the feed withdrawal column comes after them', async () => {
        assert.ok(files.includes('0010_reminder_retractions.sql'), files.join(', '));
        assert.ok(files.includes('0011_reminder_noticed.sql'), files.join(', '));
        const withdrawn = files.filter((f) => /_feed_withdrawn_at\.sql$/.test(f));
        assert.deepStrictEqual(withdrawn, ['0012_feed_withdrawn_at.sql']);
    });

    await check('the SDK applies the whole directory, and today_feed_publications has withdrawn_at', async () => {
        const t = await createTestDb({ migrations: MIGRATIONS, service: 'today' });
        try {
            const applied = (await t.db.many('SELECT id FROM ov_migrations ORDER BY id')).map((r) => r.id);
            assert.deepStrictEqual(applied, files.map((f) => FILE_RE.exec(f)[1]));
            const col = await t.db.maybe(
                `SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'today_feed_publications' AND column_name = 'withdrawn_at'`);
            assert.ok(col, 'withdrawn_at column is missing');
        } finally { await t.close(); }
    });

    await check('the SDK parser: 0010/0011/0012 apply, a second 0010 is refused', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'today-migrations-'));
        try {
            const write = (f, sql) => fs.writeFileSync(path.join(dir, f), `-- phase: expand\n${sql}\n`);
            write('0010_reminder_retractions.sql', 'CREATE TABLE dummy_a (id int);');
            write('0011_reminder_noticed.sql', 'CREATE TABLE dummy_b (id int);');
            write('0012_feed_withdrawn_at.sql', 'CREATE TABLE dummy_c (id int);');
            const t = await createTestDb({ migrations: dir, service: 'today' });
            try {
                const applied = (await t.db.many('SELECT id FROM ov_migrations ORDER BY id')).map((r) => r.id);
                assert.deepStrictEqual(applied, ['0010', '0011', '0012']);
            } finally { await t.close(); }

            fs.renameSync(path.join(dir, '0012_feed_withdrawn_at.sql'), path.join(dir, '0010_feed_withdrawn_at.sql'));
            await assert.rejects(createTestDb({ migrations: dir, service: 'today' }), /two migrations numbered 0010/);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    done();
})();
