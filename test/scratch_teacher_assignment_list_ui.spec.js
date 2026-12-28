const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { transformSync } = require('esbuild');
const nunjucks = require('nunjucks');
const stylus = require('stylus');

const ui = path.resolve(__dirname, '../packages/ui-default');
const templates = path.join(ui, 'templates');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(templates), { autoescape: true });
env.addFilter('json', JSON.stringify);
const read = (name) => fs.readFileSync(path.join(ui, name), 'utf8');
const source = read('templates/scratch_assignments.html').replace(/{% extends "[^"]+" %}/, '');
const actions = transformSync(read('pages/scratch_assignment_actions.page.ts'), { loader: 'ts', format: 'cjs' }).code;
const theme = fs.readdirSync(path.join(ui, 'public')).find((file) => /^theme-.*\.css$/.test(file));
const styles = (theme ? read(`public/${theme}`) : '') + stylus.render(read('pages/scratch_assignment_actions.page.styl'));
const origin = 'https://scratch-list.test';
const people = ['安安', '陈子墨', '方小北', '李沐阳', '林一诺', '小雨', '张乐', '周子涵'].map((name, i) => ({
    uid: 41 + i, name, uname: `Learner${41 + i}`, total: i === 7 ? 0 : 6, completed: [3, 2, 3, 6, 1, 4, 5, 0][i],
    pendingReview: [2, 1, 0, 0, 0, 0, 0, 0][i], changesRequested: i === 1 || i === 2 ? 1 : 0,
    firstPendingId: ['art-v2', 'maze-v3'][i] || null,
}));
const assignments = [
    { _id: 'maze', title: '第 6 课 · 小猫走迷宫', deadline: '2026-12-29 20:00', objectiveQuiz: { total: 5 } },
    { _id: 'star', title: '太空探险 · 收集星星', deadline: '2026-12-28 18:30', audience: 'selected', recipientIds: [42, 43, 44] },
    { _id: 'quiz', title: '循环与条件判断小测', projectRequired: false, objectiveQuiz: { total: 8 }, deadline: '2026-12-28 19:00' },
    { _id: 'art', title: '创作一个会跳舞的角色', audience: 'selected', recipientIds: [42] },
    { _id: 'weather', title: '我的天气预报员', deadline: '2026-12-24 20:00', objectiveQuiz: { total: 4 } },
    { _id: 'music', title: '会唱歌的钢琴', deadline: '2026-12-21 18:00' },
];
const data = {
    url: (name, p = {}) => `/${name}${p.workId || p.assignmentId || p.submissionId ? '/' + (p.workId || p.assignmentId || p.submissionId) : ''}${p.query ? '?' + new URLSearchParams(p.query) : ''}`,
    datetimeSpan: String, isTeacher: true, now: '2026-12-27 21:00', page: 1, numPages: 1,
    assignments, studentOptions: people, udict: Object.fromEntries(people.map((s) => [s.uid, { displayName: s.name, uname: s.uname }])),
    assignmentStates: {
        maze: { total: 8, completed: 4, pendingReview: 3, firstPendingId: 'maze-v3' },
        star: { total: 3, completed: 1, pendingReview: 1, firstPendingId: 'star-v1', changesRequested: 1 },
        quiz: { total: 8, completed: 7 }, art: { total: 1, completed: 0 }, weather: { total: 8, completed: 8 }, music: { total: 8, completed: 8 },
    },
    assignmentSummary: { total: 6, completed: 2, incomplete: 4, pendingAssignments: 2, pendingReview: 4, returnedAssignments: 1 },
};
const individual = {
    studentView: true, selectedStudent: 42, selectedName: people[1].name, selectedLearner: people[1],
    assignmentStates: {
        maze: { total: 1, pendingReview: 1, submissionId: 'maze-v3', objectiveTotal: 5, objectiveAnswered: 5, objectiveCorrect: 4 },
        star: { total: 1, changesRequested: 1, reviewed: true, submissionId: 'star-v1' },
        quiz: { total: 1, completed: 0, objectiveTotal: 8, objectiveAnswered: 5, objectiveCorrect: 5 },
        art: { total: 1, notStarted: 1 },
        weather: { total: 1, completed: 1, reviewed: true, submissionId: 'weather-v3', objectiveTotal: 4, objectiveAnswered: 4, objectiveCorrect: 4 },
        music: { total: 1, completed: 1, reviewed: true, submissionId: 'music-v1' },
    },
    assignmentSummary: { total: 6, completed: 2, incomplete: 4, pendingAssignments: 1, pendingReview: 1, returnedAssignments: 1 },
};
function render(opts) {
    const body = env.renderString(source, { ...data, ...opts });
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${styles}</style></head>
        <body style="background:#f4f7fb;margin:0;padding:12px 0">${read('templates/partials/scratch_style.html')}
        <div class="row"><div class="columns"><main class="scratch-app">${body}</main></div></div>
        <script>const module={exports:{}};const require=()=>({NamedPage:class{constructor(name,run){this.run=run}}});
        ${actions};module.exports.default.run()</script></body></html>`;
}
let playwright;
for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
    try { playwright = require(location); break; } catch { /* Try the bundled runtime. */ }
}
let browser;
before(async () => {
    const executablePath = [process.env.HERO_CHROMIUM_PATH, playwright?.chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find((p) => p && fs.existsSync(p));
    assert(executablePath, 'Playwright and Chromium are required for Scratch assignment list tests');
    browser = await playwright.chromium.launch({ executablePath, headless: true });
});
after(async () => browser?.close());
async function fixture(t, opts = {}) {
    const page = await browser.newPage({ viewport: { width: 1360, height: 870 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    const html = render(opts);
    await page.route('**/*', (route) => route.request().isNavigationRequest()
        ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
    await page.goto(`${origin}/scratch_assignments`);
    return page;
}
const shot = async (page, name) => {
    if (process.env.SCRATCH_LIST_SHOTS) await page.screenshot({ path: path.join(process.env.SCRATCH_LIST_SHOTS, `hydro-saw-${name}.png`) });
};
it('keeps review, progress and edit actions usable on narrow phones, tablets and desktop', async (t) => {
    const page = await fixture(t);
    assert.equal(await page.locator('[data-saw-roster]').count(), 0);
    assert.equal(await page.locator('input[name=view]').inputValue(), 'assignments');
    const row = page.locator('.saw-row').first();
    assert.equal(await row.locator('.is-review').getAttribute('href'), '/scratch_submission/maze-v3');
    assert.equal(await row.locator('.saw-sub a').getAttribute('href'), '/scratch_assignment/maze?progress=incomplete#student-progress');
    assert.equal(await page.locator('.saw-row').nth(1).locator('.saw-sub a').getAttribute('href'),
        '/scratch_assignment/star?progress=changes_requested#student-progress');
    assert.equal(await row.locator('a.saw-icon').getAttribute('href'), '/scratch_assignment_edit/maze');
    for (const width of [1360, 390, 320, 375, 768, 801, 1024]) {
        await page.setViewportSize({ width, height: 870 });
        await shot(page, width);
        const overflow = await page.evaluate(() => [...document.querySelectorAll('html,.saw,.saw-row,.saw-tools,.saw-fields,.saw-desk')]
            .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => [el.className, el.clientWidth, el.scrollWidth]));
        assert.deepEqual(overflow, [], `Unexpected horizontal overflow at ${width}px: ${JSON.stringify(overflow)}`);
        for (const selector of ['.is-review', '.saw-remove']) await row.locator(selector).click({ trial: true });
    }
    await row.locator('.saw-remove').click();
    assert.equal(await page.locator('[data-assignment-delete-name]').textContent(), assignments[0].title);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('[data-assignment-delete-dialog]').isVisible(), false);
});
it('fits the learner roster, personal progress and grading controls at desktop, tablet and phone widths', async (t) => {
    const page = await fixture(t, individual);
    const menu = page.locator('[data-saw-roster]');
    const toggle = menu.locator('[data-saw-toggle]');
    const overflow = [];
    for (const width of [1360, 1024, 901, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 870 });
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot(page, 'learners-' + width);
        assert.equal(await toggle.isVisible(), width <= 900);
        if (width <= 900) {
            assert.equal(await menu.locator('[data-saw-find]').isVisible(), false);
            await toggle.click();
            await shot(page, 'chooser-' + width);
        }
        await menu.locator('[aria-current=true]').click({ trial: true });
        const clipped = await page.evaluate(() => [...document.querySelectorAll(
            'html,.saw,.saw-heading,.saw-profile,.saw-commands,.saw-roster,.saw-learners,.saw-row,.saw-actions,.saw-tools,.saw-fields,.saw-desk',
        )].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => [el.className, el.clientWidth, el.scrollWidth]));
        if (clipped.length) overflow.push([width, clipped]);
        if (width <= 900) {
            await menu.locator('[data-saw-find]').press('Escape');
            assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        }
        for (const selector of ['.saw-profile .saw-primary', '.saw-row .is-review']) await page.locator(selector).click({ trial: true });
    }
    assert.deepEqual(overflow, [], 'Unexpected horizontal overflow: ' + JSON.stringify(overflow));
});
it('filters the roster by name, account and UID, handles keyboard navigation and clears stale assignment filters on learner change', async (t) => {
    const page = await fixture(t, { ...individual, filter: 'pending', q: '迷宫' });
    const menu = page.locator('[data-saw-roster]');
    const search = menu.locator('[data-saw-find]');
    for (const value of ['子墨', 'learNER42', '42']) {
        await search.fill(value);
        assert.deepEqual(await menu.locator('[data-saw-person]:visible b').allTextContents(), ['陈子墨']);
    }
    await search.fill('不存在');
    assert.equal(await menu.locator('[data-saw-no-person]').isVisible(), true);
    await search.fill('42');
    await search.press('ArrowDown');
    assert.equal(await page.locator(':focus').getAttribute('href'), '/scratch_assignments?student=42');
    await page.keyboard.press('Escape');
    assert.equal(await search.inputValue(), '');
    await menu.locator('[data-saw-pending]').check();
    assert.deepEqual(await menu.locator('[data-saw-person]:visible b').allTextContents(), ['安安', '陈子墨']);
    await search.fill('41');
    await Promise.all([page.waitForURL('**/*student=41'), search.press('Enter')]);
    const query = new URL(page.url()).searchParams;
    assert.deepEqual([query.get('q'), query.get('filter'), query.get('student')], [null, null, '41']);
});
it('keeps a selected learner in create, search and progress links and never exposes teacher controls on learner pages', async (t) => {
    const page = await fixture(t, { ...individual, filter: 'incomplete', assignments: [assignments[3]] });
    assert.equal(await page.locator('.saw-primary').getAttribute('href'), '/scratch_assignment_create?student=42');
    assert.equal(await page.locator('.saw-progress .saw-status').getAttribute('href'), '/scratch_assignment/art?student=42#student-progress');
    await page.locator('input[name=q]').fill('角色');
    await Promise.all([page.waitForURL('**/*q=*'), page.locator('input[name=q]').press('Enter')]);
    const query = new URL(page.url()).searchParams;
    assert.deepEqual([query.get('q'), query.get('filter'), query.get('student')], ['角色', 'incomplete', '42']);
    const student = await fixture(t, { isTeacher: false, assignments: [assignments[0]], assignmentStates: { maze: { status: 'new' } } });
    assert.equal(await student.locator('.sct-assignment-card').count(), 1);
    assert.equal(await student.locator('[data-saw-roster],.saw,[data-assignment-action],[data-assignment-delete-dialog]').count(), 0);
    assert.equal(await student.locator('.sct-card-actions a').getAttribute('href'), '/scratch_assignment/maze');
});
it('keeps the archive searchable and restores only the chosen assignment', async (t) => {
    const page = await fixture(t, { showDeleted: true, q: '迷宫', assignments: [assignments[0]] });
    assert.equal(await page.locator('.saw-review,.is-review,.saw-remove,[data-saw-roster]').count(), 0);
    assert.equal(await page.locator('.saw-search input[name=status]').inputValue(), 'deleted');
    await shot(page, 'archive');
    const posts = [];
    await page.route('**/scratch_assignment/maze', (route) => {
        posts.push([route.request().method(), route.request().postData()]);
        return route.fulfill({ json: { ok: true, url: '/restored' } });
    });
    await Promise.all([page.waitForURL('**/restored'), page.locator('[data-assignment-action=restore]').click()]);
    assert.deepEqual(posts, [['POST', 'operation=restore']]);
});
