// Exercise the actual rendered dashboards at desktop and phone widths.
const assert = require('node:assert/strict');
const path = require('node:path');

const range = /17:30\s*[-–—至]\s*18:30/;

function samePosition(actual, expected, keys, location) {
    for (const key of keys) {
        assert(Math.abs(actual[key] - expected[key]) <= 1,
            location + ' ' + key + ': expected ' + expected[key] + ', got ' + actual[key]);
    }
}

async function checkStudentStrip(frame) {
    const contest = frame.locator('.ui-pinned-contest');
    const card = frame.locator('[data-course-open]');
    const lowerMain = frame.locator('.ui-v2-home__col--main .section:visible').first();
    const lowerSide = frame.locator('.ui-v2-home__col--side .section:visible').first();
    const [left, right, main, side] = await Promise.all([contest, card, lowerMain, lowerSide].map((el) => el.boundingBox()));
    assert(right.x >= left.x + left.width && Math.abs(left.y - right.y) <= 1, 'two cards in one row');
    samePosition(left, main, ['x', 'width'], 'contest over main column');
    samePosition(right, side, ['x', 'width'], 'lesson over side column');
    assert.match(await card.locator('[data-course-time]').innerText(), range);
    assert.match(await card.getAttribute('aria-label'), range);
}

function monthAfter(date, delta) {
    const month = new Date(date.slice(0, 7) + '-01T12:00:00Z');
    month.setUTCMonth(month.getUTCMonth() + delta);
    return month.toISOString().slice(0, 7);
}

async function checkMonthChange(frame, dialog, lessonDate) {
    // Withhold one real request, so we can measure positions during loading too.
    const page = frame.page();
    const previous = monthAfter(lessonDate, -1);
    const filter = '**/classflow/my-schedule?month=' + previous;
    let resume;
    const stalled = new Promise((resolve) => { resume = resolve; });
    const handler = async (route) => {
        await stalled;
        await route.continue();
    };
    const next = dialog.locator('[data-month-next]');
    const before = await dialog.boundingBox();
    const nextBefore = await next.boundingBox();
    await page.route(filter, handler);
    try {
        await Promise.all([
            page.waitForRequest(filter),
            dialog.locator('[data-month-prev]').click(),
        ]);
        samePosition(await dialog.boundingBox(), before, ['x', 'y', 'width', 'height'], 'calendar while loading');
        samePosition(await next.boundingBox(), nextBefore, ['x', 'y'], 'month switch while loading');
    } finally {
        resume();
        await page.unroute(filter, handler);
    }
    await dialog.locator('[data-course-body][aria-busy=false]').waitFor();
    const past = dialog.locator('[data-date="' + previous + '-02"]');
    await past.waitFor({ state: 'visible' });
    samePosition(await dialog.boundingBox(), before, ['x', 'y', 'width', 'height'], 'calendar with different month length');
    samePosition(await next.boundingBox(), nextBefore, ['x', 'y'], 'month switch in previous month');
    assert.equal(await past.evaluate((btn) => btn.classList.contains('is-past') && !btn.disabled), true);
    const pastColor = await past.evaluate((btn) => {
        const style = getComputedStyle(btn);
        return [style.color, style.backgroundColor];
    });
    await next.click();
    const day = dialog.locator('[data-date="' + lessonDate + '"]');
    await day.waitFor({ state: 'visible' });
    await dialog.locator('[data-course-body][aria-busy=false]').waitFor();
    const dayColor = await day.evaluate((btn) => {
        const style = getComputedStyle(btn);
        return [style.color, style.backgroundColor];
    });
    assert.notDeepEqual(pastColor, dayColor, 'historical and upcoming dates have different rendered colors');
    await day.click();
    assert(!await day.evaluate((btn) => btn.classList.contains('is-past')));
    samePosition(await dialog.boundingBox(), before, ['x', 'y', 'width', 'height'], 'calendar after returning to lesson');
    assert.match(await day.innerText(), range, 'date cell shows the whole lesson time');
}

async function checkStudentPhone(frame, date, screenshotDir) {
    const page = frame.page();
    const size = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
        const card = frame.locator('[data-course-open]');
        const [left, right] = await Promise.all([frame.locator('.ui-pinned-contest').boundingBox(), card.boundingBox()]);
        assert(right.y >= left.y + left.height - 1, 'phone stacks the next class below the contest');
        samePosition(right, left, ['x', 'width'], 'phone card edges');
        const launchers = [];
        for (const view of page.frames()) {
            const launcher = view.locator('.class-chat__launcher').first();
            if (await launcher.isVisible()) launchers.push(launcher);
        }
        assert(launchers.length > 0, 'the usual messaging shortcut is available');
        await card.click();
        await Promise.all(launchers.map((launcher) => launcher.waitFor({ state: 'hidden' })));
        const dialog = frame.locator('[data-course-dialog]');
        await dialog.waitFor({ state: 'visible' });
        const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
        if (date.slice(0, 7) !== today) await dialog.locator('[data-month-next]').click();
        const day = dialog.locator('[data-date="' + date + '"]');
        await day.click();
        assert.match(await day.innerText(), range);
        const sunday = await dialog.locator('[data-date]').evaluateAll((cells) => cells.map((cell) => cell.dataset.date)
            .filter((key) => new Date(key + 'T12:00:00Z').getUTCDay() === 0).pop());
        const rightColumn = dialog.locator('[data-date="' + sunday + '"]');
        await rightColumn.click();
        assert.equal(await rightColumn.getAttribute('aria-pressed'), 'true', 'phone calendar right column is reachable');
        await day.click();
        await checkMonthChange(frame, dialog, date);
        const spills = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        assert(!spills, 'calendar content fits phone width');
        if (screenshotDir) {
            await page.mouse.move(0, 0);
            await dialog.screenshot({ path: path.join(screenshotDir, '学员月历-手机.png') });
        }
        await dialog.locator('[data-course-close]').click();
        await Promise.all(launchers.map((launcher) => launcher.waitFor({ state: 'visible' })));
    } finally {
        await page.setViewportSize(size);
    }
}

async function checkTeacherNavigation(frame, nav) {
    const top = await frame.evaluate(() => window.scrollY);
    try {
        await frame.locator('.obo-stats summary').click();
        await frame.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const position = await nav.evaluate((el) => ({
            top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom,
            height: innerHeight, scrolled: scrollY,
        }));
        assert(position.scrolled > 10 && position.top >= -1 && position.bottom <= position.height + 1,
            'teacher can use navigation after scrolling down');
    } finally {
        await frame.locator('.obo-stats summary').click();
        await frame.evaluate((y) => window.scrollTo(0, y), top);
    }
}

async function checkTeacherTimeColors(frame, date, screenshotDir) {
    const page = frame.page();
    const lesson = frame.locator('#dayTimelineBlocks button', { hasText: '条件判断讲解' });
    const selected = frame.locator('#calGrid [aria-pressed=true]');
    const track = frame.locator('#dayTimelineTrack');
    const colors = (element) => element.evaluate((el) => {
        const style = getComputedStyle(el);
        return [style.color, style.backgroundColor, style.backgroundImage];
    });
    const elapsed = () => track.evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue('--obo-elapsed')));
    // Start just before the real fixture lesson. Only the browser clock changes.
    await page.clock.install({ time: new Date(date + 'T17:29:30+08:00') });
    try {
        await frame.goto(frame.url(), { waitUntil: 'domcontentloaded' });
        await lesson.waitFor();
        assert.equal(await selected.getAttribute('data-date'), date);
        assert.equal(await lesson.getAttribute('data-phase'), 'upcoming');
        const upcoming = await colors(lesson);
        const upcomingRange = await colors(selected.locator('.obo-date-range').first());
        assert(await elapsed() > 0 && await elapsed() < 100, 'today is partially shaded');
        await page.clock.fastForward(65000);
        assert.equal(await lesson.getAttribute('data-phase'), 'current', 'course starts while calendar stays open');
        const current = await colors(lesson);
        if (screenshotDir) {
            for (let view = frame; view; view = view.parentFrame()) {
                await view.evaluate(() => window.scrollTo(0, 0));
            }
            await page.mouse.move(0, 0);
            await page.screenshot({ path: path.join(screenshotDir, '老师课表-今天的时间线.png') });
        }
        await page.clock.fastForward(3600000);
        assert.equal(await lesson.getAttribute('data-phase'), 'past', 'course ends while calendar stays open');
        const past = await colors(lesson);
        assert.notDeepEqual(past, upcoming, 'past and upcoming lessons have visibly different styles');
        assert.notDeepEqual(past, current, 'past and ongoing lessons have visibly different styles');
        assert.notDeepEqual(await colors(selected.locator('.obo-date-range').first()), upcomingRange,
            'the monthly course also changes colors when the lesson ends');
        await lesson.click();
        await frame.locator('#lessonActionModal').waitFor({ state: 'visible' });
        await frame.locator('#closeLessonAction').click();
        await selected.press('ArrowLeft');
        await frame.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector('#dayTimelineTrack'))
            .getPropertyValue('--obo-elapsed')) === 100);
        await frame.locator('#calToday').click();
        await selected.press('ArrowRight');
        await frame.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector('#dayTimelineTrack'))
            .getPropertyValue('--obo-elapsed')) === 0);
        await selected.press('ArrowRight');
        const manualDay = await selected.getAttribute('data-date');
        // A manually chosen date stays selected across midnight.
        await page.clock.fastForward(25 * 3600000);
        assert.equal(await selected.getAttribute('data-date'), manualDay);
        // Following today should advance to tomorrow without a refresh.
        await frame.locator('#calToday').click();
        const previousToday = await selected.getAttribute('data-date');
        assert.notEqual(previousToday, manualDay);
        await page.clock.fastForward(24 * 3600000);
        const todayButton = frame.locator('#calGrid [aria-current=date]');
        assert.notEqual(await todayButton.getAttribute('data-date'), previousToday);
        assert.equal(await selected.getAttribute('data-date'), await todayButton.getAttribute('data-date'));
    } finally {
        await page.clock.setSystemTime(new Date());
    }
}

async function checkTeacherPlanner(frame, studentId, date, screenshotDir) {
    await frame.page().setViewportSize({ width: 1440, height: 960 });
    const planner = frame.locator('[data-onebyone-planner]');
    const grid = planner.locator('#calGrid');
    const timeline = planner.locator('.obo-timeline');
    const track = timeline.locator('#dayTimelineTrack');
    const lesson = track.locator('button', { hasText: '条件判断讲解' });
    const nav = frame.locator('.obo-teacher-nav');
    await planner.waitFor({ state: 'visible' });
    await nav.waitFor({ state: 'visible' });
    assert(await nav.getByRole('link').count() >= 4);
    await track.waitFor({ state: 'visible' });
    const [board, month, rail] = await Promise.all([timeline, grid, nav].map((el) => el.boundingBox()));
    assert(board.y + board.height <= month.y + 1, 'timeline opens above the calendar');
    assert(rail.x + rail.width <= board.x + 1, 'navigation sits left of the calendar');
    await timeline.locator('summary').click();
    await track.waitFor({ state: 'hidden' });
    await timeline.locator('summary').click();
    await track.waitFor({ state: 'visible' });
    await checkTeacherNavigation(frame, nav);
    await grid.locator('[data-date]').first().waitFor();
    const title = planner.locator('#calTitle');
    const initial = await title.innerText();
    await planner.locator('#calNext').click();
    await frame.waitForFunction((previous) => document.querySelector('#calTitle').textContent.trim() !== previous, initial);
    await planner.locator('#calToday').click();
    await planner.locator('#onebyoneAddLesson').click();
    await frame.locator('#scheduleModal').waitFor({ state: 'visible' });
    const form = frame.locator('#calendarScheduleForm');
    await form.locator('[name=student_ids][value="' + studentId + '"]').check();
    await form.locator('#schLessonDate').fill(date);
    await form.locator('#schStartTime').fill('17:30');
    await form.locator('#schEndTime').fill('18:30');
    await form.locator('[name=notes]').fill('条件判断讲解');
    await Promise.all([
        frame.waitForNavigation(),
        form.locator('[type=submit]').click(),
    ]);
    // Reopen the calendar just as a teacher would after scheduling. This also verifies persistence.
    await frame.goto(frame.url(), { waitUntil: 'domcontentloaded' });
    await grid.locator('[data-date]').first().waitFor();
    const lessonDate = grid.locator('[data-date="' + date + '"]');
    if ((await title.innerText()).trim() !== initial) await planner.locator('#calToday').click();
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
    if (date.slice(0, 7) !== today) await planner.locator('#calNext').click();
    await lessonDate.click();
    await lesson.waitFor({ state: 'visible' });
    assert.match(await lesson.getAttribute('aria-label'), range);
    const compactTime = lessonDate.locator('.obo-date-range');
    await compactTime.waitFor({ state: 'visible' });
    assert.match(await compactTime.innerText(), range);
    if (screenshotDir) {
        for (let view = frame; view; view = view.parentFrame()) {
            await view.evaluate(() => window.scrollTo(0, 0));
        }
        await frame.parentFrame().locator('.classflow-schedule__header').scrollIntoViewIfNeeded();
        await frame.page().mouse.move(0, 0);
        await frame.page().screenshot({ path: path.join(screenshotDir, '老师课表管理-桌面.png') });
    }
    const size = frame.page().viewportSize();
    await frame.page().setViewportSize({ width: 390, height: 844 });
    try {
        const [phoneNav, phoneTime, phoneGrid] = await Promise.all([nav, timeline, grid].map((el) => el.boundingBox()));
        assert(phoneTime.y + phoneTime.height <= phoneGrid.y + 1, 'timeline remains above the month on phones');
        assert(phoneNav.y + phoneNav.height <= phoneTime.y + 1, 'phone navigation sits above the opened timeline');
        assert(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'teacher calendar fits phone width');
        assert.match(await lesson.getAttribute('aria-label'), range, 'phone timeline retains complete lesson times');
        await checkTeacherNavigation(frame, nav);
        if (screenshotDir) await frame.page().screenshot({ path: path.join(screenshotDir, '老师课表管理-手机.png') });
    } finally {
        await frame.page().setViewportSize(size);
    }
    await checkTeacherTimeColors(frame, date, screenshotDir);
}

module.exports = { range, checkStudentStrip, checkMonthChange, checkStudentPhone, checkTeacherPlanner };
