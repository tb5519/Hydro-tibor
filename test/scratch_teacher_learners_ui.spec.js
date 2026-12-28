const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { it } = require('node:test');
const { transformSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const nunjucks = require('nunjucks');

const ui = path.resolve(__dirname, '../packages/ui-default');
const templates = path.join(ui, 'templates');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(templates), { autoescape: true });
env.addFilter('json', JSON.stringify);
const source = fs.readFileSync(path.join(templates, 'scratch_assignments.html'), 'utf8').replace(/{% extends "[^"]+" %}/, '');
const script = transformSync(fs.readFileSync(path.join(ui, 'pages/scratch_assignment_actions.page.ts'), 'utf8'),
    { loader: 'ts', format: 'cjs' }).code;
const selected = { uid: 42, name: '晓雨', uname: 'RainSun', total: 2, completed: 1, pendingReview: 1, firstPendingId: 'maze-v2', changesRequested: 0 };
const other = { uid: 142, name: '晓雨', uname: 'BlueSky', total: 4, completed: 2, pendingReview: 2, firstPendingId: 'other-v1', changesRequested: 0 };
const newcomer = { uid: 65, name: '小风 <新同学>', uname: 'Wind', total: 0, completed: 0, pendingReview: 0, changesRequested: 0 };
const people = [selected, other, newcomer];
const maze = { _id: 'maze', title: '猫咪迷宫', audience: 'selected', recipientIds: [42, 142], projectRequired: true };
const quiz = { _id: 'quiz', title: '判断条件练习', audience: 'all', projectRequired: false, objectiveQuiz: { total: 5 } };
const empty = { assignments: [], assignmentStates: {}, count: 0, assignmentSummary: { total: 0, completed: 0, pendingAssignments: 0, pendingReview: 0 } };

function render(t, overrides = {}) {
    const html = env.renderString(source, {
        url: (name, p = {}) => {
            const id = p.assignmentId || p.submissionId || p.workId;
            return `/${name}${id ? '/' + id : ''}${p.query ? '?' + new URLSearchParams(p.query) : ''}`;
        },
        datetimeSpan: String, isTeacher: true, studentView: true, studentOptions: people,
        selectedStudent: selected.uid, selectedName: selected.name, selectedLearner: selected,
        page: 1, numPages: 1, assignments: [maze, quiz], count: 2,
        assignmentSummary: { total: 2, completed: 1, incomplete: 1, pendingAssignments: 1, pendingReview: 1, returnedAssignments: 0 },
        assignmentStates: {
            maze: { total: 1, completed: 0, pendingReview: 1, firstPendingId: 'maze-v2', submissionId: 'maze-v2', reviewed: false },
            quiz: { total: 1, completed: 1, objectiveTotal: 5, objectiveAnswered: 5, objectiveCorrect: 4 },
        },
        ...overrides,
    });
    const dom = new JSDOM(html, { url: 'https://class.test/scratch_assignments', runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const all = (selector) => [...document.querySelectorAll(selector)];
    const urls = (route) => all('a[href]').map((a) => new URL(a.href)).filter((url) => url.pathname === '/' + route);
    return { dom, document, all, urls };
}

it('shows a distinct link per learner even with duplicate display names, and scopes new work and review to the current UID', (t) => {
    const { all, urls } = render(t);
    const roster = all('[data-saw-roster] [data-saw-person]');
    assert.deepEqual(roster.map((link) => new URL(link.href).searchParams.get('student')), ['42', '142', '65']);
    assert.deepEqual(roster.filter((link) => link.getAttribute('aria-current') === 'true'), [roster[0]]);
    assert.match(roster[2].textContent, /小风 <新同学>/);
    for (const route of ['scratch_assignment_create', 'scratch_submission/maze-v2', 'scratch_assignment/quiz']) {
        const links = urls(route);
        assert.ok(links.length, route);
        assert.ok(links.every((url) => url.searchParams.get('student') === '42'), route);
    }
    assert.equal(all('[data-assignment-action="delete"]').length, 0, 'A shared assignment cannot be deleted from a personal list');
    assert.equal(urls('scratch_assignment_edit/maze').length, 0);
    assert.equal(urls('scratch_objective_quiz/quiz')[0].searchParams.get('uid'), '42');
    assert.ok(urls('scratch_assignments').some((url) => url.searchParams.get('view') === 'assignments'));
});

it('keeps assignment searches and status tabs on the current learner and the direct work link on their saved draft', (t) => {
    const { dom, all, urls } = render(t, { q: '迷宫', filter: 'incomplete', assignments: [maze],
        assignmentStates: { maze: { total: 1, completed: 0, workId: 'draft-42', hasSavedWork: true } } });
    const form = new dom.window.FormData(all('input[name=q]')[0].form);
    assert.deepEqual([form.get('student'), form.get('filter'), form.get('q')], ['42', 'incomplete', '迷宫']);
    const tabs = urls('scratch_assignments').filter((url) => url.searchParams.has('filter'));
    assert.ok(tabs.some((url) => url.searchParams.get('filter') === 'completed'));
    assert.ok(tabs.every((url) => url.searchParams.get('student') === '42'));
    assert.equal(urls('scratch_work/draft-42').length, 1);
});

it('filters the roster by name, account or UID without changing the selected learner or opening their work', (t) => {
    const { dom, document, all } = render(t);
    const mod = { exports: {} };
    const requirePage = () => ({ NamedPage: class { constructor(name, run) { this.run = run; } } });
    dom.window.Function('module', 'exports', 'require', script)(mod, mod.exports, requirePage);
    mod.exports.default.run();
    const input = document.querySelector('[data-saw-roster] [data-saw-find]');
    const message = document.querySelector('[data-saw-roster] [data-saw-no-person]');
    const pending = document.querySelector('[data-saw-roster] [data-saw-pending]');
    const visible = () => all('[data-saw-roster] [data-saw-person]:not([hidden])').map((link) => new URL(link.href).searchParams.get('student'));
    const search = (value, expected) => {
        input.value = value;
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        assert.deepEqual(visible(), expected);
        assert.equal(message.hidden, expected.length !== 0);
        assert.equal(new URL(document.querySelector('[data-saw-person][aria-current=true]').href).searchParams.get('student'), '42');
    };
    search('晓雨', ['42', '142']);
    search(' blueSKY ', ['142']);
    search('65', ['65']);
    search('不存在', []);
    search('', ['42', '142', '65']);
    pending.click();
    assert.deepEqual(visible(), ['42', '142']);
    search('小风', []);
    pending.click();
    assert.deepEqual(visible(), ['65']);
});

it('lets a teacher assign the first task directly to a newcomer and never falls back to a different learner', (t) => {
    const { urls } = render(t, { ...empty, selectedStudent: newcomer.uid, selectedName: newcomer.name, selectedLearner: newcomer });
    const links = urls('scratch_assignment_create');
    assert.ok(links.length);
    assert.ok(links.every((url) => url.searchParams.get('student') === '65'));
    assert.equal(urls('scratch_submission/maze-v2').length, 0);
});

it('never generates a fictitious learner target in an empty class', (t) => {
    const { all, urls, document } = render(t, { ...empty, studentOptions: [], selectedStudent: 0, selectedName: '', selectedLearner: null });
    assert.match(document.body.textContent, /暂无学员/);
    assert.equal(all('[data-saw-person], [data-assignment-action], a[href*="scratch_submission/"]').length, 0);
    assert.ok(urls('scratch_assignment_create').every((url) => !url.searchParams.has('student')));
    assert.ok(urls('scratch_assignments').some((url) => url.searchParams.get('view') === 'assignments'));
});

it('keeps the existing student assignment cards and links even if a teacher-only view flag is passed', (t) => {
    const { all, urls, document } = render(t, {
        isTeacher: false, assignments: [maze], assignmentStates: { maze: { status: 'new' } }, assignmentSummary: { total: 1, todo: 1 },
    });
    assert.equal(all('.sct-assignment-card').length, 1);
    assert.equal(all('[data-saw-roster], [data-saw-person], [data-assignment-action], a[href*="scratch_assignment_create"]').length, 0);
    assert.equal(document.body.textContent.includes(other.uname), false);
    assert.ok(urls('scratch_assignment/maze').every((url) => !url.search));
});
