const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { test } = require('node:test');
const { transformSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const { fixture, studentDetail, render } = require('./fixtures/training_dashboard');

const source = fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src/handler/manage.ts'), 'utf8');
const klass = source.slice(source.indexOf('class SystemTrainingDashboardHandler'), source.indexOf('class SystemScriptHandler'));
const scope = { workspaceId: 'school', domains: [{ id: 'python', name: 'Python 训练' }, { id: 'cpp', name: 'C++ 训练' }] };
function setup(load = async () => ({ rows: [] })) {
    const scopeLookups = [];
    const module = { exports: {} };
    vm.runInNewContext(transformSync(`${klass}\nmodule.exports = SystemTrainingDashboardHandler;`, { loader: 'ts', format: 'cjs' }).code, {
        module, Handler: class {},
        trainingDashboardScope: async (h) => { scopeLookups.push(h.user._id); return scope; }, loadTrainingDashboard: load,
    });
    const handler = Object.assign(new module.exports(), {
        user: { _id: 10 }, request: { query: {}, headers: {} }, response: { addHeader() {} },
    });
    return { handler, scopeLookups };
}

test('the dashboard no longer issues or revokes manual sync tokens', async () => {
    const { handler } = setup();
    assert.equal(handler.postIssueClassToken, undefined);
    assert.equal(handler.postRevokeClassToken, undefined);
    await handler.get();
    assert.equal(Object.hasOwn(handler.response.body.dashboard, 'integration'), false);
});

test('teacher follows a learner and weekly problem filter and still sees the correct class time', async (t) => {
    const dashboards = [];
    const { handler } = setup(async (h) => {
        const { period = '7d', q = '', student = '12', domains = 'python,cpp', page = '1' } = h.request.query;
        const detail = student === '13' ? studentDetail({ uid: 13, name: '秦济舟', uname: 'qin' }) : studentDetail();
        dashboards.push({ student: detail.uid, period, domains, q });
        return fixture({ period, q, detail, currentQuery: { period, domains, q, page, student: String(detail.uid) } });
    });
    async function get(url) {
        const address = new URL(url, 'https://school.test');
        handler.request.query = Object.fromEntries(address.searchParams);
        await handler.get();
        assert.equal(handler.response.template, 'manage_training_dashboard.html');
        const dom = new JSDOM(render(handler.response.body.dashboard), { url: address.href });
        t.after(() => dom.window.close());
        return dom.window.document;
    }
    let document = await get('/d/python/manage/training-dashboard?q=1&domains=python');
    const learner = [...document.querySelectorAll('[data-training-student-link]')].find(a => a.textContent.includes('秦济舟'));
    assert.ok(learner);
    document = await get(learner.href);
    assert.equal(document.querySelector('[data-heading-student]').textContent.trim(), '秦济舟');
    const week = [...document.querySelectorAll('[data-problem-period]')].find(a => new URL(a.href).searchParams.get('period') === 'thisWeek');
    assert.ok(week);
    document = await get(week.href);
    assert.equal(document.querySelector('[data-heading-student]').textContent.trim(), '秦济舟');
    assert.equal(document.querySelector('[data-study-period=week] [data-time=class]').textContent.trim(), '10 分钟');
    assert.deepEqual(dashboards.at(-1), { student: 13, period: 'thisWeek', domains: 'python', q: '1' });
});

test('normal dashboard requests resolve the teacher scope once and keep the learner report out of shared caches', async () => {
    let readScope;
    const { handler, scopeLookups } = setup(async (_handler, _time, authorizedScope) => {
        readScope = authorizedScope;
        return { rows: [] };
    });
    const headers = new Map();
    handler.response.addHeader = (key, value) => headers.set(key, value);
    await handler.prepare();
    await handler.get();
    assert.deepEqual(scopeLookups, [handler.user._id]);
    assert.equal(readScope, scope);
    assert.match(headers.get('Cache-Control'), /private.*no-store/);
    assert.match(headers.get('Vary'), /Cookie.*Authorization/);
});

test('a dashboard fragment uses the same authorized report and private cache rules as a full visit', async () => {
    const { handler, scopeLookups } = setup();
    const headers = new Map();
    handler.response.addHeader = (key, value) => headers.set(key, value);
    handler.request.headers['x-training-dashboard'] = 'fragment';
    await handler.prepare();
    await handler.get();
    assert.equal(handler.response.template, 'partials/training_dashboard_view.html');
    assert.deepEqual(scopeLookups, [handler.user._id]);
    assert.match(headers.get('Cache-Control'), /private.*no-store/);
});
