const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const { JSDOM } = require('jsdom');
const nunjucks = require('nunjucks');

const root = path.resolve(__dirname, '../packages/ui-default');
const template = nunjucks.renderString(fs.readFileSync(path.join(root, 'templates/partials/homepage/student_schedule.html'), 'utf8'), {
    UiContext: { domainId: 'class-a' },
    url(name, { domainId }) {
        assert.equal(name, 'classflow_my_schedule');
        assert.equal(domainId, 'class-a');
        return '/d/' + domainId + '/classflow/my-schedule';
    },
});
const controller = transformSync(fs.readFileSync(path.join(root, 'components/student_schedule.ts'), 'utf8'), {
    loader: 'ts', format: 'iife', globalName: 'ScheduleModule',
}).code;
const task = () => new Promise((resolve) => setImmediate(resolve));
const schedule = (month, lessons = []) => ({ available: true, month, nextLesson: null, lessons });

function fixture(t) {
    const dom = new JSDOM('<div data-course-strip><a href="/contest">进入比赛</a>' + template + '</div>',
        { runScripts: 'outside-only', url: 'https://school.test/' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const doc = window.document;
    const get = (selector) => doc.querySelector(selector);
    const pending = [];
    window.fetch = (url, options) => new Promise((resolve, reject) => {
        assert.equal(options.cache, 'no-store');
        assert.equal(options.credentials, 'same-origin');
        assert.equal(new URL(url).pathname, '/d/class-a/classflow/my-schedule');
        pending.push({ month: new URL(url, window.location.href).searchParams.get('month'), fail: reject,
            ok(data) { resolve({ ok: true, headers: new Map([['Content-Type', 'application/json']]), json: async () => data }); } });
    });
    const dialog = get('dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new window.Event('close')); };
    window.eval(controller + ';ScheduleModule.bindStudentSchedule(document);');
    return { window, get, pending, dialog, open: get('[data-course-open]') };
}

test('ignored or unmapped student does not see a schedule and the contest stays accessible', async (t) => {
    const f = fixture(t);
    assert.equal(f.open.hidden, true);
    f.pending[0].ok({ available: false });
    await task();
    assert.equal(f.open.hidden, true);
    assert.equal(f.get('[data-course-strip]').classList.contains('has-schedule'), false);
    assert.equal(f.get('[href="/contest"]').textContent, '进入比赛');
});

test('mapped empty calendar remains visible and late responses cannot replace the selected month', async (t) => {
    const f = fixture(t);
    const current = f.pending[0].month;
    f.pending[0].ok(schedule(current));
    await task();
    assert.equal(f.open.hidden, false);
    assert.equal(f.get('[data-course-time]').textContent, '暂无待上课程');
    f.open.click();
    const original = f.pending.at(-1);
    f.get('[data-month-next]').click();
    const next = f.pending.at(-1);
    assert.notEqual(next.month, current);
    next.ok(schedule(next.month));
    await task();
    original.ok(schedule(current));
    await task();
    assert.ok(f.get('[data-course-days] button').dataset.date.startsWith(next.month));
    f.get('[data-month-prev]').click();
    f.pending.at(-1).fail(new Error('offline'));
    await task();
    assert.equal(f.get('[data-course-retry]').hidden, false);
    f.get('[data-course-retry]').click();
    f.pending.at(-1).ok(schedule(current));
    await task();
    assert.ok(f.get('[data-course-days] button').dataset.date.startsWith(current));
    assert.equal(f.get('[data-course-retry]').hidden, true);
    f.get('[data-course-close]').click();
    assert.equal(f.window.document.activeElement, f.open);
});

test('groups overnight lessons by Beijing day and drops private results on browser back/forward', async (t) => {
    const f = fixture(t);
    const month = f.pending[0].month;
    const classEntry = { startAt: month + '-05T15:30:00Z', endAt: month + '-05T16:30:00Z', title: '一对一课程', status: 'completed' };
    const data = schedule(month, [classEntry]);
    f.pending[0].ok(data);
    await task();
    f.open.click();
    f.pending.at(-1).ok(data);
    await task();
    for (const day of ['05', '06']) {
        const button = f.get('[data-date="' + month + '-' + day + '"]');
        assert.match(button.getAttribute('aria-label'), /1 节课/);
        button.click();
        assert.match(f.get('[data-course-lessons]').textContent, /一对一课程已完课/);
    }
    f.window.dispatchEvent(new f.window.Event('pagehide'));
    assert.equal(f.open.hidden, true);
    assert.equal(f.dialog.open, false);
    assert.equal(f.get('[data-course-lessons]').children.length, 0);
    const event = new f.window.Event('pageshow');
    Object.defineProperty(event, 'persisted', { value: true });
    f.window.dispatchEvent(event);
    f.pending.at(-1).ok({ available: false });
    await task();
    assert.equal(f.open.hidden, true);
});
