const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { transformSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const nunjucks = require('nunjucks');

const ui = path.resolve(__dirname, '../packages/ui-default');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(ui, 'templates')), { autoescape: true });
env.addFilter('markdown', String);
env.addFilter('json', JSON.stringify);
const template = fs.readFileSync(path.join(ui, 'templates/scratch_assignment.html'), 'utf8').replace(/{% extends "[^"]+" %}/, '');
const script = transformSync(fs.readFileSync(path.join(ui, 'pages/scratch_assignment_progress.page.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
const learners = [
    { uid: 4, projectSubmitted: true, submissionId: 'first', objectiveAnswered: 3, objectiveUrl: '/quiz/4' },
    { uid: 14, projectSubmitted: true, submissionId: 'second' },
    { uid: 42, projectSubmitted: true, submissionId: 'redo', reviewed: true, changesRequested: true },
    { uid: 142, projectSubmitted: true, submissionId: 'other-redo', reviewed: true, changesRequested: true },
    { uid: 22, hasSavedWork: true, workId: 'draft' }, { uid: 23, status: 'new' },
    { uid: 24, completed: true, projectSubmitted: true, reviewed: true, submissionId: 'done' },
    { uid: 25, historical: true, projectSubmitted: true, submissionId: 'old' },
];
function setup(t, query, extra = {}) {
    const assignment = { _id: 'task', title: '课堂练习', projectRequired: true, objectiveQuiz: { total: 3 } };
    const dom = new JSDOM(env.renderString(template, {
        assignment, isTeacher: true, studentProgress: learners, assignmentProgress: { total: 7, completed: 1, pendingReview: 2, changesRequested: 2 },
        udict: { 14: { uname: 'Cat14', displayName: '小猫' } }, datetimeSpan: String, submissions: [], works: [], materials: [], objectiveResults: [],
        url: (name, params = {}) => `/${name}/${params.submissionId || params.workId || ''}`, ...extra,
    }), { url: `https://class.test/assignment${query}#student-progress` });
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const mod = { exports: {} };
    vm.runInNewContext(script, { document, module: mod, exports: mod.exports, require: () => ({ NamedPage: class {
        constructor(name, run) { this.run = run; }
    } }) });
    mod.exports.default.run();
    const get = (selector) => document.querySelector(selector);
    const visible = () => [...document.querySelectorAll('[data-progress-row]:not([hidden])')].map((row) => Number(row.dataset.uid));
    const search = (value) => {
        const field = get('[data-progress-search]');
        field.value = value; field.dispatchEvent(new dom.window.Event('input'));
    };
    return { get, visible, search, location: dom.window.location };
}
it('opens a precise learner and progress link, then clears each restriction without losing other URL state', (t) => {
    const { get, visible, search, location } = setup(t, '?progress=changes_requested&student=42&context=class');
    assert.deepEqual(visible(), [42]);
    assert.equal(get('[data-progress-filter=changes]').getAttribute('aria-pressed'), 'true');
    assert.equal(get('[data-progress-review]').hidden, true);
    search('');
    assert.deepEqual(visible(), [42, 142]);
    assert.equal(location.search, '?progress=changes_requested&context=class');
    get('[data-progress-reset]').click();
    assert.deepEqual(visible(), [4, 14, 42, 142, 22, 23, 24]);
    assert.equal(location.search, '?context=class');
    assert.equal(location.hash, '#student-progress');
});
it('distinguishes missing work and pending reviews, and reviews only a visible current submission', (t) => {
    const { get, visible, search, location } = setup(t, '?progress=incomplete');
    assert.deepEqual(visible(), [4, 14, 42, 142, 22, 23]);
    assert.equal(get('[data-progress-review]').pathname, '/scratch_submission/first');
    get('[data-progress-filter=missing]').click();
    assert.deepEqual(visible(), [22, 23]);
    assert.equal(get('[data-progress-review]').hidden, true);
    assert.equal(get('[data-uid="22"] .sc-button').pathname, '/scratch_work/draft');
    get('[data-progress-filter=pending]').click();
    search('cAt14');
    assert.deepEqual(visible(), [14]);
    assert.equal(get('[data-progress-review]').pathname, '/scratch_submission/second');
    assert.equal(location.search, '?progress=pending');
    search('');
    get('[data-progress-filter=history]').click();
    assert.deepEqual(visible(), [25]);
    assert.equal(get('[data-progress-review]').hidden, true);
    assert.equal(get('[data-uid="25"] .sc-button').pathname, '/scratch_submission/old');
});
it('omits grading actions in archived and quiz-only assignments and keeps teacher tools off the learner page', (t) => {
    const archived = setup(t, '?progress=pending', { assignment: { _id: 'task', title: '已删除', deletedAt: '2026-12-25' } });
    assert.equal(archived.get('[data-progress-review], .scd-review'), null);
    assert.equal(archived.get('[data-uid="4"] .sc-button').textContent.trim(), '查看记录');
    const quiz = setup(t, '?progress=new', { assignment: { _id: 'quiz', projectRequired: false, objectiveQuiz: { total: 3 } } });
    assert.deepEqual(quiz.visible(), [23]);
    assert.equal(quiz.get('[data-progress-review], [data-progress-filter=missing], [data-progress-filter=pending], .scd-project'), null);
    assert.equal(quiz.get('[data-uid="4"] a').pathname, '/quiz/4');
    const student = setup(t, '?student=4&progress=changes_requested', { isTeacher: false });
    assert.equal(student.get('.scd-teacher, [data-progress-row], [data-progress-review], [data-assignment-action]'), null);
    assert(student.get('.sct-student-progress'));
    assert(student.get('form[method=post]'));
});
