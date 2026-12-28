const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { transformSync } = require('esbuild');
const nunjucks = require('nunjucks');
const stylus = require('stylus');

const ui = path.resolve(__dirname, '../packages/ui-default');
const read = name => fs.readFileSync(path.join(ui, name), 'utf8');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ui, 'templates')), { autoescape: true });
env.addFilter('json', JSON.stringify);
const template = read('templates/scratch_materials.html').replace(/{% extends "[^"]+" %}/, '');
const script = transformSync(read('pages/scratch_materials.page.ts'), { loader: 'ts', format: 'cjs' }).code;
const theme = fs.readdirSync(path.join(ui, 'public')).find(file => /^theme-.*\.css$/.test(file));
const styles = (theme ? read('public/' + theme) : '') + stylus.render(read('pages/scratch_materials.page.styl'));
const origin = 'https://scratch-materials.test';
const students = ['陈子墨', '李沐阳', '周子涵', '林一诺', '安安', '小雨', '张乐', '方小北'].map((name, i) =>
    ({ uid: 41 + i, name, uname: 'Learner' + (41 + i) }));
const assignments = [
    { _id: 'maze', title: '第 6 课 · 小猫走迷宫', audience: 'selected', recipientIds: [41, 42] },
    { _id: 'space', title: '太空探险 · 收集星星', audience: 'all', recipientIds: [] },
];
const materials = [
    ['小猫走迷宫', '小猫走迷宫.sb3', '课堂示例', 'maze', [41]],
    ['蓝色星球', 'planet.WEBP', '角色与背景', 'space'],
    ['得分提示音', 'coin.mp3', '音效', null, [42, 43]],
    ['太空旅行任务卡', '任务卡.pdf', '课后练习', 'space'],
    ['森林小屋', 'house.png', '角色与背景'],
    ['星空冒险起始项目', 'adventure.sb3', '课堂示例'],
    ['倒计时', 'countdown.wav', '音效'],
    ['迷宫过关说明', 'readme.txt', '课后练习', 'maze'],
].map(([title, fileName, category, assignmentId = null, recipientIds = []], index) => ({
    _id: 'm' + index, fileId: 'f' + index, title, fileName, category, assignmentId, recipientIds,
    size: (index + 3) * 184320, createdAt: new Date(Date.UTC(2026, 11, 27 - index)),
}));
const data = {
    isTeacher: true, materials, students, assignments, categories: [...new Set(materials.map(m => m.category))], String,
    url: (name, params = {}) => '/' + name + (params.fileId || params.materialId ? '/' + (params.fileId || params.materialId) : ''),
    datetimeSpan: d => d.toISOString().slice(0, 10),
};
function render(extra) {
    const body = env.renderString(template, { ...data, ...extra });
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${styles}</style></head>
        <body style="background:#f4f7fb;margin:0;padding:12px 0">${read('templates/partials/scratch_style.html')}
        <div class="row"><div class="columns"><main class="scratch-app">${body}</main></div></div>
        <script>const module={exports:{}};const require=()=>({NamedPage:class{constructor(name,run){this.run=run}}});
        ${script};module.exports.default.run()</script></body></html>`;
}

let playwright;
for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
    try { playwright = require(location); break; } catch { /* Try the bundled runtime. */ }
}
let browser;
before(async () => {
    const executablePath = [process.env.HERO_CHROMIUM_PATH, playwright?.chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find(p => p && fs.existsSync(p));
    assert(executablePath, 'Playwright and Chromium are required for Scratch material tests');
    browser = await playwright.chromium.launch({ executablePath, headless: true });
});
after(async () => browser?.close());

async function fixture(t, extra = {}, failOnce = '') {
    const page = await browser.newPage({ viewport: { width: 1360, height: 870 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    const errors = [];
    const posts = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    const html = render(extra);
    // No real uploads. Exercise the browser's own FormData encoding and navigation.
    await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (request.method() === 'POST') {
            const form = await new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } }).formData();
            const fields = Object.fromEntries([...form].map(([name, value]) => [name, typeof value === 'string' ? value : value.name]));
            posts.push({ path: url.pathname, ...fields });
            if (failOnce && fields.file === failOnce) {
                failOnce = '';
                return route.fulfill({ status: 503, json: { error: { message: '网络异常，请重试' } } });
            }
            return route.fulfill({ json: { ok: true } });
        }
        if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
        if (request.resourceType() === 'image') return route.fulfill({ contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48"><rect width="64" height="48" fill="#deebfb"/><circle cx="32" cy="24" r="15" fill="#6d93e5"/></svg>' });
        return route.abort();
    });
    await page.goto(origin + '/scratch_materials');
    return { page, posts };
}

async function shot(page, name) {
    if (!process.env.SCRATCH_MATERIAL_SHOTS) return;
    await page.screenshot({ path: path.join(process.env.SCRATCH_MATERIAL_SHOTS, 'hydro-materials-' + name + '.png') });
}
const file = name => ({ name, mimeType: 'text/plain', buffer: Buffer.from('Scratch lesson') });
const dialog = '[data-sm-dialog]';
const selected = '[name=audience][value=selected]';
const submit = '[data-sm-submit]';
const visibleCards = '[data-sm-card]:visible';
const uploadedFiles = [file('小猫的脚本.txt'), file('参考示例.第二版.txt')];
async function openUpload(page, files = uploadedFiles) {
    await page.locator('[data-sm-new]').first().click();
    await page.locator(dialog).waitFor({ state: 'visible' });
    await page.locator('[data-sm-files]').setInputFiles(files);
}
async function chooseLearners(page) {
    await page.locator('label').filter({ has: page.locator(selected) }).click();
    assert(await page.locator(selected).isChecked());
}
async function save(page) {
    await Promise.all([page.waitForEvent('framenavigated', frame => frame === page.mainFrame()), page.locator(submit).click()]);
    await page.locator('[data-sm-library]').waitFor({ state: 'visible' });
}

it('fits teacher material controls and multi-file upload on desktop, tablet and narrow phones', async t => {
    const { page, posts } = await fixture(t);
    for (const selector of ['.sm-columns', '[data-sm-card]']) {
        assert.equal(await page.locator(selector).first().evaluate(el => getComputedStyle(el).display), 'grid');
    }
    for (const width of [1360, 390, 320, 768]) {
        await page.setViewportSize({ width, height: 870 });
        await page.evaluate(() => window.scrollTo(0, 0));
        assert(await page.locator('[data-sm-new]').first().evaluate(el => el.clientHeight >= 32), 'The upload button is unstyled or too small');
        await shot(page, 'library-' + width);
        assert.equal(await page.locator(visibleCards).count(), materials.length);
        await openUpload(page);
        await chooseLearners(page);
        await page.locator('[data-sm-recipient][value="41"]').check();
        await shot(page, 'upload-' + width);
        for (const selector of ['html', '[data-sm-library]', dialog, '.sm-body', '[data-sm-dialog] .sm-footer-row']) {
            const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
            assert(overflow <= 1, `${selector} overflows by ${overflow}px at ${width}px`);
        }
        await page.locator(submit).click({ trial: true });
        await page.locator('[data-sm-close]').first().click();
        assert.equal(await page.locator(dialog).isVisible(), false);
    }
    assert.equal(posts.length, 0);
});

it('combines title search with image filtering and clears the results without reloading the library', async t => {
    const { page } = await fixture(t);
    const search = page.locator('[data-sm-search]');
    await page.locator('[data-sm-kind=image]').click();
    const cards = page.locator(visibleCards);
    assert.equal(await cards.count(), 2);
    await search.fill('蓝色');
    assert.equal(await cards.count(), 1);
    assert.match(await cards.first().innerText(), /蓝色星球/);
    await search.fill('小猫走迷宫');
    assert.equal(await cards.count(), 0);
    await page.locator('[data-sm-reset]').click();
    assert.equal(await cards.count(), materials.length);
    await page.locator('[data-sm-learner]').selectOption('43');
    const visible = () => cards.evaluateAll(items => items.map(row => row.dataset.title));
    assert.deepEqual(await visible(), materials.slice(1, 7).map(item => item.title));
    await page.locator('[data-sm-category-filter]').selectOption('音效');
    assert.deepEqual(await visible(), ['得分提示音', '倒计时']);
    await page.locator('[data-sm-learner]').selectOption('41');
    assert.deepEqual(await visible(), ['倒计时']);
});

it('searches beyond the first page and lets the teacher preview images without opening an edit', async t => {
    const extra = Array.from({ length: 18 }, (_, i) => ({ ...materials[3], _id: 'extra-' + i, title: '补充练习 ' + i }));
    const { page, posts } = await fixture(t, { materials: [...materials, ...extra] });
    assert.equal(await page.locator(visibleCards).count(), 24);
    await page.locator('[data-sm-search]').fill('补充练习 17');
    assert.equal(await page.locator(visibleCards).count(), 1);
    await page.locator('[data-sm-search]').fill('');
    await page.locator('[data-sm-more]').click();
    assert.equal(await page.locator(visibleCards).count(), 26);
    await page.locator('[data-sm-card][data-title="蓝色星球"] [data-sm-preview]').first().click();
    const viewer = page.locator('[data-sm-viewer]');
    assert.equal(await viewer.isVisible(), true);
    assert.equal(new URL(await viewer.locator('img').evaluate(el => el.src)).pathname, '/scratch_file/f1');
    await page.locator('[data-sm-dismiss]').click();
    assert.equal(await viewer.isVisible(), false);
    assert.equal(posts.length, 0);
});

it('requires an explicit learner selection and respects the recipient list of a linked assignment', async t => {
    const { page, posts } = await fixture(t);
    await openUpload(page, [file('课堂说明.txt')]);
    await chooseLearners(page);
    if (await page.locator(submit).isEnabled()) {
        await page.locator(submit).click();
        await page.locator('[data-sm-error]').waitFor({ state: 'visible' });
    }
    assert.equal(posts.length, 0);
    await page.locator('[name=assignmentId]').selectOption('maze');
    const outsider = page.locator('[data-sm-recipient][value="43"]');
    assert(!await outsider.isVisible() || await outsider.isDisabled());
    await page.locator('[data-sm-recipient][value="41"]').check();
    await save(page);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].assignmentId, 'maze');
    assert.equal(posts[0].audience, 'selected');
    assert.equal(posts[0].recipientIds, '41');
});

it('sends a separate request per file and retries just the failed upload with its custom title', async t => {
    const { page, posts } = await fixture(t, {}, uploadedFiles[1].name);
    await openUpload(page);
    const titles = page.locator('[data-sm-name]');
    assert.deepEqual(await titles.evaluateAll(fields => fields.map(field => field.value)), ['小猫的脚本', '参考示例.第二版']);
    await titles.nth(1).fill('参考讲义');
    await page.locator(submit).click();
    await page.locator('[data-sm-error]').waitFor({ state: 'visible' });
    assert.equal(await page.locator(dialog).isVisible(), true);
    assert.equal(posts.length, 2);
    await save(page);
    assert.deepEqual(posts.map(item => [item.path, item.file, item.title, item.audience, item.materialResponse]), [
        ['/scratch_materials', '小猫的脚本.txt', '小猫的脚本', 'all', 'json'],
        ['/scratch_materials', '参考示例.第二版.txt', '参考讲义', 'all', 'json'],
        ['/scratch_materials', '参考示例.第二版.txt', '参考讲义', 'all', 'json'],
    ]);
});

it('edits a restricted material without replacing its file or broadening its audience', async t => {
    const { page, posts } = await fixture(t);
    await page.locator('[data-sm-card]').filter({ hasText: '小猫走迷宫' }).first().locator('[data-sm-edit]').click();
    assert.equal(await page.locator('[name=assignmentId]').inputValue(), 'maze');
    assert.equal(await page.locator(selected).isChecked(), true);
    assert.deepEqual(await page.locator('[data-sm-recipient]:checked').evaluateAll(nodes => nodes.map(n => n.value)), ['41']);
    await page.locator('[data-sm-name]').fill('小猫走迷宫 · 进阶');
    await save(page);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/scratch_material/m0');
    assert.equal(posts[0].title, '小猫走迷宫 · 进阶');
    assert.equal(posts[0].audience, 'selected');
    assert.equal(posts[0].recipientIds, '41');
    assert.equal(posts[0].assignmentId, 'maze');
    assert(!posts[0].file);
});

it('keeps an obsolete recipient list private and requires a new choice before editing', async t => {
    const { page, posts } = await fixture(t, { materials: [{ ...materials[0], recipientIds: [999] }] });
    await page.locator('[data-sm-edit]').click();
    assert.equal(await page.locator(selected).isChecked(), true);
    assert.equal(await page.locator('[data-sm-recipient]:checked').count(), 0);
    assert.equal(await page.locator('[data-sm-error]').isVisible(), true);
    assert.equal(await page.locator(submit).isEnabled(), false);
    assert.equal(posts.length, 0);
    await page.locator('[data-sm-recipient][value="42"]').check();
    await save(page);
    assert.deepEqual(posts.map(item => [item.path, item.assignmentId, item.audience, item.recipientIds]),
        [['/scratch_material/m0', 'maze', 'selected', '42']]);
});

it('changes recipients while editing and omits previously picked learners outside the new assignment', async t => {
    const { page, posts } = await fixture(t);
    await page.locator('[data-sm-card][data-title="得分提示音"] [data-sm-edit]').click();
    assert.deepEqual(await page.locator('[data-sm-recipient]:checked').evaluateAll(nodes => nodes.map(n => n.value)), ['42', '43']);
    await page.locator('[name=assignmentId]').selectOption('maze');
    await page.locator('[data-sm-recipient][value="42"]').uncheck();
    assert.equal(await page.locator(submit).isEnabled(), false);
    await page.locator('[data-sm-recipient][value="41"]').check();
    await save(page);
    assert.deepEqual(posts.map(item => [item.path, item.title, item.assignmentId, item.audience, item.recipientIds, item.file]),
        [['/scratch_material/m2', '得分提示音', 'maze', 'selected', '41', undefined]]);
});

it('preserves the learners of a restricted assignment when detaching its material', async t => {
    const { page, posts } = await fixture(t);
    await page.locator('[data-sm-card][data-title="迷宫过关说明"] [data-sm-edit]').click();
    await page.locator('[name=assignmentId]').selectOption('');
    assert.equal(await page.locator(selected).isChecked(), true);
    await save(page);
    assert.deepEqual(posts.map(item => [item.assignmentId, item.audience, item.recipientIds]), [['', 'selected', '41,42']]);
});

it('does not silently publish an old material to the whole class when its assignment no longer exists', async t => {
    const { page, posts } = await fixture(t, { materials: [{ ...materials[3], assignmentId: 'deleted' }] });
    await page.locator('[data-sm-edit]').click();
    if (await page.locator(submit).isEnabled()) {
        await page.locator(submit).click();
        await page.locator('[data-sm-error]').waitFor({ state: 'visible' });
    }
    assert.equal(posts.length, 0);
    await page.locator('[name=assignmentId]').selectOption('maze');
    await save(page);
    assert.deepEqual(posts.map(item => [item.path, item.assignmentId, item.audience, item.recipientIds]),
        [['/scratch_material/m3', 'maze', 'all', '']]);
});

it('opens a file drop for the chosen learner and rejects invalid additions without discarding valid files', async t => {
    const { page, posts } = await fixture(t);
    await page.locator('[data-sm-learner]').selectOption('42');
    await page.evaluate(() => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(['lesson'], '课堂讲义.txt', { type: 'text/plain' }));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    assert.equal(await page.locator(dialog).isVisible(), true);
    assert.equal(await page.locator(selected).isChecked(), true);
    assert.equal(await page.locator('[data-sm-recipient][value="42"]').isChecked(), true);
    for (const invalid of [file('无法识别的格式.zip'), { ...file('空的文档.txt'), buffer: Buffer.alloc(0) }]) {
        await page.locator('[data-sm-files]').setInputFiles(invalid);
        assert.equal(await page.locator('[data-sm-error]').isVisible(), true);
        assert.equal(await page.locator('[data-sm-name]').inputValue(), '课堂讲义');
        assert.equal(posts.length, 0);
    }
});

it('cancels a delete without sending a request or leaking that material into a new upload', async t => {
    const { page, posts } = await fixture(t);
    await page.locator('[data-sm-card][data-title="小猫走迷宫"] [data-sm-edit]').click();
    await page.locator('[data-sm-remove]').click();
    assert.equal(await page.locator('[data-sm-delete-name]').textContent(), '小猫走迷宫');
    await page.locator('[data-sm-keep]').click();
    assert.equal(await page.locator('[data-sm-confirm]').isVisible(), false);
    if (await page.locator(dialog).isVisible()) await page.locator('[data-sm-close]').first().click();
    await openUpload(page, [file('新的课堂说明.txt')]);
    assert.equal(await page.locator('[name=assignmentId]').inputValue(), '');
    assert.equal(await page.locator('[data-sm-recipient]:checked').count(), 0);
    assert.equal(await page.locator('[data-sm-name]').inputValue(), '新的课堂说明');
    assert.equal(posts.length, 0);
});

it('leaves the learner grid, download and Scratch creation form available without teacher controls', async t => {
    const { page } = await fixture(t, { isTeacher: false, materials: materials.slice(0, 2), students: [], assignments: [], categories: [] });
    assert.equal(await page.locator('[data-sm-library],[data-sm-new],[data-sm-edit],[data-sm-dialog],input[type=file]').count(), 0);
    assert.equal(await page.locator('.sc-grid .sc-card').count(), 2);
    assert.equal(await page.locator('a[href="/scratch_file/f1"]').count(), 1);
    assert.equal(await page.locator('form[action="/scratch_works"] [name=materialId]').inputValue(), 'm0');
    assert.equal(await page.locator('form[action="/scratch_works"] [name=title]').inputValue(), '小猫走迷宫');
});
