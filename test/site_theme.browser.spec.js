/* eslint-disable no-await-in-loop -- Simulate ordered interactions on the same page. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const esbuild = require('esbuild');
const nunjucks = require('nunjucks');

let playwright;
try { playwright = require('playwright'); } catch { /* Optional browser suite. */ }
const ui = path.resolve(__dirname, '../packages/ui-default');
const read = (file) => fs.readFileSync(path.join(ui, file), 'utf8');
const palettes = { default: '经典蓝', jade: '松石绿', iris: '鸢尾紫', amber: '杏茶橙', rose: '蔷薇粉', tide: '深海蓝', ink: '墨夜' };
const env = new nunjucks.Environment(null, { autoescape: true });
env.addFilter('json', JSON.stringify);
const guestScript = read('templates/layout/html5.html').match(/\{% if not handler\.user\._id %\}[\s\S]*?\{% endif %\}/)[0];
const script = esbuild.transformSync(read('components/footer/site-theme.page.ts')
    .replace("import { AutoloadPage } from 'vj/misc/Page';", 'const AutoloadPage = class { constructor(name, init) { init(); } };')
    .replace("import { request } from 'vj/utils';", 'const request = window.requests;'),
{ loader: 'ts', format: 'iife', target: 'es2020' }).code;

async function fixture(browser, { width = 1200, guest = false, dark = false, login = false, theme = 'default' } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 740 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(60000);
    const context = {
        handler: { user: { _id: guest ? 0 : 2, hasPerm: () => !login } },
        model: { setting: { SETTINGS_BY_KEY: { siteTheme: { range: palettes }, viewLang: { range: { zh: '中文' } } } } },
        url: (name) => `/${name}`, perm: {},
    };
    const html = `<!doctype html>
      <html class="hasjs layout--${login ? 'immersive page--user_login' : 'basic page--homepage'} theme--${dark ? 'dark' : 'light'}"
      data-site-theme="${theme}" data-page="homepage"><head><meta charset="utf-8">
      ${env.renderString(guestScript, context)}
      <link rel="stylesheet" href="/theme.css">
      ${login ? read('templates/partials/login_style.html') : ''}
      <style>#panel{display:flex;flex-direction:column}body{--font-family:Arial,sans-serif}</style></head>
      <body><nav class="nav"><div class="row"><ol class="nav__list"><li><a class="nav__logo--text">OneByOne</a></li>
      <li><a class="nav__item nav--active">首页</a></li></ol></div></nav><div id="panel">
      <div class="main"><div class="row"><div class="columns">
      <div class="section visible"><div class="section__header"><h2 class="section__title">题库</h2></div>
      <div class="section__body"><p>每日练习</p><button class="button primary">开始刷题</button></div>
      <table class="data-table"><thead><tr><th>用户名</th></tr></thead>
      <tbody><tr><td>学员</td></tr><tr class="ranking-row--badge" style="background:#fcc"><td>徽章</td></tr></tbody></table></div>
      <div class="ui-v2-home__hero ui-v2-home__hero--popout" style="height:50px"></div>
      <div id="scratchpad" class="scratchpad-container"><div class="monaco-editor"></div></div>
      </div></div></div>${env.renderString(read('templates/partials/footer.html'), context)}</div>
      <script>
        window.writes = [];
        window.requests = { post: (url, body) => {
          window.writes.push({url, body});
          return new Promise((resolve, reject) => { window.ack = resolve; window.fail = reject; });
        } };
        ${script}
      </script></body></html>`;
    await page.route('https://site.test/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
        if (url.pathname === '/theme.css') return route.fulfill({ contentType: 'text/css', body: read('public/theme-4.58.0-beta.21.css') });
        const font = path.join(ui, 'public', url.pathname);
        if (url.pathname.endsWith('.woff2') && fs.existsSync(font)) return route.fulfill({ path: font });
        return route.abort();
    });
    await page.goto('https://site.test/');
    return page;
}

const trigger = '.site-theme__trigger';
const panel = '#site-theme-panel';
async function choose(page, key) {
    await page.click(trigger);
    await page.click(`[data-palette="${key}"]`);
}
async function palette(page) {
    return page.evaluate(async () => {
        await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished));
        const style = (selector) => getComputedStyle(document.querySelector(selector));
        return {
            key: document.documentElement.dataset.siteTheme,
            canvas: style('#panel').backgroundColor, button: style('.main .primary').backgroundColor,
            footer: style('footer').backgroundImage, radius: style('.main .section').borderRadius,
            accent: style('.nav--active').color, poster: style('.ui-v2-home__hero--popout').backgroundColor,
            badge: style('.ranking-row--badge').backgroundColor,
        };
    });
}

for (const engine of ['chromium', 'webkit']) {
    const executablePath = [process.env[engine === 'chromium' ? 'HERO_CHROMIUM_PATH' : 'WEBKIT_PATH'],
        playwright?.[engine]?.executablePath(), engine === 'chromium' && path.join(os.homedir(),
            'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find((entry) => entry && fs.existsSync(entry));
    describe(`${engine} site themes`, { skip: !playwright || !executablePath }, () => {
        let browser;
        before(async () => { browser = await playwright[engine].launch({ executablePath, headless: true }); });
        after(async () => { await browser?.close(); });

        it('changes page colors instantly, preserving the hero perimeter, ranking artwork and original appearance', async () => {
            const page = await fixture(browser);
            const original = await palette(page);
            const snapshots = [];
            for (const key of ['jade', 'iris', 'rose', 'tide', 'amber', 'ink', 'default']) {
                await choose(page, key);
                const current = await palette(page);
                assert.equal(current.key, key);
                assert.equal(current.badge, original.badge);
                assert.equal(current.poster, 'rgba(0, 0, 0, 0)');
                assert.equal(await page.locator('[data-palette][aria-pressed=true]').count(), 1);
                await page.evaluate(() => window.ack());
                snapshots.push(current);
            }
            for (const prop of ['canvas', 'button', 'accent', 'footer']) {
                assert.equal(new Set(snapshots.map((item) => item[prop])).size, Object.keys(palettes).length, prop);
            }
            assert.deepEqual(snapshots.at(-1), original);
            assert.deepEqual(await page.evaluate(() => window.writes), snapshots.map(({ key }) => ({
                url: '/home_settings', body: { siteTheme: key },
            })));
            await page.close();
        });

        it('renders readable charcoal surfaces on first paint in either legacy appearance', async () => {
            for (const dark of [false, true]) {
                const page = await fixture(browser, { theme: 'ink', dark });
                await page.click(trigger);
                const colors = await page.evaluate(() => {
                    function luminance(css) {
                        const [r, g, b] = css.match(/[\d.]+/g).slice(0, 3).map((channel) => {
                            const c = Number(channel) / 255;
                            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
                        });
                        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    }
                    // Text nodes and table cells often sit on a transparent layer above the card.
                    return ['#panel', '.main', '.section', '.section__title', '.section__body p', '.data-table th',
                        '.data-table tbody td', '.nav--active', '.site-theme__heading strong'].map((selector) => {
                        const element = document.querySelector(selector);
                        let surface = element;
                        while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
                        const bg = luminance(surface ? getComputedStyle(surface).backgroundColor : 'rgb(255,255,255)');
                        const fg = luminance(getComputedStyle(element).color);
                        return { selector, bg, contrast: (fg + 0.05) / (bg + 0.05) };
                    });
                });
                for (const { selector, bg, contrast } of colors) {
                    assert(bg < 0.08, `${selector} should have a dark background, got luminance ${bg}`);
                    if (!['#panel', '.main', '.section'].includes(selector)) {
                        assert(contrast >= 4.5, `${selector} text contrast was ${contrast}:1`);
                    }
                }
                assert.equal(await page.locator('[aria-pressed=true][data-palette=ink]').count(), 1);
                assert.equal(await page.locator('html.theme--dark').count(), Number(dark));
                assert.equal(await page.evaluate(() => window.writes.length), 0);
                await page.close();
            }
        });

        it('navigates from each second-row swatch to ink and back to the center using arrow keys', async () => {
            const page = await fixture(browser);
            await page.click(trigger);
            for (const key of ['amber', 'rose', 'tide']) {
                await page.focus(`[data-palette="${key}"]`);
                await page.keyboard.press('ArrowDown');
                assert.equal(await page.evaluate(() => document.activeElement.dataset.palette), 'ink');
                await page.keyboard.press('ArrowUp');
                assert.equal(await page.evaluate(() => document.activeElement.dataset.palette), 'rose');
            }
            assert.equal(await page.evaluate(() => window.writes.length), 0);
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
            assert.equal((await palette(page)).key, 'ink');
            assert.equal(await page.isVisible(panel), false);
            await page.close();
        });

        it('shows a single selection, handles keyboard and outside clicks, serializes saves and rolls back failures', async () => {
            const page = await fixture(browser, { dark: true, theme: 'tide' });
            await page.focus(trigger);
            await page.keyboard.press('ArrowUp');
            assert.equal(await page.evaluate(() => document.activeElement.dataset.palette), 'tide');
            await page.keyboard.press('ArrowUp');
            assert.equal(await page.evaluate(() => document.activeElement.dataset.palette), 'iris');
            await page.keyboard.press('Escape');
            assert.equal(await page.isVisible(panel), false);
            assert(await page.locator(trigger).evaluate((el) => document.activeElement === el));
            await page.click(trigger);
            await page.mouse.click(5, 200);
            assert.equal(await page.isVisible(panel), false);
            await choose(page, 'jade');
            await choose(page, 'rose');
            await choose(page, 'amber');
            assert.equal(await page.evaluate(() => window.writes.length), 1);
            await page.evaluate(() => window.ack());
            assert.deepEqual(await page.evaluate(() => window.writes.map((w) => w.body.siteTheme)), ['jade', 'amber']);
            await page.evaluate(() => window.fail());
            await page.waitForSelector('.site-theme__status:not(:empty)');
            assert.equal((await palette(page)).key, 'jade');
            assert(await page.locator('html.theme--dark').count());
            await page.close();
        });

        it('fits beside Language even on narrow phones, retains guest choice on reload and needs no account write', async () => {
            for (const login of [true, false]) {
                const page = await fixture(browser, { guest: true, login });
                for (const width of [1200, 375, 320]) {
                    await page.setViewportSize({ width, height: 640 });
                    const lang = await page.locator('[data-dropdown-target="#menu-footer-lang"]').boundingBox();
                    const button = await page.locator(trigger).boundingBox();
                    assert(button.x >= lang.x + lang.width && Math.abs(button.y - lang.y) < 12);
                    await page.click(trigger);
                    const bounds = await page.locator(panel).boundingBox();
                    assert(bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y >= 0, JSON.stringify(bounds));
                    assert.equal(await page.locator('[data-palette]:visible').count(), Object.keys(palettes).length);
                    const ink = await page.locator('[data-palette=ink]').boundingBox();
                    const grid = await page.locator('.site-theme__grid').boundingBox();
                    assert(Math.abs(ink.width - grid.width) < 1 && ink.y + ink.height <= bounds.y + bounds.height);
                    await page.keyboard.press('Escape');
                }
                await choose(page, 'ink');
                assert.equal(await page.evaluate(() => window.writes.length), 0);
                await page.reload();
                assert.equal((await palette(page)).key, 'ink');
                await page.close();
            }
        });

        it('keeps the statement palette when entering the split view, independently of the editor', async () => {
            const page = await fixture(browser);
            await page.evaluate(() => {
                document.documentElement.classList.replace('page--homepage', 'page--problem_detail');
                document.documentElement.dataset.page = 'problem_detail';
                document.querySelector('.main').innerHTML = `
                    <div class="problem-content-container"><div class="problem-content">
                      <div class="section__header"><h1 class="section__title">两数之和</h1></div>
                      <div class="section__body typo richmedia ui-v2-problem-statement">
                        <h2>输入格式</h2><p>整数 <code>a</code> 和 <span class="katex">b</span></p>
                        <table><thead><tr><th>范围</th></tr></thead><tbody><tr><td>100</td></tr></tbody></table>
                        <div class="sample code-toolbar sample-with-pretest">
                          <pre class="language-input1"><code class="language-input1">3 5</code></pre>
                          <div class="toolbar"><div class="toolbar-item"><button class="scratchpad-fill-button">填入自测</button></div></div>
                        </div>
                        <pre class="language-cpp"><code><span class="token keyword">int</span> a;</code></pre>
                      </div></div></div>
                    <div class="scratchpad-container"><div id="scratchpad">
                      <div class="scratchpad__tablist"><button aria-pressed="true">题目</button></div>
                      <div class="scratchpad__problem" data-active-page="problem"></div>
                      <div class="scratchpad__coding-area" data-scratchpad-theme="ocean"
                        style="--ui-v2-surface:#182332;--ui-v2-text:#e3ebf4;--ui-v2-accent:#a6bded">
                        <div class="scratchpad__workspace"></div><div class="scratchpad__data-input"></div>
                      </div></div></div>`;
            });
            const sample = (key, split, route = 'problem_detail') => page.evaluate(({ theme, expanded, name }) => {
                const html = document.documentElement;
                html.classList.replace(`page--${html.dataset.page}`, `page--${name}`);
                html.dataset.page = name;
                html.dataset.siteTheme = theme;
                document.body.classList.toggle('mode--scratchpad', expanded);
                const container = document.querySelector(expanded ? '.scratchpad__problem' : '.problem-content-container');
                container.append(document.querySelector('.problem-content'));
                const style = (selector) => getComputedStyle(document.querySelector(selector));
                return {
                    surface: getComputedStyle(container).backgroundColor,
                    ink: ['h2', 'p', 'p code', '.katex', 'td', 'th', '.sample pre code']
                        .map((s) => style(`.ui-v2-problem-statement ${s}`).color),
                    title: style('.problem-content h1').color,
                    accent: style('.scratchpad-fill-button').color,
                    keyword: style('.token.keyword').color,
                    sample: style('.sample pre').backgroundColor,
                    editor: ['.scratchpad__coding-area', '.scratchpad__workspace', '.scratchpad__data-input']
                        .map((s) => [style(s).color, style(s).backgroundColor, style(s).getPropertyValue('--ui-v2-accent')]),
                };
            }, { theme: key, expanded: split, name: route });
            const original = await sample('default', true);
            const accents = new Set();
            for (const key of Object.keys(palettes).slice(1)) {
                const detail = await sample(key, false);
                const left = await sample(key, true);
                assert.deepEqual(left, detail, key);
                assert.deepEqual(left.editor, original.editor, key);
                assert(left.ink.every((color) => color === left.title), key);
                accents.add(left.accent);
            }
            assert.equal(accents.size, Object.keys(palettes).length - 1);
            for (const route of ['contest_detail_problem', 'homework_detail_problem', 'problem_detail']) {
                const ink = await sample('ink', true, route);
                assert.equal(ink.surface, 'rgb(27, 30, 35)');
                assert.equal(ink.sample, 'rgb(35, 39, 46)');
                assert.equal(ink.keyword, 'rgb(198, 175, 255)');
                assert.equal(ink.accent, 'rgb(145, 200, 255)');
                assert.equal(ink.title, 'rgb(237, 241, 246)');
                assert.deepEqual(ink.editor, original.editor);
            }
            assert.deepEqual(await sample('default', true), original);
            await page.close();
        });

        it('leaves online IDE, Scratch and the editor shell unchanged', async () => {
            const page = await fixture(browser);
            for (const mode of ['online-ide-mode', 'mode--scratchpad', 'scratch_editor']) {
                const sample = (key) => page.evaluate(({ state, theme }) => {
                    document.documentElement.dataset.page = state === 'scratch_editor' ? state : 'problem_detail';
                    document.body.className = state === 'scratch_editor' ? '' : state;
                    document.documentElement.dataset.siteTheme = theme;
                    const editor = getComputedStyle(document.querySelector('#scratchpad'));
                    return [editor.backgroundColor, editor.getPropertyValue('--ui-v2-accent'),
                        getComputedStyle(document.querySelector('#panel')).backgroundColor,
                        getComputedStyle(document.querySelector('.main .primary')).backgroundColor];
                }, { state: mode, theme: key });
                const original = await sample('default');
                assert.deepEqual(await sample('tide'), original, mode);
                assert.deepEqual(await sample('ink'), original, mode);
            }
            await page.close();
        });
    });
}
