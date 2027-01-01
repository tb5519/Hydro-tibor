const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const nunjucks = require('nunjucks');
const stylus = require('stylus');

let playwright;
for (const location of [process.env.HERO_PLAYWRIGHT_MODULE, 'playwright',
    path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')].filter(Boolean)) {
    try { playwright = require(location); break; } catch { /* Optional browser runtime. */ }
}
const executablePath = [process.env.HERO_CHROMIUM_PATH, playwright?.chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find((entry) => entry && fs.existsSync(entry));
const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(root, 'packages/ui-default/templates')), { autoescape: true });
env.addFilter('json', JSON.stringify);
env.addFilter('jsesc', (value) => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
const template = read('packages/ui-default/templates/main.html').replace('{% extends "layout/basic.html" %}', '');
let browser;
before(async () => { if (executablePath) browser = await playwright.chromium.launch({ executablePath, headless: true }); });
after(async () => { await browser?.close(); });
const test = (name, fn) => it(name, { skip: !executablePath && 'Install Playwright and Chromium' }, fn);
const theme = read('packages/ui-default/public/theme-4.58.0-beta.21.css');
const css = process.env.HERO_USE_BUILT_CSS ? '' : stylus.render(read('packages/ui-default/pages/home_popout.page.styl'))
    + stylus(`rupture.desktop-cutoff = ${require('../packages/ui-default/breakpoints.json').desktop}px\n`
        + read('packages/ui-default/pages/student_schedule.page.styl')).use(require('rupture')()).render();
const artwork = (mobile) => `<svg xmlns="http://www.w3.org/2000/svg" width="${mobile ? 1200 : 3600}" height="${mobile ? 1500 : 1080}">
  <rect x="${mobile ? 60 : 360}" y="${mobile ? 120 : 140}" width="${mobile ? 1080 : 2880}" height="${mobile ? 1260 : 800}" rx="34" fill="#e0f2fe"/>
  <path d="${mobile ? 'M650 800h400v600H650z' : 'M2900 300h560v640H2900z'}" fill="#f4b84a"/>
</svg>`;

async function fixture({ width = 1440, mobile = true, layout = 'popout', broken = '', video = false, image = true, dashboard = {}, holdPoster } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 1050 } });
    page.setDefaultTimeout(5000);
    const requests = []; const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (holdPoster) await page.addInitScript(() => {
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function () {
            await decode.call(this);
            if (!this.matches('.ui-v2-home__hero-poster')) return;
            await new Promise((resolve, reject) => {
                window.finishPoster = (fail) => fail ? reject(new Error('decode failed')) : resolve();
            });
        };
    });
    await page.route('https://hero.test/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/video.mp4') { requests.push(pathname); return route.fulfill({ contentType: 'video/mp4', body: '' }); }
        if (pathname === '/desktop.svg' || pathname === '/mobile.svg' || pathname === '/cover.svg') {
            requests.push(pathname);
            if (holdPoster) await holdPoster;
            if (broken === 'all' || (broken === 'mobile' && pathname === '/mobile.svg')) return route.fulfill({ status: 404, body: '' });
            return route.fulfill({ contentType: 'image/svg+xml', body: artwork(pathname === '/mobile.svg') });
        }
        const body = env.renderString(template, {
            homePoster: { layout, image: image ? '/desktop.svg' : '', mobileImage: mobile ? '/mobile.svg' : '', video: video ? '/video.mp4' : '', videoPoster: video ? '/cover.svg' : '' },
            pointLottery: { enabled: true, points: 100, cost: 50, prizes: [] }, contents: [], _: (text) => text, url: (name) => `/#${name}`,
            ...dashboard,
        });
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html class="layout--basic page--homepage theme--default hasjs"><head><meta charset="utf-8">
            <style>${theme}</style><style>${css}</style></head><body><nav style="position:fixed;top:0;left:0;right:0;height:45px;z-index:100;background:white">OneByOne</nav>
            <div id="panel" class="slideout-panel"><div class="main">${body}<section id="next-card" style="height:100px;background:white">置顶比赛</section></div></div></body></html>` });
    });
    await page.goto('https://hero.test/', { waitUntil: holdPoster ? 'domcontentloaded' : 'load' });
    if (holdPoster) return { page, requests, errors };
    await page.waitForFunction(() => innerWidth < 768 || document.querySelector('.ui-v2-home__hero--poster-ready, .ui-v2-home__hero--art-error')
        || !document.querySelector('.ui-v2-home__hero--poster'));
    return { page, requests, errors };
}

test('the HTML card stays usable until the poster decodes, then fades without moving the actions', async () => {
    for (const [layout, width, fail] of [['popout', 1440, false], ['banner', 1280, false], ['popout', 768, true]]) {
        let release;
        const holdPoster = new Promise(resolve => { release = resolve; });
        const { page, errors } = await fixture({ layout, width, holdPoster });
        const visual = page.locator('.ui-v2-home__hero-visual');
        const poster = page.locator('.ui-v2-home__hero-poster');
        const start = page.getByRole('link', { name: '开始刷题', exact: true });
        try {
            const before = await start.boundingBox();
            const next = await page.locator('#next-card').boundingBox();
            const assertDefault = async () => {
                assert(await visual.locator('.ui-v2-home__hero-code').isVisible());
                assert.equal(await visual.evaluate(el => getComputedStyle(el).opacity), '1');
                assert.equal(await poster.evaluate(el => getComputedStyle(el).opacity), '0');
                const card = layout === 'popout' ? visual : page.locator('.ui-v2-home__hero');
                assert.match(await card.evaluate(el => getComputedStyle(el).backgroundImage), /linear-gradient/);
                assert(await start.evaluate(link => {
                    const box = link.getBoundingClientRect();
                    return link.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
                }), 'the placeholder must not cover the link');
            };
            await assertDefault();
            release();
            await page.waitForFunction(() => !!window.finishPoster);
            await assertDefault();
            await poster.evaluate((el, error) => {
                // Record the transition rather than sampling a brief frame on a busy test runner.
                el.addEventListener('transitionrun', event => {
                    if (event.propertyName === 'opacity') el.dataset.faded = 'true';
                });
                window.finishPoster(error);
            }, fail);
            if (fail) {
                await page.locator('.ui-v2-home__hero--art-error').waitFor();
                await assertDefault();
            } else {
                // Chrome can round the poster to 1 one frame before the placeholder reaches 0.
                await page.waitForFunction(() => getComputedStyle(document.querySelector('.ui-v2-home__hero-poster')).opacity === '1'
                    && getComputedStyle(document.querySelector('.ui-v2-home__hero-visual')).opacity === '0');
                assert.equal(await poster.getAttribute('data-faded'), 'true');
                assert.equal(await visual.evaluate(el => getComputedStyle(el).opacity), '0');
                assert.deepEqual(await start.boundingBox(), before);
                assert.deepEqual(await page.locator('#next-card').boundingBox(), next);
            }
            assert.deepEqual(errors, []);
        } finally { release(); await page.close(); }
    }
});

test('the next lesson shares the first row with the first panel when no contest is pinned', async () => {
    const controller = require('esbuild').transformSync(read('packages/ui-default/components/student_schedule.ts'), {
        loader: 'ts', format: 'iife', globalName: 'ScheduleModule',
    }).code;
    const tdoc = { title: '周赛', docId: '1', rule: 'ioi', duration: 2, pids: [1, 2] };
    for (const [pinned, side] of [[false, 3], [false, 4], [true, 3], [false, 0]]) {
        const contents = [{ width: 12 - side, sections: [['contest', [[tdoc], {}]]] }];
        if (side) contents.push({ width: side, sections: [['problem_search', {}]] });
        const { page } = await fixture({ dashboard: {
            contents, handler: { user: { _id: 10 } }, pinnedContest: pinned ? { tdoc } : null,
            url: (name) => '/' + name, templateExists: () => true, datetimeSpan: () => '12-21',
            model: { contest: { isOngoing: () => pinned, isUpcoming: () => false, isDone: () => !pinned,
                RULES: { ioi: { TEXT: 'IOI' } }, getDisplayAttend: () => 2 } },
        } });
        try {
            // The fixture renders the template without hydro.ts's page-ready hook.
            await page.locator('.section').evaluateAll(nodes => nodes.forEach(node => node.classList.add('visible')));
            const main = page.locator('.ui-v2-home__col--main .section').first();
            const card = page.locator('[data-course-open]');
            const widget = page.locator('.ui-v2-home__col--side .section').first();
            const top = page.locator('.ui-pinned-contest');
            assert.equal(await card.count(), 1);
            assert.equal(await page.locator('[data-course-dialog]').count(), 1);
            assert.equal(await card.isVisible(), false);
            const before = await main.boundingBox();
            if (side && !pinned) assert.equal(before.y, (await widget.boundingBox()).y);
            await page.route('**/classflow_my_schedule?*', (route) => route.fulfill({ json: {
                available: true, month: new URL(route.request().url()).searchParams.get('month'), lessons: [],
                nextLesson: { title: '测试', startAt: '2027-01-05T09:30:00Z', endAt: '2027-01-05T10:30:00Z' },
            } }));
            await page.addScriptTag({ content: controller + ';ScheduleModule.bindStudentSchedule(document);' });
            await card.waitFor({ state: 'visible' });
            for (const width of [1440, 1024, 1000, 768, 390, 1280]) {
                await page.setViewportSize({ width, height: 900 });
                // WebKit may reserve a scrollbar at the breakpoint. Match the actual grid.
                const desktop = await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() =>
                    resolve(matchMedia('(min-width: 1000px)').matches))));
                const [mainBox, cardBox, sideBox, pinBox] = await Promise.all([
                    main.boundingBox(), card.boundingBox(), side && widget.boundingBox(), pinned && top.boundingBox(),
                ]);
                if (side && desktop) {
                    assert.equal(cardBox.y, (pinned ? pinBox : mainBox).y, 'the left and right cards start together');
                    assert.equal(cardBox.x, sideBox.x);
                    assert.equal(cardBox.width, sideBox.width);
                    assert(cardBox.x >= mainBox.x + mainBox.width && sideBox.y >= cardBox.y + cardBox.height);
                    if (pinned) assert.equal(mainBox.y, sideBox.y);
                    else if (width === 1440) assert.equal(mainBox.y, before.y, 'loading the lesson cannot push the main column down');
                } else {
                    if (width < 600) {
                        const hero = await page.locator('.ui-v2-home__hero').boundingBox();
                        assert.equal(cardBox.x, hero.x);
                        assert.equal(cardBox.width, hero.width);
                    } else assert.equal(cardBox.width, mainBox.width);
                    assert(cardBox.y + cardBox.height <= mainBox.y);
                    if (pinned) assert(pinBox.y + pinBox.height <= cardBox.y);
                }
            }
            await card.click();
            assert(await page.locator('[data-course-dialog]').isVisible());
            await page.locator('[data-course-close]').click();
            await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
            assert.equal(await card.isVisible(), false);
            if (side && !pinned) assert.equal((await main.boundingBox()).y, (await widget.boundingBox()).y);
        } finally { await page.close(); }
    }
});

test('popout artwork preserves its ratio, aligns the core and leaves buttons clickable across screen sizes', async () => {
    for (const width of [1920, 1440, 1280, 1024, 768]) {
        const { page, requests, errors } = await fixture({ width });
        try {
            const geometry = await page.evaluate(() => {
                const hero = document.querySelector('.ui-v2-home__hero');
                const art = hero.querySelector('img');
                const box = (e) => e.getBoundingClientRect().toJSON();
                return { nav: box(document.querySelector('nav')), hero: box(hero), art: box(art), copy: box(hero.querySelector('.ui-v2-home__hero-text')),
                    title: box(hero.querySelector('h1')), actions: box(hero.querySelector('.ui-v2-home__hero-actions')),
                    core: box(document.querySelector('.ui-v2-home')), next: box(document.querySelector('#next-card')),
                    scroll: document.documentElement.scrollWidth, viewport: innerWidth,
                    background: getComputedStyle(hero).backgroundColor, fit: getComputedStyle(art).objectFit,
                    bottomMargin: parseFloat(getComputedStyle(hero).marginBottom) };
            });
            assert(Math.abs(geometry.art.width / geometry.art.height - (width < 768 ? 0.8 : 10 / 3)) < 0.01, `${width}: aspect ratio`);
            assert.equal(geometry.background, 'rgba(0, 0, 0, 0)');
            assert.equal(geometry.fit, 'contain');
            assert(geometry.scroll <= geometry.viewport, `${width}: horizontal overflow`);
            const centralFrameTop = geometry.hero.y + geometry.art.height * 140 / 1080;
            const previousTopGap = 3 + geometry.art.height * 140 / 1080;
            assert(Math.abs(centralFrameTop - geometry.nav.bottom - previousTopGap / 2) <= 1,
                `${width}: visible space above the central frame is halved`);
            assert(geometry.hero.y + geometry.art.height * 80 / 1080 >= geometry.nav.bottom,
                `${width}: the top artwork safe area remains below the fixed navigation`);
            assert(Math.abs(geometry.art.y - geometry.hero.y) <= 1 && Math.abs(geometry.art.bottom - geometry.hero.bottom) <= 1,
                `${width}: the complete artwork remains inside the hero height`);
            assert(geometry.art.bottom - geometry.art.height * 40 / 1080 <= geometry.next.y,
                `${width}: the next section does not cover the bottom artwork safe area`);
            const coreWidth = geometry.art.width * 0.8;
            assert(Math.abs(geometry.bottomMargin + coreWidth * 0.01) <= 1,
                `${width}: bottom clearance is reduced by about one percent of the central frame width`);
            assert(geometry.title.y >= geometry.copy.y - 1 && geometry.actions.bottom <= geometry.copy.bottom + 1, `${width}: copy exceeds design safe area`);
            if (width >= 768) assert(Math.abs(geometry.hero.x + geometry.hero.width * 0.1 - geometry.core.x - parseFloat(await page.locator('.ui-v2-home').evaluate(e => getComputedStyle(e).paddingLeft))) < 1);
            assert.deepEqual(requests, [width < 768 ? '/mobile.svg' : '/desktop.svg'], 'only the selected responsive image is downloaded');
            await page.getByRole('button', { name: '积分抽奖', exact: true }).click();
            assert.equal(await page.locator('[data-point-lottery]').evaluate(e => e.hidden), false);
            await page.locator('[data-point-lottery-close][aria-label="关闭"]').click();
            await page.getByRole('link', { name: '在线IDE', exact: true }).click();
            assert(page.url().endsWith('#online_ide'));
            assert.deepEqual(errors, []);
            if ([1440, 375].includes(width)) await page.screenshot({ path: path.join(os.tmpdir(), `onebyone-home-popout-${width}.png`) });
        } finally { await page.close(); }
    }
});

test('mobile homepage matches the default with no poster downloads in every configured mode', async () => {
    const snapshot = (page) => page.evaluate(() => {
        const hero = document.querySelector('.ui-v2-home__hero');
        const properties = ['backgroundImage', 'borderRadius', 'padding', 'minHeight', 'display', 'aspectRatio', 'marginTop', 'marginBottom'];
        const style = getComputedStyle(hero);
        return { width: hero.getBoundingClientRect().width, height: hero.getBoundingClientRect().height,
            style: properties.map(key => style[key]),
            visual: ['display', 'opacity'].map(key => getComputedStyle(hero.querySelector('.ui-v2-home__hero-visual'))[key]),
            copy: hero.querySelector('.ui-v2-home__hero-text').getBoundingClientRect().height };
    });
    for (const width of [767, 640, 390, 375, 320]) {
        const baseline = await fixture({ width, layout: 'banner', image: false });
        const expected = await snapshot(baseline.page);
        await baseline.page.close();
        for (const options of [{ layout: 'popout' }, { layout: 'banner' }, { layout: 'banner', video: true }, { layout: 'banner', image: false, video: true }]) {
            const { page, requests, errors } = await fixture({ width, ...options });
            try {
                await page.waitForLoadState('networkidle');
                assert.deepEqual(await snapshot(page), expected, `${width}: same presentation as the unconfigured homepage`);
                assert.deepEqual(requests, [], 'neither desktop/mobile artwork nor homepage video is requested');
                assert.equal(await page.locator('.ui-v2-home__hero-art').isVisible(), false);
                assert.equal(await page.locator('.ui-v2-home__hero-media').isVisible(), false);
                assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
                await page.getByRole('button', { name: '积分抽奖', exact: true }).click();
                assert.equal(await page.locator('[data-point-lottery]').evaluate(e => e.hidden), false);
                await page.locator('[data-point-lottery-close][aria-label="关闭"]').click();
                await page.getByRole('link', { name: '开始刷题', exact: true }).click();
                assert(page.url().endsWith('#problem_main'));
                assert.deepEqual(errors, []);
                if (width === 375 && options.layout === 'popout') await page.screenshot({ path: path.join(os.tmpdir(), 'onebyone-home-mobile-default-375.png') });
            } finally { await page.close(); }
        }
    }
});

test('resizing a mobile homepage loads desktop artwork only when needed and returns to the default', async () => {
    const { page, requests } = await fixture({ width: 375 });
    try {
        assert.deepEqual(requests, []);
        await page.setViewportSize({ width: 1440, height: 1050 });
        await page.waitForFunction(() => document.querySelector('img.ui-v2-home__hero-poster').naturalWidth === 3600);
        assert.deepEqual(requests, ['/desktop.svg']);
        assert.equal(await page.locator('.ui-v2-home__hero-art').isVisible(), true);
        await page.setViewportSize({ width: 375, height: 1050 });
        assert.equal(await page.locator('.ui-v2-home__hero-art').isVisible(), false);
        assert.equal(await page.locator('.ui-v2-home__hero-visual').evaluate(e => getComputedStyle(e).opacity), '1');
        assert.deepEqual(requests, ['/desktop.svg']);
    } finally { await page.close(); }
});

test('failed desktop artwork still keeps navigation usable', async () => {
    const { page, errors } = await fixture({ broken: 'all' });
    try {
        assert.equal(await page.locator('.ui-v2-home__hero-art').isVisible(), false);
        const fallbackSpacing = await page.locator('.ui-v2-home__hero').evaluate((hero) => {
            const style = getComputedStyle(hero);
            return { top: parseFloat(style.marginTop), bottom: parseFloat(style.marginBottom) };
        });
        assert.deepEqual(fallbackSpacing, { top: 0, bottom: 22 }, 'failed images retain ordinary card spacing');
        const card = await page.locator('.ui-v2-home__hero-visual').boundingBox();
        const panel = await page.locator('.ui-v2-home__hero-panel').boundingBox();
        assert(panel.y > card.y && panel.y + panel.height < card.y + card.height);
        await page.getByRole('link', { name: '开始刷题', exact: true }).click();
        assert(page.url().endsWith('#problem_main'));
        assert.deepEqual(errors, []);
    } finally { await page.close(); }
});

test('legacy banners and videos retain their presentation, and popout uses only static art', async () => {
    for (const options of [{ layout: 'banner' }, { layout: 'banner', video: true }, { layout: 'popout', video: true }, { layout: 'popout', image: false }]) {
        const { page } = await fixture(options);
        try {
            const popout = options.layout === 'popout' && options.image !== false;
            assert.equal(await page.locator('.ui-v2-home__hero--popout').count(), popout ? 1 : 0);
            assert.equal(await page.locator('[data-loop-background]').count(), options.video && !popout ? 1 : 0);
            if (!popout && options.image !== false) assert.equal(await page.locator('.ui-v2-home__hero').evaluate(e=>getComputedStyle(e).overflow), 'hidden');
        } finally { await page.close(); }
    }
});
