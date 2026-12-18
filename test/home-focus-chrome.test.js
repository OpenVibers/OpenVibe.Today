'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
const { home } = require('../server/views/index');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-focus-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
(async () => {
    const now = Date.now();
    const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/css/today.css"></head><body><main>${home({
        upcoming: [{ id: 'ev1', title: 'Seeded stream', starts_at: new Date(now + 3600000).toISOString(), tz: 'UTC', status: 'scheduled', channel: 'alex', kind: 'stream' }],
        agents: { agents: [{ page_url: '/agents/a1', title: 'Seeded agent card', last_frame_url: null, viewers: 2, current_step: { title: 'Working' } }] },
        now,
    })}</main></body></html>`;
    const server = http.createServer((req, res) => {
        if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
        if (req.url === '/css/today.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'today.css'))); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'today-focus-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [390, 1280]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 844 : 900 });
            await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 10000 });
            const seed = JSON.parse(await page.evaluate(`JSON.stringify({ ev: document.querySelectorAll('.td-ev-link').length, agent: document.querySelectorAll('.td-agent-link').length })`));
            assert.ok(seed.ev >= 1 && seed.agent >= 1, 'seeded event and agent cards rendered');
            for (const sel of ['.td-ev-link', '.td-agent-link']) {
                const before = await page.evaluate(`getComputedStyle(document.querySelector('${sel}')).outlineStyle`);
                let focused = false;
                for (let i = 0; i < 200 && !focused; i++) {
                    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    focused = await page.evaluate(`!!(document.activeElement && document.activeElement.matches('${sel}'))`);
                }
                assert.ok(focused, `${sel} is a keyboard stop at ${width}px`);
                const ring = JSON.parse(await page.evaluate(`(() => { const s = getComputedStyle(document.activeElement); const m = String(s.outlineColor).match(/^rgba?\\(\\s*\\d+[,\\s]+\\d+[,\\s]+\\d+(?:\\s*[,/]\\s*([\\d.]+))?\\s*\\)$/); return JSON.stringify({ style: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset, color: s.outlineColor, alpha: m ? (m[1] === undefined ? 1 : Number(m[1])) : 0 }); })()`));
                assert.ok(before === 'none' || before === 'hidden', `${sel} has no ring before focus at ${width}px`);
                assert.strictEqual(ring.style, 'solid', `${sel} shows a solid focus ring at ${width}px`);
                assert.ok(parseFloat(ring.width) >= 2, `${sel} ring is at least 2px at ${width}px`);
                assert.ok(ring.alpha > 0, `${sel} ring is actually visible at ${width}px (${ring.color})`);
            }
            await page.close();
        }
        console.log('home-focus-chrome: seeded event and agent cards show keyboard rings at 390 and 1280');
    } finally { await browser.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
