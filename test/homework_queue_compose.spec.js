const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const esbuild = require('esbuild');
const { JSDOM } = require('jsdom');
const nunjucks = require('nunjucks');

const ui = path.resolve(__dirname, '../packages/ui-default');
const templates = path.join(ui, 'templates');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(templates), { autoescape: true });
env.addFilter('json', JSON.stringify);
const template = fs.readFileSync(path.join(templates, 'homework_edit.html'), 'utf8')
    .replace('{% extends "layout/basic.html" %}', '');
const script = esbuild.buildSync({
    entryPoints: [path.join(ui, 'pages/homework_edit.page.ts')],
    alias: { 'vj/components/homework_problem_picker': path.join(ui, 'components/homework_problem_picker.ts') },
    bundle: true, write: false, packages: 'external', platform: 'node', format: 'cjs',
}).outputFiles[0].text;
const students = [
    { uid: 42, displayName: '小明', uname: 'ming' },
    { uid: 43, displayName: '小红', uname: 'hong' },
];
const problem = { domainId: 'python', docId: 52, pid: 'P52', title: '连续奇数和' };

function compose(t, initial = {}, fetch = () => { throw new Error('Unexpected search'); }) {
    const html = env.renderString(template, {
        homeworkQueue: true,
        homeworkStudentOptions: students,
        homeworkSourceDomains: [{ id: 'cpp', name: 'C++ 训练' }, { id: 'python', name: 'Python 训练' }],
        homeworkProblems: [],
        homeworkSourceSearchUrl: '/d/cpp/homework/problem-sources',
        url: (name, { query } = {}) => `/d/cpp/homework${query ? `?${new URLSearchParams(query)}` : ''}`,
        ...initial,
    });
    const dom = new JSDOM(html, { url: 'https://example.test/d/cpp/homework/create', pretendToBeVisual: true });
    t.after(() => dom.window.close());
    const mod = { exports: {} };
    let init;
    vm.runInNewContext(script, {
        module: mod,
        exports: mod.exports,
        require(name) {
            if (name === 'vj/misc/Page') return { NamedPage: class { constructor(_name, callback) { init = callback; } } };
            return {};
        },
        document: dom.window.document,
        window: dom.window,
        Event: dom.window.Event,
        URL,
        setTimeout: dom.window.setTimeout.bind(dom.window),
        clearTimeout: dom.window.clearTimeout.bind(dom.window),
        AbortController,
        fetch,
    });
    init('homework_create');
    const form = dom.window.document.querySelector('[data-homework-queue-compose]');
    const find = (selector) => form.querySelector(selector);
    return {
        find,
        data: () => Object.fromEntries(new dom.window.FormData(form)),
        searchStudents(term) {
            const search = find('[data-homework-student-search]');
            search.value = term;
            search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        },
    };
}

it('preselects the learner and topic from the problem bank and submits no homework bundle fields', (t) => {
    const { find, data } = compose(t, { assignedUsers: '42', homeworkProblems: [problem] });
    assert.equal(find('[data-homework-recipient][value="42"]').checked, true);
    assert.equal(find('[data-homework-source]').value, 'python');
    assert.equal(find('[data-homework-add]').disabled, false);
    assert.equal(find('.homework-compose a').getAttribute('href'), '/d/cpp/homework?uid=42');
    assert.deepEqual(data(), {
        operation: 'add_problems',
        assignedUsers: '42',
        problemSources: JSON.stringify([{ domainId: 'python', docId: 52 }]),
    });
});

it('keeps the selection while filtering learners and requires at least one learner and question', (t) => {
    const { find, data, searchStudents } = compose(t, { assignedUsers: '42', homeworkProblems: [problem] });
    searchStudents('hong');
    assert.equal(find('[data-homework-recipient][value="42"]').closest('label').hidden, true);
    assert.equal(find('[data-homework-recipient][value="43"]').closest('label').hidden, false);
    find('[data-homework-recipient][value="43"]').click();
    assert.equal(data().assignedUsers, '42,43');
    find('[data-homework-selected] button').click();
    assert.equal(find('[data-homework-add]').disabled, true);
});

it('adds a result from a different source bank and requires a selected learner', { timeout: 2000 }, async (t) => {
    let requestedUrl;
    const fetch = async (url) => {
        requestedUrl = url;
        return { ok: true, json: async () => ({ pdocs: [problem] }) };
    };
    const { find, data } = compose(t, {}, fetch);
    const source = find('[data-homework-source]');
    const results = find('[data-homework-results]');
    const view = source.ownerDocument.defaultView;
    const displayed = new Promise((resolve) => {
        const observer = new view.MutationObserver(() => {
            if (results.firstElementChild) {
                observer.disconnect();
                resolve();
            }
        });
        observer.observe(results, { childList: true });
    });
    source.value = 'python';
    source.dispatchEvent(new view.Event('change', { bubbles: true }));
    await displayed;
    assert.equal(requestedUrl.searchParams.get('sourceDomain'), 'python');
    find('[data-homework-results] button').click();
    assert.equal(find('[data-homework-add]').disabled, true);
    find('[data-homework-recipient][value="42"]').click();
    assert.equal(find('[data-homework-add]').disabled, false);
    assert.deepEqual(JSON.parse(data().problemSources), [{ domainId: 'python', docId: 52 }]);
});
