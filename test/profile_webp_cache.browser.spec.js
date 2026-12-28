const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { chromium, webkit } = require('playwright');

function bundle(file, globalName) {
    return buildSync({
        entryPoints: [path.join(__dirname, '../packages/ui-default', file)],
        bundle: true, write: false, format: 'iife', globalName, define: { 'process.env.NODE_ENV': '"production"' },
    }).outputFiles[0].text;
}
const worker = bundle('service-worker.ts');
const warmup = bundle('utils/background-video-warmup.ts', 'Warmup');
const player = bundle('components/profile_webp.ts', 'Player');

// Two tiny frames plus XMP metadata so a real decoder reads a multi-part download.
function animation(version) {
    const frames = Buffer.from('UklGRqgAAABXRUJQVlA4WAoAAAASAAAADwAABwAAQU5JTQYAAAAAAAAAAABBTk1GTAAAAAAAAAAAAA8AAAcAAPAAAAJWUDhMNAAAAC8PwAEQFyAWTPGwQ0ggkAS71bICgSSc/WnGUZC2AVPju8oDVPoPgmyb3d+kpjeI6H8MPQBBTk1GKAAAAAIAAAAAAAsAAAcAAPAAAABWUDhMDwAAAC8LwAEABxDR//4HIqL/AQA=', 'base64');
    const xmp = Buffer.alloc(8 + 1024 * 1024, 32);
    xmp.write('XMP ');
    xmp.writeUInt32LE(xmp.length - 8, 4);
    xmp.write(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${version}</x:xmpmeta>`, 8);
    frames.writeUInt32LE(frames.length + xmp.length - 8, 4);
    frames[20] |= 4;
    return Buffer.concat([frames, xmp]);
}

const engines = process.env.BADGE_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
for (const [name, engine] of Object.entries(engines)) {
    it(`${name} warms protected WebP bytes once, rechecks access across profile visits and invalidates a replacement`, async (t) => {
        const scope = '42:python';
        const route = '/d/python/badge/8/background-video';
        const catalog = '/d/python/background-video-warmup';
        let version = 1, body = animation(version), authorized = 0, downloaded = 0, fallback = 0, revoked = false;
        const source = () => `${route}?v=${version}`;
        const server = http.createServer((req, res) => {
            res.setHeader('Cache-Control', 'private, no-store');
            const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
            if (req.url === '/sw.js') return res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(worker);
            if (req.url === catalog) return json({ scope, items: [{ kind: 'webp', url: source(), poster: '' }] });
            if (req.url === source()) {
                if (req.headers['x-hydro-media-cache'] !== 'resolve-v1') {
                    fallback++;
                    return res.writeHead(403).end();
                }
                authorized++;
                if (revoked) return res.writeHead(403).end();
                return json({ mediaCache: {
                    version: String(version).repeat(64), scope: 'a'.repeat(64), type: 'image/webp', size: body.length,
                    url: `/asset.webp?signature=${authorized}`,
                } });
            }
            if (req.url.startsWith('/asset.webp?')) {
                const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
                const start = range ? Number(range[1]) : 0;
                const end = range ? Number(range[2]) : body.length - 1;
                downloaded += end - start + 1;
                if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${body.length}`);
                return res.writeHead(range ? 206 : 200, { 'Content-Type': 'image/webp' }).end(body.subarray(start, end + 1));
            }
            const banner = req.url === '/profile' ? `<div style="width:160px;height:80px" data-background-webp-src="${source()}"></div>` : '';
            return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><body>${banner}</body>`);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => server.close());
        const origin = `http://127.0.0.1:${server.address().port}`;
        const browser = await engine.launch({ executablePath: name === 'chromium' ? process.env.HERO_CHROMIUM_PATH : undefined });
        t.after(() => browser.close());
        const page = await browser.newPage();
        page.setDefaultTimeout(10000);
        await page.goto(origin);
        await page.addScriptTag({ content: warmup });
        await page.evaluate(async (config) => {
            window.UiContext = { backgroundVideoWarmup: config };
            await navigator.serviceWorker.register('/sw.js');
            await navigator.serviceWorker.ready;
            Warmup.startBackgroundVideoWarmup(config);
        }, { scope, catalog });
        await page.waitForFunction(({ scope, url }) => (
            JSON.parse(sessionStorage.getItem(`onebyone-background-webp-ready:v1:${scope}`) || '{}')[url] > 0
        ), { scope, url: origin + source() });
        assert.equal(await page.locator('img,video,canvas').count(), 0, 'warming does not play hidden media');
        assert.equal(authorized, 1);
        assert.equal(downloaded, body.length);
        const show = async () => {
            await page.addScriptTag({ content: player });
            await page.evaluate(() => Player.bindProfileWebp(document.querySelector('[data-background-webp-src]')));
            await page.waitForSelector('.profile-background-webp');
        };
        await page.goto(origin + '/profile');
        await show();
        await page.reload();
        await show();
        assert.equal(authorized, 3, 'each visible visit resolves a fresh signed URL');
        assert.equal(downloaded, body.length, 'both visits reuse the previously warmed body');
        version++;
        body = animation(version);
        await page.reload();
        await show();
        assert.equal(authorized, 4);
        assert.equal(downloaded, 2 * body.length, 'replacement media bypasses previous bytes');
        assert.equal(fallback, 0);
        revoked = true;
        const status = await page.evaluate(async url => (await fetch(url)).status, source());
        assert.equal(status, 403, 'warm bytes cannot bypass revoked access');
        assert.equal(authorized, 5);
        assert.equal(downloaded, 2 * body.length);
    });
}
