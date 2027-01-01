const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { buildSync } = require('esbuild');
const stylus = require('stylus');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(),
    path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')] }));

const folder = path.join(__dirname, '../packages/ui-default/components/live_share');
const script = buildSync({ entryPoints: [path.join(folder, 'whiteboard_session.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'BoardSession' }).outputFiles[0].text;
const css = stylus.render(fs.readFileSync(path.join(folder, 'whiteboard.page.styl'), 'utf8'));
const board = '[data-whiteboard]';
const surface = '[data-board-surface]';
const handle = '[data-board-drag]';
const presentation = { type: 'board:presentation', presentationId: 'teacher-open', presentationVersion: 1,
    studentCanEdit: true, permissionVersion: 0, top: 210, viewportVersion: 1 };
const state = { type: 'board:state', revision: 0, items: [] };
const lock = { type: 'board:permissions', permissionVersion: 1, studentCanEdit: false };
const unlock = { ...lock, permissionVersion: 2, studentCanEdit: true };
let browser;
before(async () => {
    const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find((entry) => entry && fs.existsSync(entry));
    browser = await chromium.launch({ executablePath, headless: true });
});
after(async () => browser?.close());

const receive = (page, message) => page.evaluate((packet) => window.board.receive({ sessionId: 'teacher-session', ...packet }), message);
async function fixture(t, teacher = false) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, hasTouch: true });
    t.after(() => page.context().close());
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.setContent('<body style="height:2400px"><button>页面按钮</button></body>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    await page.evaluate((isTeacher) => {
        window.sent = [];
        let sequence = 0;
        window.board = window.BoardSession.createShareWhiteboard((packet) => !!window.sent.push(packet), () => `board-test-${++sequence}`);
        window.board.bind({ sessionId: 'teacher-session' }, true, isTeacher);
    }, teacher);
    await receive(page, presentation);
    await page.locator(board).waitFor();
    await receive(page, state);
    return page;
}

async function drag(page, selector, button = 'left', release = true) {
    const box = await page.locator(selector).boundingBox();
    const x = box.x + 60;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down({ button });
    await page.mouse.move(x + 90, y + 65, { steps: 4 });
    if (release) await page.mouse.up({ button });
}

function readView() {
    const { x, y } = document.querySelector('[data-whiteboard]').getBoundingClientRect();
    const transform = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.obo-board__world')).transform);
    return { x, y, top: Math.round(-transform.m42 / transform.m22), page: window.scrollY, open: window.board.isVisible() };
}

test('a locked learner cannot pan, move, navigate, draw, paste, locate or minimize, but still follows the teacher', async (t) => {
    const pupil = await fixture(t);
    const teacher = await fixture(t, true);
    const toggle = teacher.getByRole('switch');
    await toggle.click();
    const command = await teacher.evaluate(() => window.sent.find((packet) => packet.type === 'board:permissions'));
    assert.equal(command.studentCanEdit, false);
    const change = { ...command, permissionVersion: 1 };
    await Promise.all([receive(teacher, change), receive(pupil, change)]);
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await pupil.locator(board).getAttribute('data-board-locked'), 'true');
    assert.equal(await pupil.locator('[data-whiteboard] :is(button,input):enabled').count(), 0);
    const initial = await pupil.evaluate(readView);
    assert.equal(initial.top, 210);
    await drag(pupil, handle);
    await drag(pupil, surface);
    await drag(pupil, surface, 'right');
    await pupil.mouse.wheel(0, 360);
    await pupil.locator(surface).tap();
    await pupil.locator(handle).press('Shift+ArrowRight');
    await pupil.locator(surface).press('PageDown');
    await pupil.locator(surface).press('ArrowUp');
    await pupil.locator(surface).press('Escape');
    assert(await pupil.locator(board).evaluate(async (node) => {
        for (const button of node.querySelectorAll('button')) button.click();
        const clipboardData = new DataTransfer();
        const blob = await new Promise((resolve) => document.createElement('canvas').toBlob(resolve));
        clipboardData.items.add(new File([blob], 'board.png', { type: 'image/png' }));
        return !node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    }));
    assert.deepEqual(await pupil.evaluate(readView), initial);
    await teacher.locator(surface).press('PageDown');
    await teacher.waitForFunction(() => window.sent.some((packet) => packet.type === 'board:viewport'));
    const viewport = await teacher.evaluate(() => window.sent.find((packet) => packet.type === 'board:viewport'));
    await receive(pupil, { ...viewport, viewportVersion: 2 });
    const moved = await teacher.evaluate(readView);
    assert(moved.top > initial.top);
    assert.equal((await pupil.evaluate(readView)).top, moved.top);
    await drag(teacher, surface, 'right');
    assert(await teacher.evaluate(() => window.sent.some((packet) => packet.type === 'board:edit')));
    await teacher.locator('[aria-label="收起演示板"]').click();
    assert(await teacher.evaluate(() => window.sent.some((packet) => packet.type === 'board:visibility' && !packet.open)));
    const locked = { ...presentation, ...lock, type: 'board:presentation', top: moved.top, viewportVersion: 2 };
    await receive(pupil, { ...locked, presentationId: null, presentationVersion: 2 });
    assert(!await pupil.locator(board).isVisible());
    const launcher = pupil.locator('[data-share-whiteboard-launch]');
    assert(await launcher.isDisabled() && !await launcher.isVisible());
    await launcher.dispatchEvent('click');
    assert(!await pupil.locator(board).isVisible());
    await receive(pupil, { ...locked, presentationId: 'teacher-reopened', presentationVersion: 3 });
    await receive(pupil, state);
    assert(await pupil.locator(board).isVisible());
    assert.equal((await pupil.evaluate(readView)).top, moved.top);
    const localActions = await pupil.evaluate(() => window.sent.filter((packet) => !['board:sync', 'board:presentation-sync'].includes(packet.type)));
    assert.deepEqual(localActions, []);
    await receive(pupil, unlock);
    await pupil.locator(surface).press('PageUp');
    await pupil.waitForFunction(() => window.sent.some((packet) => packet.type === 'board:viewport'));
    await drag(pupil, handle);
    assert.notEqual((await pupil.evaluate(readView)).x, initial.x);
    await drag(pupil, surface, 'right');
    assert(await pupil.evaluate(() => window.sent.some((packet) => packet.type === 'board:edit')));
    await pupil.locator('[aria-label="收起演示板"]').click();
    await launcher.click();
    assert(await pupil.locator(board).isVisible());
});

test('the learner cannot use the last focused control or mouse while the replacement connection awaits permissions', async (t) => {
    const page = await fixture(t);
    const close = page.locator('[aria-label="收起演示板"]');
    await close.focus();
    const { x, y, width, height } = await close.boundingBox();
    await page.evaluate(() => {
        const room = { sessionId: 'teacher-session' };
        window.board.bind(room, false, false);
        window.board.bind(room, true, false);
    });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.mouse.click(x + width / 2, y + height / 2);
    assert(await page.locator(board).isVisible());
    await receive(page, { ...presentation, ...lock, type: 'board:presentation', viewportVersion: 2, top: 860 });
    await receive(page, state);
    assert.equal((await page.evaluate(readView)).top, 860);
    assert.equal(await page.locator(board).getAttribute('data-board-locked'), 'true');
    assert(!await page.evaluate(() => window.sent.some((packet) => packet.type === 'board:visibility')));
});

for (const selector of [surface, handle]) {
    test(`the teacher lock cancels an active drag on ${selector}, including across a quick unlock`, async (t) => {
        const page = await fixture(t);
        await drag(page, selector, 'left', false);
        await receive(page, lock);
        const frozen = await page.evaluate(readView);
        await page.mouse.move(610, 500);
        assert.deepEqual(await page.evaluate(readView), frozen);
        await receive(page, unlock);
        await page.mouse.move(700, 610);
        await page.mouse.up();
        assert.deepEqual(await page.evaluate(readView), frozen);
        await drag(page, selector);
        assert.notDeepEqual(await page.evaluate(readView), frozen);
    });
}
