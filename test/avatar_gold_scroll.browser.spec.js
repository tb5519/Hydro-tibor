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
let styles;

before(async () => {
    program = esbuild.buildSync({ entryPoints: [path.join(ui, 'components/avatar_gold.ts')],
        bundle: true, format: 'iife', globalName: 'Gold', write: false }).outputFiles[0].text;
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

// Average the painted luminance in narrow sectors of the rim. Comparing each
// sector to itself at other times excludes the background, portrait and text.
function rimLuminance(shot, box, dpr) {
    const sectors = Array.from({ length: 24 }, () => ({ sum: 0, count: 0 }));
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const r = box.width / 2;
    const outer = r + 3.5;
    for (let y = Math.floor((cy - outer) * dpr); y <= (cy + outer) * dpr; y++) {
        for (let x = Math.floor((cx - outer) * dpr); x <= (cx + outer) * dpr; x++) {
            const dx = (x + 0.5) / dpr - cx;
            const dy = (y + 0.5) / dpr - cy;
            const radius = Math.hypot(dx, dy);
            if (radius < r + 0.5 || radius > outer) continue;
            const sector = sectors[Math.floor((Math.atan2(dy, dx) / (2 * Math.PI) + 1) * 24) % 24];
            const i = (y * shot.width + x) * 4;
            sector.sum += 0.21 * shot.data[i] + 0.72 * shot.data[i + 1] + 0.07 * shot.data[i + 2];
            sector.count++;
        }
    }
    return sectors.map(s => s.sum / s.count);
}

for (const engine of Object.keys(engines)) {
    for (const kind of ['user_detail', 'ranking']) {
        it(`${engine} paints a bright arc that travels around the ${kind} portrait`, async t => {
            const { page, image } = await avatarPage(t, engine, kind);
            await image.scrollIntoViewIfNeeded();
            const box = await image.boundingBox();
            const dpr = await page.evaluate(() => devicePixelRatio);
            await page.evaluate(() => { Gold.installAvatarGoldEffects('/effects'); });
            await page.waitForFunction(() => document.querySelector('img[data-avatar-gold-active]'));
            const captureRim = async () => rimLuminance(PNG.sync.read(await page.screenshot()), box, dpr);
            const staticRim = await captureRim();
            await page.waitForTimeout(220);
            const laterRim = await captureRim();
            assert.ok(laterRim.every((value, i) => Math.abs(value - staticRim[i]) < 1),
                'reduced motion freezes the painted rim within rounding noise');
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            const phases = [];
            for (const phase of [0, 0.25, 0.5, 0.75]) {
                await page.evaluate(async phase => {
                    const effects = document.getAnimations().filter(a => a.animationName?.includes('avatar-gold'));
                    if (!effects.length) throw Error('No gold animation for the eligible portrait');
                    for (const effect of effects) {
                        effect.pause();
                        effect.currentTime = phase * Number(effect.effect.getTiming().duration);
                    }
                    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
                }, phase);
                phases.push(await captureRim());
            }
            const contrast = phases[0].map((_, i) => {
                const times = phases.map(p => p[i]);
                return Math.max(...times) - Math.min(...times);
            }).sort((a, b) => b - a);
            // Multiple sectors must change visibly, not just a subpixel edge.
            assert.ok(contrast[5] >= 65, `sixth strongest sector changed by only ${contrast[5].toFixed(1)} luminance levels`);
            const moving = phases.map((p, t) => p.map((value, i) => value - phases[(t + 2) % 4][i]));
            for (let t = 0; t < moving.length; t++) {
                const curr = moving[t];
                const next = moving[(t + 1) % 4];
                const alignment = shift => curr.reduce((sum, v, i) => sum + v * next[(i + shift) % curr.length], 0);
                const quarterTurn = Math.max(alignment(6), alignment(18));
                assert.ok(quarterTurn > Math.abs(alignment(0)) && quarterTurn > 0,
                    'bright and dark sectors travel around the rim rather than flashing in place');
            }
        });
    }
}
