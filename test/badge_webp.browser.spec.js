const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const nunjucks = require('nunjucks');
const { chromium, webkit } = require('playwright');
const { PNG } = require('pngjs');

const root = path.resolve(__dirname, '..');
const ui = path.join(root, 'packages/ui-default');
const templates = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ui, 'templates')), { autoescape: true });
const edit = fs.readFileSync(path.join(root, 'addons/badge-for-hydrooj/templates/badge_edit.html'), 'utf8');
const profile = fs.readFileSync(path.join(ui, 'templates/user_detail.html'), 'utf8');
const form = edit.match(/<section class="badge-background-video"[\s\S]*?<\/section>/)[0];
const header = profile.slice(profile.indexOf('<div class="profile-header user-profile-bg'), profile.indexOf('<div class="profile-header__content">'));
const styles = profile.match(/<style>[\s\S]*?<\/style>/)[0];
const script = buildSync({
    entryPoints: [path.join(ui, 'components/background_video.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'Media',
}).outputFiles[0].text;
// 16 × 8, red/blue frames with a transparent left edge over a green still.
const motion = Buffer.from('UklGRqgAAABXRUJQVlA4WAoAAAASAAAADwAABwAAQU5JTQYAAAAAAAAAAABBTk1GTAAAAAAAAAAAAA8AAAcAAPAAAAJWUDhMNAAAAC8PwAEQFyAWTPGwQ0ggkAS71bICgSSc/WnGUZC2AVPju8oDVPoPgmyb3d+kpjeI6H8MPQBBTk1GKAAAAAIAAAAAAAsAAAcAAPAAAABWUDhMDwAAAC8LwAEABxDR//4HIqL/AQA=', 'base64');
const still = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvD8ABAAdQwIj+ByKi/wEA', 'base64');
const mediaUrl = '/badge/7/background-video?v=v2';
const pageHtml = templates.renderString(`${styles}<style>
    body { margin:0; background:#eee }
    .profile-header { position:relative; width:160px; height:80px }
    .profile-header__content { position:relative; width:20px; height:20px; background:white }
    aside { position:absolute; left:176px; top:0; width:64px; height:80px; background:white }
    </style>
    ${header}<div class="profile-header__content"></div></div><aside></aside>${form}`, {
    assetUrl: () => '', badge: { backgroundVideo: mediaUrl, backgroundVideoIsWebp: true, backgroundWebpUploadUrl: '/badge/7/background-webp' },
    profileBackgroundStill: '/still', badgeProfileBackground: { video: mediaUrl, videoIsWebp: true },
});

const engines = process.env.BADGE_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
for (const [name, engine] of Object.entries(engines)) {
    it(`${name} preserves WebP frames, transparency, upload bytes and still fallback`, async (t) => {
        let uploaded, uploadUrl, broken = false;
        const server = http.createServer(async (req, res) => {
            if (req.method === 'POST') {
                uploadUrl = req.url;
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                uploaded = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
                res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true}');
            } else if (req.url === mediaUrl || req.url === '/still') {
                const failed = req.url === mediaUrl && broken;
                res.writeHead(failed ? 404 : 200, { 'Content-Type': 'image/webp', 'Cache-Control': 'no-store' })
                    .end(failed ? '' : req.url === mediaUrl ? motion : still);
            } else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pageHtml);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => server.close());
        const browser = await engine.launch({ executablePath: name === 'chromium' ? process.env.HERO_CHROMIUM_PATH : undefined });
        t.after(() => browser.close());
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${server.address().port}/badge/7/edit`);
        await page.addScriptTag({ content: script });
        await page.evaluate(() => {
            Media.bindBackgroundMedia(document.querySelector('.profile-header'));
            Media.bindBackgroundVideoUpload(document.querySelector('form'), window, {
                navigate() { document.body.dataset.uploaded = 'yes'; },
            });
        });
        await page.waitForSelector('.profile-background-media > .profile-background-webp', { timeout: 5000 });
        assert.equal(await page.locator('canvas.profile-background-webp').count(), 1, 'both engines use buffered frame playback');
        const layer = page.locator('.profile-background-media > .profile-background-webp');
        assert.equal(await layer.evaluate(el => getComputedStyle(el.parentElement).contain), 'paint');
        assert.equal(await layer.evaluate(el => getComputedStyle(el).willChange), 'transform');
        assert.equal(await page.locator('video, [data-loop-background]').count(), 0);
        assert.equal(await page.locator('section img').evaluate(img => img.naturalWidth), 16);
        const input = page.locator('input[type="file"]');
        assert.match(await input.getAttribute('accept'), /image\/webp/);
        await input.setInputFiles({ name: '封面.WeBp', mimeType: 'image/webp', buffer: motion });
        await page.locator('button', { hasText: '替换动态背景' }).click();
        await page.waitForSelector('body[data-uploaded]', { timeout: 5000 });
        assert.equal(uploadUrl, '/badge/7/background-webp');
        assert.equal(uploaded.get('operation'), 'upload_background_video');
        assert.equal(uploaded.has('poster'), false);
        assert.deepEqual(Buffer.from(await uploaded.get('file').arrayBuffer()), motion);
        const snapshot = async () => PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 240, height: 80 } }));
        const pixel = (png, x, y = 40) => [...png.data.subarray((png.width * y + x) * 4, (png.width * y + x) * 4 + 3)];
        const colors = new Set();
        // Headless WebKit can take 20 screenshots before a single 240 ms
        // frame expires. Sample over elapsed time, not screenshot count.
        const until = Date.now() + 3000;
        while (Date.now() < until && colors.size < 2) {
            const png = await snapshot();
            const [r, , b] = pixel(png, 80);
            if (r > 150) colors.add('red');
            if (b > 150) colors.add('blue');
            assert.deepEqual(pixel(png, 10, 10), [255, 255, 255], 'profile content remains above the animation');
            assert.deepEqual(pixel(png, 200), [255, 255, 255], 'sidebar remains visible alongside the animation');
            assert.ok(pixel(png, 10)[1] > 75, 'underlying image at the transparent edge, RGB ' + pixel(png, 10));
            if (colors.size < 2) await new Promise(resolve => setTimeout(resolve, 45));
        }
        assert.equal(colors.size, 2, 'rendered pixels must change without a video player');
        // Exercise browsers where worker creation or bitmap transfer is blocked.
        await page.evaluate(() => {
            Media.disposeBackgroundMedia(document.querySelector('.profile-header'));
            Object.defineProperty(window, 'ImageDecoder', { value: undefined });
            Object.defineProperty(window, 'Worker', { value: class { constructor() { throw Error('blocked'); } } });
            Media.bindBackgroundMedia(document.querySelector('.profile-header'));
        });
        await page.waitForFunction(() => {
            const context = document.querySelector('canvas.profile-background-webp')?.getContext('2d');
            if (!context) return false;
            const [r, , b] = context.getImageData(8, 4, 1, 1).data;
            if (r > 150) window.sawRed = true;
            if (b > 150) window.sawBlue = true;
            return window.sawRed && window.sawBlue;
        }, null, { timeout: 5000 });
        broken = true;
        await page.reload();
        await page.addScriptTag({ content: script });
        await page.evaluate(() => Media.bindBackgroundMedia(document.querySelector('.profile-header')));
        assert.ok(pixel(await snapshot(), 80)[1] > 75, 'the still image remains when WebP fails');
    });
}

it('retains the original MP4 and WebM player and poster markup', () => {
    const context = {
        badge: { backgroundVideo: mediaUrl, backgroundVideoPoster: '/poster' },
        badgeProfileBackground: { video: mediaUrl, videoPoster: '/poster' },
    };
    assert.match(templates.renderString(form, context), /<video[^>]+poster="\/poster"/);
    const html = templates.renderString(header, context);
    assert.match(html, /data-loop-background/);
    assert.match(html, /<video[^>]+poster="\/poster"/);
    assert.doesNotMatch(html, /class="profile-background-webp"/);
});
