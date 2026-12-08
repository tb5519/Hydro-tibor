const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, it } = require('node:test');
const esbuild = require('esbuild');
const { chromium, webkit } = require('playwright');
const { PNG } = require('pngjs');
const stylus = require('stylus');
const { productionCss, renderRankingFixture, root } = require('./helpers/ranking_template_fixture');

const ui = path.join(root, 'packages/ui-default/components');
const engines = process.env.RANKING_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
const browsers = {};
let program;
let styles;
let installTable;
before(async () => {
    program = esbuild.buildSync({ entryPoints: [path.join(ui, 'ranking_badge_carousel.ts')],
        bundle: true, write: false, format: 'iife', globalName: 'Carousel' }).outputFiles[0].text;
    styles = productionCss() + stylus.render(fs.readFileSync(path.join(ui, 'ranking_badge_carousel.page.styl'), 'utf8'));
    installTable = esbuild.buildSync({ stdin: { resolveDir: ui,
        contents: "import StyledTable from './table/StyledTable'; StyledTable.attachAll(document.body);" },
        alias: { vj: path.dirname(ui) }, bundle: true, write: false }).outputFiles[0].text;
    for (const [name, engine] of Object.entries(engines)) {
        browsers[name] = await engine.launch({ executablePath: name === 'chromium' ? process.env.HERO_CHROMIUM_PATH : undefined });
    }
});
after(() => Promise.all(Object.values(browsers).map(browser => browser.close())));

const mask = (element) => getComputedStyle(element).maskImage || getComputedStyle(element).webkitMaskImage;

async function checkEdgeBlend(page, strip) {
    // Solid contrasting colors let us measure the actual opacity at each edge on either rendering engine.
    const style = await page.addStyleTag({ content: `
        [data-test-edge-sample] { background:blue !important }
        [data-test-edge-sample] > * { visibility:hidden }
        :has(> [data-test-edge-sample]) { background:red !important }
    ` });
    await strip.evaluate(el => el.setAttribute('data-test-edge-sample', ''));
    try {
        const image = PNG.sync.read(await strip.screenshot());
        const blue = (x) => image.data[4 * (Math.floor(image.height / 2) * image.width + x) + 2];
        const fade = Math.min(18, image.width * 0.12);
        for (const x of [n => n, n => image.width - 1 - n]) {
            const edge = blue(x(1));
            const middle = blue(x(Math.floor(fade / 2)));
            const interior = blue(x(Math.ceil(fade) + 1));
            assert.ok(edge < 65 && middle > edge + 30 && interior > middle + 35 && interior > 245,
                `badges must blend into the row across each edge: ${[edge, middle, interior]}`);
        }
    } finally {
        await strip.evaluate(el => el.removeAttribute('data-test-edge-sample'));
        await style.evaluate(el => el.remove());
    }
}

for (const engine of Object.keys(engines)) {
    for (const kind of ['ranking', 'homepage']) {
        it(`${engine} displays all five ${kind} badges, looping only when the row overflows`, async t => {
            const page = await browsers[engine].newPage({ viewport: { width: 1920, height: 900 } });
            t.after(() => page.close());
            page.setDefaultTimeout(4500);
            await page.setContent(`<!DOCTYPE html><html class="page--${kind}" lang="zh"><style>${styles}</style>
                <body>${renderRankingFixture(kind)}</body></html>`);
            await page.addScriptTag({ content: program });
            await page.evaluate(() => Carousel.bindRankingBadgeCarousels(document));
            const strip = page.locator('tr').filter({ has: page.locator('img[data-badge-avatar-uid="5"]') }).locator('[data-ranking-badge-strip]');
            const links = strip.locator('[data-ranking-badge-list] a');
            const copy = strip.locator('[data-ranking-badge-copy]');
            // Five short labels fit inside the actual full ranking's capped
            // page width. The later long-label case uses the same table row.
            await links.evaluateAll(items => items.forEach(item => { item.textContent = item.textContent.replace(/[^\p{Script=Han}]/gu, '').slice(0, 3); }));
            const hrefs = await links.evaluateAll(items => items.map(item => item.getAttribute('href')));
            const titles = await links.allTextContents();
            assert.equal(new Set(hrefs).size, 5);
            assert.doesNotMatch(await strip.innerText(), /\+\s*1/);
            const contained = () => strip.evaluate(el => {
                const box = el.getBoundingClientRect();
                return [...el.querySelectorAll('[data-ranking-badge-list] a')].every(a => {
                    const rect = a.getBoundingClientRect();
                    return rect.left >= box.left - 1 && rect.right <= box.right + 1 && rect.width > 0;
                });
            });
            await page.waitForFunction(el => !el.querySelector('[data-ranking-badge-copy]'), await strip.elementHandle());
            assert.ok(await contained(), 'wide row must show every badge at once');
            assert.equal(await copy.count(), 0);
            assert.equal(await strip.evaluate(mask), 'none', 'a static row shows full badge colors at its edges');

            await page.setViewportSize({ width: 600, height: 900 });
            // Very long badge titles also occur on the full ranking, whose table
            // retains a minimum column width on small viewports.
            await links.evaluateAll(items => items.forEach(item => {
                item.textContent += '学期挑战达成';
            }));
            await copy.waitFor({ state: 'visible' });
            assert.equal(await copy.getAttribute('aria-hidden'), 'true');
            assert.equal(await strip.getByRole('link').count(), 5, 'only the five originals are accessible links');
            const track = strip.locator('[data-ranking-badge-list]');
            await strip.scrollIntoViewIfNeeded();
            assert.match(await strip.evaluate(mask), /linear-gradient/);
            assert.equal(await strip.locator('xpath=parent::*').evaluate(mask), 'none', 'the learner and level stay outside the mask');
            await checkEdgeBlend(page, strip);
            const coverage = await strip.evaluate(el => {
                const real = el.querySelector('[data-ranking-badge-list]');
                const duplicate = el.querySelector('[data-ranking-badge-copy]');
                const animations = [real, duplicate].map(item => item.getAnimations().find(a => a.animationName === 'ranking-badges-to-right'));
                if (animations.some(a => !a)) throw Error('The overflowing strip did not animate');
                animations.forEach(a => a.pause());
                const cycle = Number(animations[0].effect.getTiming().duration);
                const bounds = el.getBoundingClientRect();
                const starts = [];
                let biggestGap = 0;
                for (let i = 0; i <= 40; i++) {
                    animations.forEach(a => { a.currentTime = cycle * (i === 40 ? 0.9999 : i / 40); });
                    starts.push(real.getBoundingClientRect().left);
                    const rects = [...el.querySelectorAll('a')].map(a => a.getBoundingClientRect())
                        .filter(b => b.right > bounds.left && b.left < bounds.right).sort((a, b) => a.left - b.left);
                    let cursor = bounds.left;
                    for (const rect of rects) {
                        biggestGap = Math.max(biggestGap, rect.left - cursor);
                        cursor = Math.max(cursor, rect.right);
                    }
                    biggestGap = Math.max(biggestGap, bounds.right - cursor);
                }
                animations.forEach(a => { a.currentTime = cycle * 0.9999; });
                const visibleCopy = [...duplicate.querySelectorAll('a')].find(a => {
                    const box = a.getBoundingClientRect();
                    return box.left >= bounds.left - 1 && box.right <= Math.min(innerWidth, bounds.right) + 1;
                });
                const box = visibleCopy.getBoundingClientRect();
                document.addEventListener('click', event => {
                    event.preventDefault();
                    el.dataset.clicked = event.target.closest('a')?.getAttribute('href') || '';
                }, { capture: true, once: true });
                return { starts, biggestGap, href: visibleCopy.getAttribute('href'), x: box.left + box.width / 2, y: box.top + box.height / 2 };
            });
            assert.ok(coverage.starts[20] > coverage.starts[0] + 10, 'the badges travel to the right');
            assert.ok(coverage.biggestGap <= 9, `visible blank interval of ${coverage.biggestGap}px`);
            assert.ok(await copy.locator('a').evaluateAll(items => items.every(a => a.tabIndex < 0)));
            await page.mouse.click(coverage.x, coverage.y);
            assert.equal(await strip.getAttribute('data-clicked'), coverage.href, 'a visible copy opens the correct badge');
            assert.match(await strip.evaluate(mask), /linear-gradient/, 'pausing the loop on hover keeps the border soft');
            await page.mouse.move(0, 0);
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.waitForFunction(el => !el.getAnimations({ subtree: true }).some(a => a.animationName === 'ranking-badges-to-right'),
                await strip.elementHandle());
            assert.equal(await strip.evaluate(mask), 'none', 'manual scrolling under reduced motion has no faded links');
            await links.first().focus();
            // macOS WebKit's default keyboard access reaches links with Option+Tab.
            const nextLink = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
            for (let i = 1; i < hrefs.length; i++) await page.keyboard.press(nextLink);
            assert.ok(await links.last().evaluate(link => document.activeElement === link));
            await page.waitForFunction(el => {
                const strip = el.closest('[data-ranking-badge-strip]').getBoundingClientRect();
                const badge = el.getBoundingClientRect();
                return badge.left >= strip.left - 1 && badge.right <= strip.right + 1;
            }, await links.last().elementHandle());
            assert.equal(await links.last().getAttribute('href'), hrefs.at(-1));
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            assert.equal(await strip.evaluate(mask), 'none', 'keyboard focus overrides the animation and edge fade');
            await links.last().evaluate(link => link.blur());
            await page.waitForFunction(el => el.scrollLeft === 0
                && el.querySelector('[data-ranking-badge-list]').getAnimations().some(a => a.animationName === 'ranking-badges-to-right'),
            await strip.elementHandle());
            await page.setViewportSize({ width: 1920, height: 900 });
            await track.evaluate((el, values) => el.querySelectorAll('a').forEach((a, i) => { a.textContent = values[i]; }), titles);
            await page.waitForFunction(el => !el.querySelector('[data-ranking-badge-copy]'), await strip.elementHandle());
            assert.ok(await contained(), 'resizing back restores the static list');
            assert.equal(await strip.evaluate(mask), 'none');
        });
    }

    it(`${engine} sticky ranking header covers the scrolling portrait in light and dark themes`, async t => {
        const page = await browsers[engine].newPage({ viewport: { width: 1280, height: 600 }, reducedMotion: 'reduce' });
        t.after(() => page.close());
        await page.setContent(`<!doctype html><html class="page--ranking"><style>${styles}
            main {padding:200px 0 700px} .nav {height:50px} </style>
            <body><nav class="nav"></nav><main>${renderRankingFixture('ranking')}</main></body>`);
        await page.addScriptTag({ content: installTable });
        const header = page.locator('.ranking-table.section__table-header');
        const image = page.locator('img[data-badge-avatar-uid="3"]');
        await image.evaluate(async img => {
            img.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="red"/></svg>';
            img.style.boxShadow = '0 0 0 3px gold';
            await img.decode();
            const head = document.querySelector('.ranking-table.section__table-header');
            const rect = img.getBoundingClientRect();
            window.scrollBy(0, Math.round(rect.top - parseFloat(getComputedStyle(head).top) - head.offsetHeight + rect.height / 2));
        });
        for (const dark of [false, true]) {
            await page.evaluate(dark => document.documentElement.classList.toggle('theme--dark', dark), dark);
            const h = await header.boundingBox();
            const i = await image.boundingBox();
            assert.ok(i.y < h.y + h.height - 3 && i.y + i.height > h.y + h.height + 3, 'header bisects the portrait');
            const color = await header.evaluate(el => getComputedStyle(el).backgroundColor);
            assert.equal(color, dark ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)');
            const visible = PNG.sync.read(await page.screenshot());
            await image.evaluate(img => { img.style.visibility = 'hidden'; });
            const hidden = PNG.sync.read(await page.screenshot());
            function at(x, y, shot) {
                const offset = 4 * (Math.floor(y) * shot.width + Math.floor(x));
                return [...shot.data.subarray(offset, offset + 3)];
            }
            const x = i.x + i.width / 2;
            assert.deepEqual(at(x, h.y + h.height - 5, visible), at(x, h.y + h.height - 5, hidden),
                'the covered part cannot bleed through the sticky header');
            assert.notDeepEqual(at(x, h.y + h.height + 4, visible), at(x, h.y + h.height + 4, hidden),
                'the uncovered part of the portrait is still visible');
            await image.evaluate(img => img.style.removeProperty('visibility'));
        }
    });
}
