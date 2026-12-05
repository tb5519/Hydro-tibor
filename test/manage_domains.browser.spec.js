const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { build } = require('esbuild');
const nunjucks = require('nunjucks');
const stylus = require('stylus');

const root = path.resolve(__dirname, '../packages/ui-default');
const templateDir = path.join(root, 'templates');
const navItems = ['problem_mistake', 'training_main', 'contest_main', 'homework_main', 'record_main', 'ranking'];
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

class Layout extends nunjucks.Loader {
    getSource(name) {
        if (name !== 'layout/basic.html') return null;
        return { path: name, src: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<link rel="stylesheet" href="/theme.css"></head><body><main class="main">{% block content %}{% endblock %}</main><script src="/editor.js"></script></body></html>' };
    }
}
const env = new nunjucks.Environment([new Layout(), new nunjucks.FileSystemLoader(templateDir)], { autoescape: true });
let browser;
let javascript;
let css;
before(async () => {
    const playwright = require(require.resolve('playwright', { paths: [process.cwd(),
        path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')] }));
    const engine = process.env.DOMAIN_SETTINGS_BROWSER === 'webkit' ? playwright.webkit : playwright.chromium;
    const executablePath = [engine === playwright.chromium && process.env.HERO_CHROMIUM_PATH, engine.executablePath(),
        engine === playwright.chromium && path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find(candidate => candidate && fs.existsSync(candidate));
    assert.ok(executablePath, 'Install the browser to run the domain management checks');
    browser = await engine.launch({ executablePath, headless: true });
    const { outputFiles } = await build({ entryPoints: [path.join(root, 'components/domain_settings_editor.ts')],
        bundle: true, write: false, format: 'iife', globalName: 'DomainSettings', alias: { vj: root } });
    javascript = outputFiles[0].text + '\nDomainSettings.bindDomainSettingsEditor(document.querySelector("[data-domain-settings-editor]"));';
    css = read('public/theme-4.58.0-beta.21.css') + '\n' + stylus.render(read('pages/manage_domains.page.styl'));
});
after(async () => browser?.close());

async function fixture(t, width = 1400, extraDomains = 0) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    t.after(() => page.close());
    const posts = []; const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const domains = [
        { _id: 'python', name: 'Python 基础', domainType: 'oj', bulletin: 'Python 域简介', avatar: '' },
        { _id: 'cpp', name: 'C++ 训练', domainType: 'oj', bulletin: 'C++ 域简介', avatar: '' },
        { _id: 'scratch', name: 'Scratch 创作', domainType: 'scratch', bulletin: '创作课', avatar: '' },
    ];
    for (let i = 0; i < extraDomains; i++) domains.push({ _id: 'room-' + i, name: '专题课堂 ' + i, domainType: 'oj', avatar: '' });
    const data = {};
    for (const domain of domains) data[domain._id] = { domain, domains, isScratch: domain.domainType === 'scratch',
        mode: 'single', enabled: false, invitationCode: '', scratchCommunityEnabled: true, items: navItems.map(id => ({ id, visible: true })),
        config: { title: domain.name + '海报', subtitle: '一起练习', layout: 'banner', image: '', video: '' } };
    let fail = false;
    const image = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#516edb"/></svg>';
    const server = http.createServer((req, res) => {
        render(req, res).catch(err => { errors.push(err.message); res.writeHead(500); res.end(); });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const base = '/d/teaching-only/manage/domains';
    const address = id => origin + base + '?targetDomain=' + encodeURIComponent(id);
    t.after(() => { server.closeAllConnections(); server.close(); });
    async function render(req, res) {
        const url = new URL(req.url, origin);
        const reply = ({ contentType, body, json, status = 200 }) => {
            res.writeHead(status, { 'content-type': json ? 'application/json' : contentType });
            res.end(json ? JSON.stringify(json) : body);
        };
        if (url.pathname === '/theme.css') return reply({ contentType: 'text/css', body: css });
        if (url.pathname === '/editor.js') return reply({ contentType: 'text/javascript', body: javascript });
        if (url.pathname !== base) return reply({ contentType: 'image/svg+xml', body: image });
        const id = url.searchParams.get('targetDomain');
        if (!data[id]) return reply({ status: 404, contentType: 'text/plain', body: 'Invalid domain' });
        const state = data[id];
        if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
            const values = Object.fromEntries(body);
            posts.push({ id, values });
            if (fail) { fail = false; return reply({ status: 503, json: { error: { message: '保存失败，请重试' } } }); }
            if (values.operation === 'upload_avatar') {
                state.domain.avatar = 'new-avatar';
                return reply({ json: { avatar: state.domain.avatar, avatarUrl: '/new-avatar.svg' } });
            }
            if (values.operation === 'upload' || values.operation === 'clear') {
                state.config.image = values.operation === 'upload' ? '/new-poster.svg' : '';
                return reply({ json: { success: true, config: state.config, url: address(id) } });
            }
            state.domain.name = values.name; state.domain.bulletin = values.bulletin;
            if (!state.isScratch) {
                state.mode = values.mode; state.config.title = values.title; state.config.subtitle = values.subtitle;
                state.config.layout = values.layout; state.items = navItems.map(key => ({ id: key, visible: Boolean(values['show_' + key]) }));
            }
            if (state.isScratch) state.scratchCommunityEnabled = Boolean(values.scratchCommunityEnabled);
            state.enabled = Boolean(values.enabled); state.invitationCode = values.invitationCode;
            return reply({ json: { success: true, config: state.config, url: address(id) + '&saved=1' } });
        }
        const urlFor = (name, args = {}) => name === 'manage_domains' ? address(args.query.targetDomain)
            : '/d/' + (args.domainId || 'teaching-only') + '/' + name;
        const markup = env.render('manage_domains.html', { ...state, saved: !!url.searchParams.get('saved'), selectedRoute: 'manage_domains',
            actionUrl: address(id), avatarUploadUrl: address(id), UiContext: { domain: { _id: 'teaching-only', name: '所在教学班' } },
            _: value => value, url: urlFor, avatarUrl: () => '/new-avatar.svg', assetUrl: asset => asset,
            sidemenu: { render_item: () => '' }, ui: { getNodes: () => [] }, handler: { user: { hasPerm: () => true, hasPriv: () => true } } });
        return reply({ contentType: 'text/html; charset=utf-8', body: markup });
    }
    await page.goto(address('python'));
    if (process.env.DOMAIN_SETTINGS_SCREENSHOTS) {
        const screenshot = path.join(process.env.DOMAIN_SETTINGS_SCREENSHOTS, 'domains-' + width + '.png');
        await page.screenshot({ path: screenshot, fullPage: true });
    }
    return { page, posts, errors, address, failNextSave() { fail = true; } };
}

test('edits and saves each domain independently and retains inputs after a failed save', async t => {
    const { page, posts, errors, address, failNextSave } = await fixture(t);
    const tab = name => page.getByRole('tab', { name });
    const save = page.getByRole('button', { name: '保存更改', exact: true });
    const list = page.getByRole('navigation', { name: '可管理的域' });
    const pick = id => list.locator('[data-domain-id="' + id + '"]').click();
    const name = page.getByLabel('域名称', { exact: true });
    assert.equal(await name.inputValue(), 'Python 基础');
    assert.equal(await list.getByRole('link').count(), 3);
    for (const link of await list.getByRole('link').all()) assert.ok(await link.isVisible());
    assert.equal(await page.locator('.dw-teaching-domain strong').innerText(), '所在教学班');
    assert.ok(await save.isDisabled());
    await pick('cpp');
    await page.waitForURL(address('cpp'));
    await name.fill('算法工作坊');
    await page.getByLabel('域简介').fill('练习、复盘和比赛。');
    await tab('首页海报').click();
    await page.getByLabel('海报标题', { exact: true }).fill('周赛开始');
    await page.getByLabel('出框立体图').check();
    assert.equal(await page.locator('[data-preview-title]').innerText(), '周赛开始');
    assert.equal(await page.locator('[data-poster-preview]').getAttribute('data-layout'), 'popout');
    await tab('导航与排名').click();
    await page.getByLabel('全域排行').check();
    await page.locator('[name=show_record_main]').uncheck();
    await tab('加入方式').click();
    await page.getByLabel('允许学员自行加入').check();
    await page.locator('[name=invitationCode]').fill('MYROOM');
    failNextSave();
    await save.click();
    await page.locator('[data-settings-status][data-state=error]').waitFor();
    assert.ok(await save.isEnabled());
    await save.click();
    await page.locator('[data-settings-status][data-state=success]').waitFor();
    assert.ok(await save.isDisabled());
    const result = posts.at(-1);
    assert.equal(result.id, 'cpp');
    assert.equal(new URL(page.url()).pathname, '/d/teaching-only/manage/domains');
    assert.equal(await page.locator('[data-save-target-name]').innerText(), '算法工作坊');
    assert.equal(result.values.mode, 'all');
    assert.equal(result.values.invitationCode, 'MYROOM');
    assert.equal(result.values.show_record_main, undefined);
    assert.equal(result.values.operation, 'save_settings');
    await page.reload();
    assert.equal(await name.inputValue(), '算法工作坊');
    await tab('导航与排名').click();
    assert.ok(await page.getByLabel('全域排行').isChecked());
    assert.ok(!(await page.locator('[name=show_record_main]').isChecked()));
    await pick('python');
    await page.waitForURL(address('python'));
    assert.equal(await name.inputValue(), 'Python 基础');
    await tab('导航与排名').click();
    assert.ok(await page.getByLabel('单域排行').isChecked());
    assert.ok(await page.locator('[name=show_record_main]').isChecked());
    assert.deepEqual(errors, []);
});

test('handles unsaved domain changes, media operations and narrow-screen tabs', async t => {
    const { page, posts, errors, address } = await fixture(t, 375);
    const tab = name => page.getByRole('tab', { name });
    const list = page.getByRole('navigation', { name: '可管理的域' });
    const pick = id => list.locator('[data-domain-id="' + id + '"]').click();
    const name = page.getByLabel('域名称', { exact: true });
    const checkWidth = async () => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth
            ? [] : [...document.querySelectorAll('.domain-workbench *')].filter(el => {
                const r = el.getBoundingClientRect(); return r.right > innerWidth + 1;
            }).map(el => [el.tagName, el.className, Math.round(el.getBoundingClientRect().right)]).slice(0, 12));
        assert.deepEqual(overflow, [], 'fits the viewport');
    };
    await checkWidth();
    await name.fill('Python 工作坊');
    await pick('scratch');
    await page.getByRole('button', { name: '继续编辑' }).click();
    assert.equal(await name.inputValue(), 'Python 工作坊');
    assert.equal(await list.locator('[aria-current=true]').getAttribute('data-domain-id'), 'python');
    assert.equal(page.url(), address('python'));
    const png = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 64; canvas.height = 64;
        const context = canvas.getContext('2d');
        context.fillStyle = 'teal'; context.fillRect(0, 0, 64, 64);
        return canvas.toDataURL('image/png').split(',')[1];
    });
    const file = { name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
    await page.getByLabel('更换域图片').setInputFiles(file);
    await page.locator('[data-domain-avatar][src="/new-avatar.svg"]').waitFor();
    assert.ok(posts.at(-1).values.file.size > 0);
    assert.equal(posts.at(-1).id, 'python');
    assert.equal(posts.at(-1).values.operation, 'upload_avatar');
    await tab('首页海报').click();
    await page.getByLabel('上传海报图片').setInputFiles(file);
    await page.locator('[data-poster-image][src="/new-poster.svg"]').waitFor();
    await page.locator('[data-clear-media=image]').click();
    await page.locator('[data-poster-image]').waitFor({ state: 'hidden' });
    assert.deepEqual(posts.slice(-2).map(p => p.values.operation), ['upload', 'clear']);
    await checkWidth();
    await tab('导航与排名').click();
    await checkWidth();
    await tab('加入方式').click();
    await checkWidth();
    await pick('scratch');
    await page.getByRole('button', { name: '保存并切换' }).click();
    await page.waitForURL(address('scratch'));
    assert.equal(await name.inputValue(), 'Scratch 创作');
    await tab('导航显示').click();
    const community = page.locator('[name=scratchCommunityEnabled]');
    assert.ok(await community.isChecked());
    await community.uncheck();
    await page.getByRole('button', { name: '保存更改', exact: true }).click();
    await page.locator('[data-settings-status][data-state=success]').waitFor();
    assert.equal(posts.at(-1).values.scratchCommunityEnabled, undefined);
    assert.equal(posts.at(-1).values.mode, undefined);
    await tab('域资料').click();
    await name.fill('放弃的修改');
    await pick('python');
    await page.getByRole('button', { name: '放弃更改' }).click();
    await page.waitForURL(address('python'));
    assert.equal(await name.inputValue(), 'Python 工作坊');
    await pick('scratch');
    await page.waitForURL(address('scratch'));
    assert.equal(await name.inputValue(), 'Scratch 创作');
    assert.deepEqual(errors, []);
});

test('searches a large domain list by name or id without changing the settings target', async t => {
    const { page, address } = await fixture(t, 375, 9);
    const list = page.getByRole('navigation', { name: '可管理的域' });
    const search = list.getByRole('searchbox');
    await search.fill('room-8');
    assert.equal(await list.getByRole('link').count(), 1);
    assert.match(await list.getByRole('link').innerText(), /专题课堂 8/);
    await search.fill('does-not-exist');
    assert.ok(await list.getByText('没有找到匹配的域。').isVisible());
    assert.equal(await page.locator('[data-save-target-name]').innerText(), 'Python 基础');
    await search.fill('专题课堂 7');
    await list.getByRole('link').click();
    await page.waitForURL(address('room-7'));
    assert.equal(await page.locator('[data-save-target-name]').innerText(), '专题课堂 7');
});
