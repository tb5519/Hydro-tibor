const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const { JSDOM } = require('jsdom');
const nunjucks = require('nunjucks');
const esbuild = require('esbuild');
const stylus = require('stylus');

const root = path.resolve(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'packages/ui-default/templates/homework_main.html'), 'utf8')
    .replace('{% extends "layout/basic.html" %}', '');
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(root, 'packages/ui-default/templates')), { autoescape: true });
const script = esbuild.buildSync({
    entryPoints: [path.join(root, 'packages/ui-default/pages/homework_main.page.js')],
    bundle: true, write: false, packages: 'external', platform: 'node', format: 'cjs',
}).outputFiles[0].text;
const assignments = [
    { id: 'one', title: '循环练习', acceptedProblems: 2, totalProblems: 5, percent: 40 },
    { id: 'two', title: '变量练习', acceptedProblems: 3, totalProblems: 3, percent: 100 },
];
const students = [
    { uid: 7, totalHomeworks: 2, completedHomeworks: 1, totalProblems: 8, acceptedProblems: 5, percent: 63, done: false, incompleteAssignments: [assignments[0]], completedAssignments: [assignments[1]] },
    { uid: 8, totalHomeworks: 1, completedHomeworks: 1, totalProblems: 3, acceptedProblems: 3, percent: 100, done: true, incompleteAssignments: [], completedAssignments: [assignments[1]] },
];
const pendingDoc = { docId: 'one', title: '循环练习', pids: [1, 2, 3, 4, 5], homeworkProgress: { acceptedProblems: 2, totalProblems: 5, percent: 40, started: true } };
const completedDoc = { docId: 'two', title: '变量练习', pids: [6, 7, 8], homeworkProgress: { acceptedProblems: 3, totalProblems: 3, percent: 100, done: true } };
function render(overrides = {}) {
    return env.renderString(template, {
        canManageHomework: true, canCreateHomework: true, view: 'students',
        homeworkStudentProgress: {
            students, totalHomeworks: 2,
            udict: { 7: { _id: 7, displayName: '小明', uname: 'ming' }, 8: { _id: 8, displayName: '小红', uname: 'hong' } },
        },
        tdocs: [], completedTdocs: [], homeworkCategories: [], homeworkStudentOptions: [],
        category: '__all__', tpcount: 1,
        avatarUrl: () => '/avatar.png',
        handler: { user: { own: () => true, hasPerm: () => true } },
        perm: { PERM_EDIT_HOMEWORK: 1 },
        paginator: { render: () => new nunjucks.runtime.SafeString('<nav class="pager">翻页</nav>') },
        url(name, options = {}) {
            const prefix = { homework_main: '/homework', homework_create: '/homework/create', homework_detail: `/homework/${options.tid}`, homework_edit: `/homework/${options.tid}/edit` }[name];
            return `${prefix}${options.query ? `?${new URLSearchParams(options.query)}` : ''}`;
        },
        ...overrides,
    });
}
function harness(t, overrides = {}, url = 'https://example.test/d/class-a/homework') {
    const dom = new JSDOM(`<body class="page--homework_main">${render(overrides)}</body>`, { url, pretendToBeVisual: true });
    t.after(() => dom.window.close());
    const $ = require('jquery')(dom.window);
    dom.window.matchMedia = () => ({ matches: true });
    let init;
    const mod = { exports: {} };
    vm.runInNewContext(script, {
        module: mod, exports: mod.exports,
        require: (name) => {
            if (name === 'jquery') return $;
            if (name === 'vj/misc/Page') return { NamedPage: class { constructor(_name, callback) { init = callback; } } };
            return require(name);
        },
        document: dom.window.document, window: dom.window, URL: dom.window.URL,
        DOMParser: dom.window.DOMParser, AbortController: dom.window.AbortController,
        fetch: (...args) => dom.window.fetch(...args),
    });
    init();
    const doc = dom.window.document;
    const find = (selector) => doc.querySelector(selector);
    const input = (selector, value) => { const el = find(selector); el.value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    return { dom, doc, find, input };
}
function waitForHomeworkView(dom, view) {
    const admin = dom.window.document.querySelector('[data-homework-admin]');
    return new Promise((resolve, reject) => {
        const finish = (error) => {
            observer.disconnect();
            clearTimeout(timeout);
            if (error) reject(error);
            else resolve();
        };
        const check = () => {
            if (admin.dataset.homeworkView === view && admin.getAttribute('aria-busy') === 'false') finish();
        };
        const observer = new dom.window.MutationObserver(check);
        const timeout = setTimeout(() => finish(new Error(`Homework view ${view} did not finish loading`)), 5000);
        observer.observe(admin, { attributes: true, attributeFilter: ['data-homework-view', 'aria-busy'] });
        check();
    });
}

describe('individual homework question lists', () => {
    const learners = [{ uid: 7, displayName: '小明', uname: 'ming' }, { uid: 8, displayName: '小红', uname: 'hong' }];
    const questions = [
        { key: 1, pid: 'P1001', title: '循环求和', sourceName: 'Python 训练', href: '/p/P1001?tid=old', completed: false, score: 0 },
        { key: 2, pid: 'P1002', title: '循环练习', sourceName: 'C++ 训练', href: '/p/P1002?tid=queue', completed: true, score: 100 },
        { key: 3, pid: 'P1003', title: '数组求和', sourceName: '', href: '/p/P1003?tid=queue', completed: false, score: null },
    ];
    const homeworkQueue = { learners, selected: learners[0], questions, canRemove: true };
    const learnerResponse = (selected, items = questions) => ({
        ok: true, redirected: false,
        text: async () => JSDOM.fragment(render({ homeworkQueue: { ...homeworkQueue, selected, questions: items } }))
            .querySelector('.homework-queue__workspace').outerHTML,
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it('changes only the workspace, keeping both searches, the completion filter, roster scroll and native links', async (t) => {
        const { dom, find, input } = harness(t, { homeworkQueue }, 'https://example.test/homework');
        const roster = find('.homework-queue__learners');
        const second = roster.lastElementChild;
        const requests = [];
        dom.window.fetch = async (url, options) => {
            requests.push({ url: new URL(url), options });
            return learnerResponse(learners[1], [{ ...questions[1], recentlyCompleted: true }]);
        };
        input('[data-homework-queue-learner-search]', '小');
        roster.scrollTop = 130;
        input('[data-homework-queue-search]', 'P1002');
        find('[data-homework-queue-view="recent"] span').click();
        const modified = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true });
        // Observe modified clicks without allowing jsdom to navigate.
        dom.window.document.addEventListener('click', (event) => {
            assert.equal(event.defaultPrevented, false);
            event.preventDefault();
        }, { once: true });
        second.dispatchEvent(modified);
        assert.equal(requests.length, 0);
        second.querySelector('b').click();
        assert(find('.homework-queue__workspace[inert]'));
        await settle();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url.searchParams.get('workspace'), '1');
        assert.equal(requests[0].url.searchParams.get('uid'), '8');
        assert.equal(requests[0].options.cache, 'no-store');
        assert.equal(dom.window.location.search, '?uid=8&view=recent');
        assert.equal(find('.homework-queue__learners'), roster);
        assert.equal(roster.scrollTop, 130);
        assert.equal(find('[data-homework-queue-learner-search]').value, '小');
        assert.equal(find('[aria-current]'), second);
        assert.equal(find('[data-homework-queue-search]').value, 'P1002');
        assert.equal(find('[aria-pressed="true"]').dataset.homeworkQueueView, 'recent');
        assert.equal(find('.homework-queue__add').getAttribute('href'), '/homework/create?uid=8');
        const remove = find('[data-homework-question-remove]');
        assert.equal(remove.elements.uid.value, '8');
        dom.window.confirm = () => false;
        assert.equal(remove.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })), false);
        input('[data-homework-queue-search]', 'other');
        assert.equal(find('[data-homework-queue-no-question]').hidden, false);
        find('[data-homework-queue-view="done"]').click();
        assert.equal(dom.window.location.search, '?uid=8&view=done');
        second.click();
        assert.equal(requests.length, 1);
    });

    it('animates every matching question on a successful switch, bounding total time and respecting reduced motion', async (t) => {
        const { dom, find, input } = harness(t, { homeworkQueue });
        const { window } = dom;
        const animations = [];
        let reduce = false;
        window.matchMedia = (query) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)' });
        window.Element.prototype.animate = function animate(frames, timing) {
            animations.push({ el: this, start: frames[0].transform, ...timing });
        };
        const links = find('.homework-queue__learners').children;
        const longList = Array.from({ length: 40 }, (_, i) => ({ ...questions[1], recentlyCompleted: i % 2 === 1, title: `练习 ${i}` }));
        const replies = [{ ok: false }, learnerResponse(learners[1], longList), learnerResponse(learners[0], []), learnerResponse(learners[1])];
        window.fetch = async () => replies.shift();
        find('[data-homework-queue-view="recent"]').click();
        input('[data-homework-queue-search]', '练习');
        links[1].click();
        await settle();
        assert.equal(animations.length, 0);
        find('[data-homework-queue-retry]').click();
        await settle();
        assert.equal(animations[0].el, find('.homework-queue__overview > div'));
        const matchingTitles = longList.filter((q) => q.recentlyCompleted).map((q) => q.title);
        assert.deepEqual(animations.slice(1).map(({ el }) => el.querySelector('a').textContent), matchingTitles);
        assert(animations.every(({ el, delay = 0, duration }) => !el.closest('[hidden], [inert]') && delay + duration <= 350));
        assert(animations.slice(1).every(({ delay }, i) => delay > (animations[i].delay || 0)));
        const down = animations[0].start;
        animations.length = 0;
        links[1].click();
        input('[data-homework-queue-search]', '');
        find('[data-homework-queue-view="pending"]').click();
        assert.equal(animations.length, 0);
        links[0].click();
        await settle();
        assert.equal(animations.length, 2);
        assert.notEqual(animations[0].start, down);
        assert.equal(animations[1].el, find('#homework-queue-pending .homework-queue__empty'));
        reduce = true;
        animations.length = 0;
        links[1].click();
        await settle();
        assert.equal(find('[aria-current]'), links[1]);
        assert.equal(animations.length, 0);
    });

    it('restores the default learner and matching filter on history navigation with no initial UID', async (t) => {
        const { dom, find } = harness(t, { homeworkQueue }, 'https://example.test/homework?view=recent');
        const { window } = dom;
        window.fetch = async (url) => learnerResponse(learners.find(({ uid }) => String(uid) === new URL(url).searchParams.get('uid')));
        find('[data-homework-queue-learner]:last-child').click();
        await settle();
        find('[data-homework-queue-view="done"]').click();
        const navigate = async (direction) => {
            const changed = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
            window.history[direction]();
            await changed;
            await settle();
        };
        await navigate('back');
        assert.equal(find('[data-homework-workspace-uid]').dataset.homeworkWorkspaceUid, '7');
        assert.equal(find('[aria-pressed="true"]').dataset.homeworkQueueView, 'recent');
        await navigate('forward');
        assert.equal(find('[data-homework-workspace-uid]').dataset.homeworkWorkspaceUid, '8');
        assert.equal(find('[aria-pressed="true"]').dataset.homeworkQueueView, 'done');
        assert.equal(window.history.length, 2);
    });

    it('ignores out-of-order learner responses, and cancels a switch back to the displayed learner', async (t) => {
        const third = { uid: 9, displayName: '小白', uname: 'bai' };
        const { dom, find } = harness(t, { homeworkQueue: { ...homeworkQueue, learners: [...learners, third] } });
        const links = find('.homework-queue__learners').children;
        const requests = [];
        dom.window.fetch = (_, { signal }) => new Promise((resolve) => requests.push({ signal, resolve }));
        links[1].click();
        links[1].click();
        const oldForm = find('[data-homework-question-remove]');
        dom.window.confirm = () => true;
        assert.equal(oldForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })), false);
        links[2].click();
        assert.equal(requests.length, 2);
        assert(requests[0].signal.aborted);
        requests[1].resolve(learnerResponse(third, []));
        await settle();
        requests[0].resolve(learnerResponse(learners[1]));
        await settle();
        assert.equal(find('[aria-current]'), links[2]);
        assert.equal(find('[data-homework-workspace-uid]').dataset.homeworkWorkspaceUid, '9');
        assert.equal(find('[data-homework-question-remove]'), null);
        assert.equal(dom.window.history.length, 2);
        links[1].click();
        links[2].click();
        assert(requests[2].signal.aborted);
        requests[2].resolve(learnerResponse(learners[1]));
        await settle();
        assert.equal(find('[aria-current]'), links[2]);
        assert.equal(find('[inert], [aria-busy], .is-error'), null);
    });

    it('keeps the correct learner on failure, rejects mismatched workspaces and retries without leaving the page', async (t) => {
        const { dom, find } = harness(t, { homeworkQueue }, 'https://example.test/homework?uid=7');
        const replies = [{ ok: false }, { ok: true, redirected: true }, learnerResponse(learners[0]), learnerResponse(learners[1])];
        dom.window.fetch = async () => replies.shift();
        const original = find('.homework-queue__workspace');
        find('[data-homework-queue-learner]:last-child').click();
        const retry = find('[data-homework-queue-retry]');
        for (let i = 0; i < 3; i++) {
            await settle();
            assert.equal(find('.homework-queue__workspace'), original);
            assert.equal(dom.window.location.search, '?uid=7');
            assert.equal(retry.hidden, false);
            assert.match(find('[data-homework-queue-status]').textContent, /小红.*小明/);
            retry.click();
        }
        await settle();
        assert.equal(retry.hidden, true);
        assert.equal(dom.window.location.search, '?uid=8');
        assert.equal(find('[data-homework-question-remove]').elements.uid.value, '8');
    });

    it('groups individual questions only by completion and links straight to each problem', (t) => {
        const { find, doc, input } = harness(t, { canManageHomework: false, homeworkQueue });
        assert.deepEqual([...doc.querySelectorAll('[data-homework-queue-view]')].map((tab) => tab.textContent.trim()),
            ['未完成 2', '最近 7 天完成 0', '所有已完成 1']);
        assert.equal(find('#homework-queue-pending a').getAttribute('href'), '/p/P1001?tid=old');
        assert.equal(find('[data-homework-question-remove]'), null);
        input('[data-homework-queue-search]', 'ｐ１００２');
        assert.equal(find('[data-homework-queue-no-question]').hidden, false);
        find('[data-homework-queue-view="done"]').click();
        assert.equal(find('#homework-queue-pending').hidden, true);
        assert.equal(find('[data-homework-queue-no-question]').hidden, true);
        assert.equal(find('#homework-queue-done a').getAttribute('href'), '/p/P1002?tid=queue');
    });

    it('filters a single set of rows by first AC, independently of latest submission and search', (t) => {
        const latest = {
            lastSubmittedAt: Date.parse('2027-01-01T10:25:01+08:00'),
            submittedLabel: '今天 10:25', submittedFull: '2027-01-01 10:25:01',
        };
        const older = { ...questions[1], ...latest, completedAt: Date.parse('2026-12-05T08:00:00Z') };
        const recent = {
            ...older, key: 4, pid: 'P1004', title: '新作业', recentlyCompleted: true, completedAt: latest.lastSubmittedAt,
        };
        const { doc, find, input } = harness(t, {
            homeworkQueue: { ...homeworkQueue, questions: [{ ...questions[0], ...latest }, older, questions[2], recent] },
        });
        assert.equal(doc.querySelectorAll('[data-homework-question]').length, 4);
        assert.equal(doc.querySelectorAll('.homework-queue__submitted').length, 3);
        assert.equal(find('#homework-queue-pending time').textContent, '今天 10:25');
        assert.equal(find('#homework-queue-pending time').getAttribute('datetime'), '2027-01-01 10:25:01+08:00');
        assert.equal(find('#homework-queue-pending li:last-child time'), null);
        const recentTab = find('[data-homework-queue-view="recent"]');
        assert.equal(recentTab.textContent.trim(), '最近 7 天完成 1');
        recentTab.click();
        assert.equal(recentTab.getAttribute('aria-pressed'), 'true');
        assert.equal(find('#homework-queue-done').hidden, false);
        const visible = () => [...doc.querySelectorAll('#homework-queue-done li:not([hidden]) .homework-queue__question-title')]
            .map((node) => node.textContent);
        assert.deepEqual(visible(), ['新作业']);
        assert.equal(find('[data-homework-queue-learner]:last-child').getAttribute('href'), '/homework?uid=8&view=recent');
        input('[data-homework-queue-search]', 'P1002');
        assert.equal(find('[data-homework-queue-no-question]').hidden, false);
        assert.equal(find('[data-homework-queue-no-recent]').hidden, true);
        find('[data-homework-queue-view="done"]').click();
        assert.deepEqual(visible(), ['循环练习']);
        input('[data-homework-queue-search]', '');
        assert.deepEqual(visible(), ['新作业', '循环练习']);
        assert.equal(find('.homework-queue__progress b').textContent, '2');
        find('[data-homework-queue-view="pending"]').click();
        assert.equal(find('[data-homework-queue-learner]').getAttribute('href'), '/homework?uid=7');
    });

    it('keeps the teacher filter across learners and shows a single meaningful empty state', (t) => {
        const { find, doc, input } = harness(t, { homeworkQueue }, 'https://example.test/homework?uid=7&view=recent');
        assert.equal(find('[data-homework-queue-view="recent"]').getAttribute('aria-pressed'), 'true');
        assert.equal(find('[data-homework-queue-no-recent]').hidden, false);
        assert.equal(doc.querySelectorAll('#homework-queue-done li:not([hidden])').length, 0);
        input('[data-homework-queue-search]', '循环');
        assert.equal(find('[data-homework-queue-no-recent]').hidden, true);
        assert.equal(find('[data-homework-queue-no-question]').hidden, false);
        const blank = harness(t, { homeworkQueue: { ...homeworkQueue, questions: [] } });
        blank.find('[data-homework-queue-view="recent"]').click();
        assert.equal(blank.find('#homework-queue-done p').hidden, true);
        assert.equal(blank.find('[data-homework-queue-no-recent]').hidden, false);
        blank.find('[data-homework-queue-view="done"]').click();
        assert.equal(blank.find('#homework-queue-done p').hidden, false);
        assert.equal(blank.find('[data-homework-queue-no-recent]').hidden, true);
    });

    it('makes each student row one focusable link with its judged score inside the click area', (t) => {
        const waiting = { ...questions[2], key: 4, hasSubmission: true };
        const { doc } = harness(t, {
            canManageHomework: false, homeworkQueue: { ...homeworkQueue, questions: [...questions, waiting] },
        });
        const rows = [...doc.querySelectorAll('[data-homework-question]')];
        assert(rows.every((row) => row.children.length === 1 && row.firstElementChild.tagName === 'A'));
        assert.deepEqual(rows.map((row) => row.querySelector('.homework-queue__score').textContent.trim()),
            ['0 分', '未提交', '暂无分数', '100 分']);
    });

    it('keeps teacher add and remove actions scoped to the selected learner', (t) => {
        const { dom, find, input } = harness(t, { homeworkQueue });
        assert.equal(find('[data-homework-queue-learner][aria-current]').getAttribute('href'), '/homework?uid=7');
        assert.equal(find('.homework-queue__add').getAttribute('href'), '/homework/create?uid=7');
        input('[data-homework-queue-learner-search]', 'hong');
        assert.equal(find('[data-homework-queue-learner][aria-current]').hidden, true);
        assert.equal(find('[data-homework-queue-learner]:last-child').hidden, false);
        const remove = find('[data-homework-question-remove]');
        assert.equal(find('.homework-queue__question-link'), null);
        assert.equal(find('.homework-queue__score'), null);
        assert.equal(remove.getAttribute('action'), '/homework');
        assert.equal(remove.elements.operation.value, 'remove_problem');
        assert.equal(remove.elements.uid.value, '7');
        assert.equal(remove.elements.pid.value, '1');
        dom.window.confirm = () => false;
        assert.equal(remove.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })), false);
    });
});

describe('homework workspace experience', () => {
    it('keeps student rows collapsed and completed homework hidden until explicitly expanded', (t) => {
        const { find } = harness(t);
        assert.equal(find('[data-homework-student-toggle]').getAttribute('aria-expanded'), 'false');
        assert.equal(find('#homework-student-7').hidden, true);
        find('[data-homework-student-toggle]').click();
        assert.equal(find('#homework-student-7').hidden, false);
        assert.equal(find('.homework-completed-fold').open, false);
        assert.equal(find('.homework-roster__assignment').getAttribute('href'), '/homework/one?uid=7');
        assert.equal(find('.homework-completed-fold a').getAttribute('href'), '/homework/two?uid=7');
        find('[data-homework-student-toggle]').click();
        assert.equal(find('#homework-student-7').hidden, true);
    });

    it('combines status and name/account/UID search without losing expanded rows', (t) => {
        const { find, input } = harness(t);
        find('[data-homework-student-toggle]').click();
        find('[data-homework-roster-filter="pending"]').click();
        assert.equal(find('[data-homework-visible-count]').textContent, '1 位学员');
        assert.equal(find('[data-homework-filter-count="pending"]').textContent, '1');
        input('[data-homework-roster-search]', 'ＭＩＮＧ');
        assert.equal(find('[data-homework-visible-count]').textContent, '1 位学员');
        input('[data-homework-roster-search]', '8');
        assert.equal(find('[data-homework-filter-empty]').hidden, false);
        find('[data-homework-clear-filters]').click();
        assert.equal(find('[data-homework-visible-count]').textContent, '2 位学员');
        assert.equal(find('#homework-student-7').hidden, false);
        assert.equal(find('[data-homework-roster-search]').value, '');
        assert.equal(find('[data-homework-roster-filter="all"]').getAttribute('aria-pressed'), 'true');
    });

    it('makes creation available from either teacher view but respects create permission', (t) => {
        const { find } = harness(t);
        assert.equal(find('.homework-hub__create').getAttribute('href'), '/homework/create');
        assert.equal(find('[data-homework-admin-view-link]:last-child').getAttribute('href'), '/homework?view=assignments&category=__all__');
        const denied = new JSDOM(render({ canCreateHomework: false }));
        t.after(() => denied.window.close());
        assert.equal(denied.window.document.querySelector('.homework-hub__create'), null);
    });

    it('uses compact assignment summaries with actionable learner and edit links in details', (t) => {
        const { find } = harness(t, {
            view: 'assignments', tdocs: [{ ...pendingDoc, content: 'A very long description', homeworkAssignmentSummary: {
                assignedCount: 2, completedCount: 1,
                assignedStudents: [{ uid: 7, name: '小明' }, { uid: 8, name: '小红' }], completedStudents: [{ uid: 8, name: '小红' }],
            } }],
        });
        const trigger = find('[data-homework-assignment-toggle]');
        assert.doesNotMatch(trigger.textContent, /小明|小红|very long/);
        assert.match(trigger.textContent, /5 道题/);
        assert.equal(find('#homework-assignment-one').hidden, true);
        trigger.click();
        assert.equal(find('#homework-assignment-one').hidden, false);
        assert.equal(find('.homework-student-chips a').getAttribute('href'), '/homework/one?uid=7');
        assert.equal(find('.homework-assignment__quick-add').getAttribute('action'), '/homework/one/edit');
        assert.equal(find('[name="operation"]').value, 'add_students');
        assert.equal(find('.homework-assignment__completion [role="progressbar"]').getAttribute('aria-valuenow'), '50');
    });

    it('switches teacher views without losing roster search/filter state or the creation action', async (t) => {
        const { dom, find, input } = harness(t);
        input('[data-homework-roster-search]', 'ming');
        find('[data-homework-roster-filter="pending"]').click();
        const create = find('.homework-hub__create');
        let releaseResponse;
        dom.window.fetch = (href) => new Promise((resolve) => {
            releaseResponse = () => resolve({ ok: true, redirected: false,
                text: async () => render({ view: new URL(href).searchParams.get('view') || 'students' }) });
        });
        const assignmentsReady = waitForHomeworkView(dom, 'assignments');
        find('[data-homework-admin-view-link]:last-child').click();
        assert.equal(find('[data-homework-admin]').getAttribute('aria-busy'), 'true');
        assert.equal(find('[data-homework-admin]').dataset.homeworkView, 'students');
        releaseResponse();
        await assignmentsReady;
        assert.equal(find('[data-homework-admin]').dataset.homeworkView, 'assignments');
        assert.equal(find('.homework-hub__create'), create);
        const studentsReady = waitForHomeworkView(dom, 'students');
        find('[data-homework-admin-view-link]').click();
        assert.equal(find('[data-homework-roster-search]'), null);
        assert.equal(find('[data-homework-admin]').getAttribute('aria-busy'), 'true');
        releaseResponse();
        await studentsReady;
        assert.equal(find('[data-homework-roster-search]').value, 'ming');
        assert.equal(find('[data-homework-roster-filter="pending"]').getAttribute('aria-pressed'), 'true');
        assert.equal(find('[data-homework-visible-count]').textContent, '1 位学员');
    });

    it('gives learners separate pending/completed views, search, and continuing/reviewing actions', (t) => {
        const { find, input } = harness(t, { canManageHomework: false, tdocs: [pendingDoc], completedTdocs: [completedDoc] });
        assert.equal(find('[data-homework-admin]'), null);
        assert.equal(find('.homework-hub__create'), null);
        assert.equal(find('[data-homework-student-panel="completed"]').hidden, true);
        assert.match(find('.homework-hub__continue').textContent, /继续练习/);
        input('[data-homework-student-search]', '变量');
        assert.equal(find('[data-homework-student-filter-empty]').hidden, false);
        find('[data-homework-student-view="completed"]').click();
        assert.equal(find('[data-homework-student-panel="pending"]').hidden, true);
        assert.equal(find('[data-homework-student-panel="completed"]').hidden, false);
        assert.equal(find('[data-homework-student-filter-empty]').hidden, true);
        assert.match(find('[data-homework-student-panel="completed"] .homework-hub__continue').textContent, /回顾练习/);
        input('[data-homework-student-search]', 'none');
        find('[data-homework-student-clear]').click();
        assert.equal(find('[data-homework-student-search]').value, '');
        assert.equal(find('[data-homework-student-filter-empty]').hidden, true);
    });

    it('distinguishes unstarted tasks and keeps a zero-question progress safe', (t) => {
        const { find } = harness(t, { canManageHomework: false, tdocs: [{ ...pendingDoc, homeworkProgress: { acceptedProblems: 0, totalProblems: 0, percent: 0, started: false } }] });
        assert.match(find('.homework-hub__continue').textContent, /开始练习/);
        assert.equal(find('[role="progressbar"]').getAttribute('aria-valuenow'), '0');
        assert.doesNotMatch(find('.homework-hub').textContent, /NaN|Infinity/);
    });

    it('does not claim all assignments are completed when only the current paginated page is empty', (t) => {
        const { find } = harness(t, { canManageHomework: false, tpcount: 3, tdocs: [], completedTdocs: [completedDoc] });
        assert.match(find('.homework-list-note').textContent, /本页作业/);
        assert.match(find('[data-homework-student-panel="pending"]').textContent, /这一页的作业都完成了/);
        assert.ok(find('.pager'));
    });

    it('escapes names and titles rather than inserting teacher-entered HTML', (t) => {
        const { find } = harness(t, { canManageHomework: false, tdocs: [{ ...pendingDoc, title: '<img src=x onerror=alert(1)>' }] });
        assert.equal(find('.homework-hub__title').textContent, '<img src=x onerror=alert(1)>');
        assert.equal(find('.homework-hub__title img'), null);
    });

    it('compiles responsive styles and preserves hidden semantics and reduced motion', () => {
        const css = stylus(fs.readFileSync(path.join(root, 'packages/ui-default/pages/homework_main.page.styl'), 'utf8')).render();
        assert.match(css, /\[hidden\][^{]*\{\s*display: none !important/);
        assert.match(css, /max-width: 640px/);
        assert.match(css, /prefers-reduced-motion: reduce/);
        assert.match(css, /grid-template-columns: 42px minmax\(120px, 1fr\)/);
    });
});
