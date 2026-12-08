const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, it } = require('node:test');
const esbuild = require('esbuild');
const nunjucks = require('nunjucks');
const { chromium, webkit } = require('playwright');
const { PNG } = require('pngjs');
const stylus = require('stylus');
const { productionCss, renderRankingFixture, root } = require('./helpers/ranking_template_fixture');

const ui = path.join(root, 'packages/ui-default');
const engines = process.env.AVATAR_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
const browsers = {};
const navBottom = 88;
let program;
let reference;
let styles;

before(async () => {
    program = esbuild.buildSync({ entryPoints: [path.join(ui, 'components/avatar_gold.ts')],
        bundle: true, format: 'iife', globalName: 'Gold', write: false }).outputFiles[0].text;
    reference = esbuild.buildSync({ entryPoints: [path.join(ui, 'components/avatar_gold_drawing.ts')],
        bundle: true, format: 'iife', globalName: 'ClassicRim', write: false }).outputFiles[0].text;
    styles = productionCss() + stylus.render(fs.readFileSync(path.join(ui, 'components/avatar_gold.page.styl'), 'utf8'));
    for (const [name, engine] of Object.entries(engines)) {
        browsers[name] = await engine.launch({ executablePath: name === 'chromium' ? process.env.AVATAR_CHROMIUM_PATH : undefined });
    }
});
after(() => Promise.all(Object.values(browsers).map(browser => browser.close())));

function renderProfile() {
    const env = new nunjucks.Environment([{
        getSource(name) {
            const fixtures = {
                'layout/basic.html': '{% block content %}{% endblock %}',
                'components/home.html': '{% macro render_sidebar() %}{% endmacro %}',
            };
            return fixtures[name] ? { src: fixtures[name], path: name, noCache: true } : null;
        },
    }, new nunjucks.FileSystemLoader(path.join(ui, 'templates'))]);
    env.addFilter('markdown', value => value);
    const user = { _id: 1, uname: '测试学员', hasPerm: () => false, hasPriv: () => false };
    return env.render('user_detail.html', {
        udoc: user, handler: { user }, PRIV: {}, perm: {}, UiContext: {}, Math, Object,
        _: value => Object.assign(new String(value), { format: () => value }),
        datetimeSpan: () => '', set: () => '', findSubModule: () => [],
        nothing: { render: () => '' }, assetUrl: () => '', avatarUrl: () => '/avatar.svg', url: () => '#',
    });
}

async function avatarPage(t, engine, kind) {
    const page = await browsers[engine].newPage({ viewport: { width: 1280, height: 600 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    t.after(() => page.close());
    const content = kind === 'ranking' ? renderRankingFixture('ranking') : renderProfile();
    await page.route('https://avatar.test/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/effects') return route.fulfill({ json: { users: [{ uid: 1, badgeCount: 5, effect: 'electric-arc' }] } });
        if (url.pathname === '/avatar.svg') return route.fulfill({ contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#557788"/></svg>' });
        if (url.pathname !== '/') return route.fulfill({ status: 204 });
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html class="layout--basic page--${kind}"><style>${styles}
            #cover { position:fixed; z-index:200; inset:0 0 auto; height:${navBottom}px; background:white }
            main { padding:260px 0 800px } </style><body><nav id="cover"></nav><main>${content}</main></body></html>` });
    });
    await page.goto('https://avatar.test/');
    await page.addScriptTag({ content: program });
    const image = page.locator('img[data-badge-avatar-uid="1"]').first();
    await image.evaluate(img => img.decode());
    return { page, image };
}

function difference(a, b, x0, y0, x1, y1) {
    let count = 0;
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(a.height, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(a.width, Math.ceil(x1)); x++) {
            const i = (y * a.width + x) * 4;
            if ([0, 1, 2].some(k => Math.abs(a.data[i + k] - b.data[i + k]) > 8)) count++;
        }
    }
    return count;
}

for (const engine of Object.keys(engines)) {
    for (const kind of ['user_detail', 'ranking']) {
        it(`${engine} keeps the ${kind} gold rim on the portrait and behind the navigation during scroll`, async t => {
            const { page, image } = await avatarPage(t, engine, kind);
            const geometry = await image.boundingBox();
            assert.ok(kind === 'ranking' ? geometry.width <= 32 : geometry.width >= 100);
            const stops = [150, navBottom - geometry.height / 3, navBottom - geometry.height * 2 / 3, 180];
            async function visit(top) {
                const box = await image.boundingBox();
                await page.mouse.wheel(0, Math.round(box.y - top));
                await page.waitForFunction(({ el, top }) => Math.abs(el.getBoundingClientRect().top - top) < 1.5,
                    { el: await image.elementHandle(), top });
                await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
                return PNG.sync.read(await page.screenshot({ scale: 'css' }));
            }
            const baseline = [];
            for (const top of stops) baseline.push(await visit(top));
            await page.evaluate(() => { Gold.installAvatarGoldEffects('/effects'); });
            await page.waitForFunction(() => document.querySelector('[data-avatar-gold-active], .avatar-gold-layer canvas'));
            for (const [i, top] of stops.entries()) {
                const shot = await visit(top);
                const { x, y, width, height } = await image.boundingBox();
                const ref = baseline[i];
                const navPixels = difference(ref, shot, x - 6, 0, x + width + 6, navBottom);
                assert.equal(navPixels, 0, 'the opaque navigation must cover every pixel of the gold');
                const visibleRim = difference(ref, shot, x + width / 2 - 5, y + height - 1, x + width / 2 + 5, y + height + 6);
                assert.ok(visibleRim > 4, `the bottom rim remains attached at avatar top ${top} (${visibleRim} changed pixels)`);
                assert.equal(difference(ref, shot, x + width / 2 - 2, y + height / 2 - 2,
                    x + width / 2 + 2, y + height / 2 + 2), 0, 'the portrait itself remains unobstructed');
            }
        });
    }
}


for (const engine of Object.keys(engines)) {
    for (const kind of ['user_detail', 'ranking']) {
        it(`${engine} paints the original ${kind} rim at every quarter turn and its stationary phase`, async t => {
            const { page, image } = await avatarPage(t, engine, kind);
            await image.scrollIntoViewIfNeeded();
            await page.addScriptTag({ content: reference });
            // Hand the renderer exact RAF timestamps while letting layout, network
            // and native paints run normally in each browser.
            await page.evaluate(() => {
                // A series of getImageData calls makes Chromium switch only the
                // repeatedly sampled canvas to a different raster backend.
                // Use the same readback backend for the reference and live rim.
                const nativeContext = HTMLCanvasElement.prototype.getContext;
                HTMLCanvasElement.prototype.getContext = function (kind, options) {
                    return nativeContext.call(this, kind, kind === '2d' ? { ...options, willReadFrequently: true } : options);
                };
                window.rimTime = 4800;
                const nativeFrame = window.requestAnimationFrame.bind(window);
                window.requestAnimationFrame = cb => nativeFrame(() => cb(window.rimTime));
                Object.defineProperty(performance, 'now', { configurable: true, value: () => window.rimTime });
                window.removeRims = Gold.installAvatarGoldEffects('/effects');
            });
            const box = await image.boundingBox();
            const dpr = await page.evaluate(() => Math.min(devicePixelRatio, 2));
            await page.waitForFunction(() => [...document.querySelectorAll('canvas[data-avatar-gold-rim]')].some(c => c.getBoundingClientRect().width));
            const phases = [{ millis: 4800, seconds: 2.8 }, { millis: 6000, seconds: 2.8 },
                ...[9600, 10800, 12000, 13200, 14400].map(millis => ({ millis, seconds: millis / 1000 }))];
            for (const [index, { millis, seconds }] of phases.entries()) {
                if (index === 2) await page.emulateMedia({ reducedMotion: 'no-preference' });
                const diff = await image.evaluate(async (img, { millis, seconds, dpr }) => {
                    window.rimTime = millis;
                    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))));
                    const rect = img.getBoundingClientRect();
                    const pad = ClassicRim.GOLD_AVATAR_PADDING;
                    const target = [...document.querySelectorAll('canvas[data-avatar-gold-rim]')].find(c => {
                        const b = c.getBoundingClientRect();
                        return Math.abs((b.left + b.right - rect.left - rect.right) / 2) < 1
                            && Math.abs((b.top + b.bottom - rect.top - rect.bottom) / 2) < 1;
                    });
                    if (!target) throw Error('Missing local rim canvas for the portrait');
                    const expected = document.createElement('canvas');
                    expected.width = Math.ceil((rect.width + 2 * pad) * dpr);
                    expected.height = Math.ceil((rect.height + 2 * pad) * dpr);
                    const ctx = expected.getContext('2d');
                    ctx.scale(dpr, dpr);
                    ctx.translate(pad, pad);
                    ClassicRim.drawGoldAvatarBorder(ctx, seconds, { width: rect.width, height: rect.height,
                        radii: Array.from({ length: 4 }, () => ({ x: rect.width / 2, y: rect.height / 2 })) });
                    window.classicSample = expected;
                    const actual = target.getContext('2d').getImageData(0, 0, target.width, target.height).data;
                    const wanted = ctx.getImageData(0, 0, expected.width, expected.height).data;
                    let mismatch = 0;
                    let visible = 0;
                    for (let i = 0; i < wanted.length; i += 4) {
                        if (wanted[i + 3] > 0) visible++;
                        if (wanted[i] !== actual[i] || wanted[i + 1] !== actual[i + 1]
                            || wanted[i + 2] !== actual[i + 2] || wanted[i + 3] !== actual[i + 3]) mismatch++;
                    }
                    return { mismatch, visible, actualSize: [target.width, target.height], expectedSize: [expected.width, expected.height] };
                }, { millis, seconds, dpr });
                assert.deepEqual(diff.actualSize, diff.expectedSize);
                assert.ok(diff.visible > box.width * dpr, 'the reference contains a visible rim');
                assert.equal(diff.mismatch, 0, `original colors, alpha, outline and highlights at ${seconds}s`);
            }
            // Also check the composited result: an accurate bitmap with a stray
            // shadow, visual offset or incorrect opacity is still the wrong rim.
            const actual = PNG.sync.read(await page.screenshot({ scale: 'css' }));
            await image.evaluate(img => {
                window.removeRims();
                const rect = img.getBoundingClientRect();
                const pad = ClassicRim.GOLD_AVATAR_PADDING;
                Object.assign(window.classicSample.style, { position: 'fixed', pointerEvents: 'none', zIndex: '100',
                    left: (rect.left - pad) + 'px', top: (rect.top - pad) + 'px',
                    width: (rect.width + 2 * pad) + 'px', height: (rect.height + 2 * pad) + 'px' });
                document.body.append(window.classicSample);
            });
            const original = PNG.sync.read(await page.screenshot({ scale: 'css' }));
            assert.equal(difference(actual, original, box.x - 6, box.y - 6, box.x + box.width + 6, box.y + box.height + 6),
                0, 'the original rim lands at the same visible pixels');
        });
    }
}

for (const engine of Object.keys(engines)) {
    it(`${engine} follows all four edges of a fractional-size avatar while scrolling`, async t => {
        const { page, image } = await avatarPage(t, engine, 'ranking');
        await image.evaluate(img => {
            const host = document.createElement('div');
            Object.assign(host.style, { position: 'absolute', width: '100px', top: '260px', left: '120px' });
            document.body.append(host);
            host.append(img);
            Object.assign(img.style, { display: 'block', width: '24.49px', height: '24.49px', margin: '.49px' });
            Gold.installAvatarGoldEffects('/effects');
        });
        await page.waitForFunction(img => img.parentElement.querySelector('canvas[data-avatar-gold-rim]')?.style.visibility === 'visible',
            await image.elementHandle());
        const measurements = [];
        for (const scroll of [0, 96]) {
            await page.evaluate(y => window.scrollTo(0, y), scroll);
            await page.waitForFunction(y => Math.abs(window.scrollY - y) < 1, scroll);
            measurements.push(await image.evaluate(img => {
                const rect = img.getBoundingClientRect();
                const rim = img.parentElement.querySelector('canvas[data-avatar-gold-rim]').getBoundingClientRect();
                return { top: rect.top, width: rect.width, padding: [
                    rect.left - rim.left, rect.top - rim.top, rim.right - rect.right, rim.bottom - rect.bottom,
                ] };
            }));
        }
        assert.ok(Math.abs(measurements[0].top - measurements[1].top - 96) <= 1 / 32, 'the avatar moved during the check');
        for (const { width, padding } of measurements) {
            assert.ok(Math.abs(width - 24.49) <= 1 / 32, 'the browser laid out a fractional width');
            assert.ok(padding.every(edge => Math.abs(edge - 6) <= 1 / 32), `expected 6px at every edge, found ${padding}`);
        }
    });
}
