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

function fixture(t, now) {
    const dom = new JSDOM('<div data-course-strip><a href="/contest">进入比赛</a>' + template + '</div>',
        { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://school.test/' });
    t.after(() => dom.window.close());
    const { window } = dom;
    if (now) {
        const BrowserDate = window.Date;
        window.Date = class extends BrowserDate {
            constructor(...args) { super(...(args.length ? args : [now])); }
            static now() { return BrowserDate.parse(now); }
        };
    }
    const doc = window.document;
    const get = (selector) => doc.querySelector(selector);
    const pending = [];
    window.fetch = (url, options) => new Promise((resolve, reject) => {
        assert.equal(options.cache, 'no-store');
        assert.equal(options.credentials, 'same-origin');
        assert.equal(new URL(url).pathname, '/d/class-a/classflow/my-schedule');
        pending.push({ month: new URL(url, window.location.href).searchParams.get('month'), fail: reject,
            denied() { resolve({ ok: false, status: 403 }); },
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
    assert.equal(f.get('[data-course-body]').hidden, false);
    assert.ok(f.get('[data-course-days] button').dataset.date.startsWith(next.month));
    assert.equal(f.get('[data-course-body]').getAttribute('aria-busy'), 'true');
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
    assert.equal(f.get('[data-course-body]').getAttribute('aria-busy'), 'false');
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
        const time = day === '05' ? '23:30–次日 00:30' : '前日 23:30–00:30';
        assert.equal(button.querySelector('small').textContent, time);
        assert.equal(f.get('[data-course-lessons] strong').textContent, time);
        assert.match(f.get('[data-course-lessons]').textContent, /一对一课程已完课/);
    }
    f.window.dispatchEvent(new f.window.Event('pagehide'));
    assert.equal(f.open.hidden, true);
    assert.equal(f.dialog.open, false);
    assert.equal(f.get('[data-course-lessons]').children.length, 0);
    assert.equal(f.get('[data-course-time]').textContent, '');
    const requestCount = f.pending.length;
    f.window.dispatchEvent(new f.window.Event('online'));
    assert.equal(f.pending.length, requestCount);
    const event = new f.window.Event('pageshow');
    Object.defineProperty(event, 'persisted', { value: true });
    f.window.dispatchEvent(event);
    f.pending.at(-1).ok({ available: false });
    await task();
    assert.equal(f.open.hidden, true);
});

test('recovers from the first home request failure without a browser reload', async (t) => {
    const f = fixture(t);
    f.pending[0].fail(new Error('offline'));
    await task();
    assert.equal(f.open.hidden, true);
    // A failed initial request has no visible button yet. Retry once on its
    // own, and retry immediately when browser connectivity returns.
    const until = Date.now() + 2500;
    while (f.pending.length < 2 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(f.pending.length, 2);
    f.pending[1].fail(new Error('still offline'));
    await task();
    f.window.dispatchEvent(new f.window.Event('online'));
    assert.equal(f.pending.length, 3);
    const request = f.pending[2];
    request.ok({ ...schedule(request.month), nextLesson: {
        startAt: request.month + '-05T07:30:00Z', endAt: request.month + '-05T08:00:00Z', title: '一对一课程',
    } });
    await task();
    assert.equal(f.open.hidden, false);
    assert.equal(f.get('[data-course-time]').textContent, '15:30–16:00');
    f.open.click();
    f.pending.at(-1).ok(schedule(request.month));
    await task();
    f.get('[data-month-next]').click();
    const next = f.pending.at(-1);
    next.fail(new Error('offline again'));
    await task();
    f.window.dispatchEvent(new f.window.Event('online'));
    assert.equal(f.pending.at(-1).month, next.month);
    f.pending.at(-1).ok(schedule(next.month));
    await task();
    const chosenDate = next.month + '-10';
    f.get('[data-date="' + chosenDate + '"]').click();
    const count = f.pending.length;
    f.window.dispatchEvent(new f.window.Event('online'));
    assert.equal(f.pending.length, count);
    assert.equal(f.get('[data-date="' + chosenDate + '"]').getAttribute('aria-pressed'), 'true');
});

test('dates use Beijing midnight and multiple lessons keep their full start and end times', async (t) => {
    const f = fixture(t, '2026-11-28T16:30:00Z');
    const lesson = { startAt: '2026-11-29T01:00:00Z', endAt: '2026-11-29T02:00:00Z', title: '小班课程' };
    const later = { ...lesson, startAt: '2026-11-29T03:00:00Z', endAt: '2026-11-29T04:30:00Z' };
    f.pending[0].ok({ ...schedule('2026-11', [later, lesson]), nextLesson: lesson });
    await task();
    f.open.click();
    assert.match(f.open.getAttribute('aria-label'), /09:00–10:00/);
    assert(f.get('[data-date="2026-11-28"]').classList.contains('is-past'));
    const currentDay = f.get('[aria-current="date"]');
    assert.equal(currentDay.dataset.date, '2026-11-29');
    assert.equal(currentDay.classList.contains('is-past'), false);
    assert.equal(f.get('[data-date="2026-11-30"]').classList.contains('is-past'), false);
    assert.equal(currentDay.querySelector('small').textContent, '09:00–10:00');
    assert.equal(currentDay.querySelector('sup').textContent, '+1');
    assert.match(currentDay.getAttribute('aria-label'), /09:00–10:00、11:00–12:30/);
    assert.deepEqual([...f.get('[data-course-lessons]').querySelectorAll('strong')].map(node => node.textContent),
        ['09:00–10:00', '11:00–12:30']);
});

test('permission revoked clears both the homepage and an open calendar', async (t) => {
    const f = fixture(t);
    const month = f.pending[0].month;
    const lesson = { startAt: month + '-10T02:00:00Z', endAt: month + '-10T03:00:00Z', title: '一对一课程' };
    f.pending[0].ok({ ...schedule(month, [lesson]), nextLesson: lesson });
    await task();
    assert.equal(f.open.hidden, false);
    f.open.click();
    assert.equal(f.dialog.open, true);
    f.pending.at(-1).denied();
    await task();
    assert.equal(f.open.hidden, true);
    assert.equal(f.dialog.open, false);
    assert.equal(f.get('[data-course-time]').textContent, '');
    assert.equal(f.get('[data-course-lessons]').children.length, 0);
    assert.equal(f.open.hasAttribute('aria-label'), false);
});
