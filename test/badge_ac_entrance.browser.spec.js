const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { before, after, it } = require('node:test');
const esbuild = require('esbuild');
const { chromium, webkit } = require('playwright');
const stylus = require('stylus');

const ui = path.resolve(__dirname, '../packages/ui-default');
const engines = process.env.BADGE_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
const browsers = {};
let program;
let css;

before(async () => {
    css = stylus.render(await fs.readFile(path.join(ui, 'components/badge_ac_effect.page.styl'), 'utf8'));
    // Exercise the real page startup callbacks. The notification tray, dialogs
    // and request utilities are unrelated to a badge-only record.
    const result = await esbuild.build({
        stdin: { resolveDir: ui, contents: `
            export { default as preview } from './pages/badge_edit.page';
            export { default as record } from './pages/record_detail.page';
            export { STATUS } from '@hydrooj/common';
        ` },
        bundle: true, write: false, format: 'iife', globalName: 'BadgePages',
        alias: { 'vj/misc/Page': path.join(ui, 'misc/Page.ts') },
        plugins: [{ name: 'unrelated-page-services', setup(build) {
            build.onResolve({ filter: /^(\.\/notification|vj\/components\/(notification|dialog)|vj\/utils)$/ },
                args => ({ path: args.path, namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                contents: 'export default {}; export class InfoDialog {} export const i18n = null, request = {}, tpl = null, withTransitionCallback = null;',
            }));
        } }],
    });
    program = result.outputFiles[0].text;
    for (const [name, engine] of Object.entries(engines)) {
        const executablePath = name === 'chromium' ? process.env.HERO_CHROMIUM_PATH : undefined;
        browsers[name] = await engine.launch({ executablePath });
    }
});
after(() => Promise.all(Object.values(browsers).map(browser => browser.close())));

for (const engine of Object.keys(engines)) {
    for (const scenario of [
        { entry: 'preview', warm: false },
        { entry: 'record', warm: true },
        { entry: 'preview', warm: true, reduced: true },
    ]) {
        const { entry, warm, reduced = false } = scenario;
        it(`${engine} ${entry} shows the AC artwork with ${reduced ? 'reduced motion' : 'an entrance'} (${warm ? 'warm' : 'delayed'} image)`, async t => {
            const page = await browsers[engine].newPage({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
            t.after(() => page.close());
            await page.setContent('<button data-badge-ac-preview>模拟 AC</button>');
            await page.addStyleTag({ content: css });
            await page.evaluate(() => { window.Hydro = {}; });
            await page.addScriptTag({ content: program });
            const art = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="30" fill="red"/></svg>');
            let release;
            const imageGate = new Promise(resolve => { release = resolve; });
            const imageUrl = warm ? art : 'https://badge.test/celebration.svg';
            if (!warm) {
                await page.route(imageUrl, async route => {
                    await imageGate;
                    await route.fulfill({ contentType: 'image/svg+xml', body: decodeURIComponent(art.split(',')[1]) });
                });
            }
            await page.evaluate(async ({ imageUrl, warm, entry }) => {
                if (warm) { const preloaded = new Image(); preloaded.src = imageUrl; await preloaded.decode(); }
                window.UiContext = { badgeAcEffect: true, badgeAcFirstEligible: true, badgeAcTheme: { acImage: imageUrl },
                    recordStatus: BadgePages.STATUS.STATUS_ACCEPTED };
                window.UserContext = { _id: 10 };
                document.querySelector('button').dataset.acImage = imageUrl;
                // Sample after insertion, without forcing an early layout which
                // could mask a missing initial paint in transition-based code.
                window.samples = [];
                const observer = new MutationObserver(() => {
                    const image = document.querySelector('.badge-ac-theme-effect__image');
                    if (!image) return;
                    observer.disconnect();
                    function sample() {
                        const frame = image.closest('.badge-ac-theme-effect__frame');
                        const style = getComputedStyle(frame);
                        samples.push({ opacity: Number(style.opacity), width: image.getBoundingClientRect().width,
                            time: performance.now() });
                        if (samples.at(-1).time - samples[0].time < 1050) requestAnimationFrame(sample);
                    }
                    requestAnimationFrame(sample);
                });
                observer.observe(document.body, { childList: true, subtree: true });
                await BadgePages[entry].afterLoading();
            }, { entry, imageUrl, warm });
            if (entry === 'preview') await page.getByRole('button', { name: '模拟 AC' }).click();
            if (!warm) {
                assert.equal(await page.locator('.badge-ac-theme-effect').count(), 0);
                release();
            }
            await page.waitForFunction(() => samples.length && samples.at(-1).time - samples[0].time >= 1050);
            const samples = await page.evaluate(() => window.samples);
            const settled = samples.at(-1);
            assert.equal(settled.opacity, 1, 'the fully entered artwork is visible');
            assert.ok(settled.width > 100, 'the artwork has a rendered size');
            if (reduced) {
                assert.ok(samples.every(sample => Math.abs(sample.width - settled.width) < 1),
                    'reduced motion must avoid scaling or tilting the artwork');
            } else {
                assert.ok(samples.some(sample => sample.opacity > 0.01 && sample.opacity < 0.99),
                    'the artwork must be visibly fading in on at least one painted frame');
                assert.ok(samples.some(sample => sample.opacity > 0.01 && sample.width < settled.width * 0.98),
                    'the artwork must still be growing while visible');
            }
        });
    }
}
