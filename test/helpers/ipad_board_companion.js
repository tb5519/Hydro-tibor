const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const invite = '[data-board-companion-invite]';
const accept = '[data-board-companion-join]';
const dismiss = '[data-board-companion-dismiss]';
const reopen = '[data-board-companion-reopen]';
const standalone = '.obo-board--companion[aria-label="个人演示板"]:not([hidden])';
const collaborative = '.obo-board--companion[aria-label="协作演示板"]:not([hidden])';
const mobileUA = 'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const desktopUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';

function device(tablet, desktopSite = true) {
    return { context: { userAgent: desktopSite ? desktopUA : mobileUA, hasTouch: tablet, isMobile: tablet,
        viewport: tablet ? { width: 1024, height: 768 } : { width: 1400, height: 850 } }, device: { tablet, desktopSite },
    init: ({ tablet, desktopSite }) => {
        // Playwright enables a single emulated touch point; iPadOS reports multitouch even with desktop UA.
        Object.defineProperty(navigator, 'platform', { configurable: true, get: () => desktopSite ? 'MacIntel' : 'iPad' });
        Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, get: () => tablet ? 5 : 0 });
        window.boardTestMediaRequests = [];
        for (const key of ['getUserMedia', 'getDisplayMedia']) {
            if (!navigator.mediaDevices?.[key]) continue;
            const original = navigator.mediaDevices[key].bind(navigator.mediaDevices);
            navigator.mediaDevices[key] = (...args) => { window.boardTestMediaRequests.push(key); return original(...args); };
        }
    } };
}

async function assertBoardFillsViewport(locator) {
    const bounds = await locator.evaluate(el => {
        const box = el.getBoundingClientRect();
        const overlay = document.createElement('div');
        Object.assign(overlay.style, { position: 'fixed', inset: '0', zIndex: '2147483647' });
        document.body.append(overlay);
        try {
            const target = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
            return { x: box.left, y: box.top, width: box.width, height: box.height, viewportWidth: innerWidth, viewportHeight: innerHeight,
                canWrite: el.querySelector('[data-board-surface]').contains(target) };
        } finally { overlay.remove(); }
    });
    assert.ok(Math.abs(bounds.x) < 2 && Math.abs(bounds.y) < 2
        && Math.abs(bounds.width - bounds.viewportWidth) < 2 && Math.abs(bounds.height - bounds.viewportHeight) < 2,
        'The tablet board should occupy the whole viewport: ' + JSON.stringify(bounds));
    assert.ok(bounds.canWrite, 'Platform overlays must not intercept the writing surface');
}

async function beforePenUp(page, engine) {
    const bounds = await page.locator(collaborative + ' [data-board-surface]').boundingBox();
    const x = Math.round(bounds.x + 110), y = Math.round(bounds.y + 90);
    if (engine === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        const pen = (type, xOffset, yOffset, up = false) => cdp.send('Input.dispatchMouseEvent', { type, x: x + xOffset,
            y: y + yOffset, pointerType: 'pen', button: type === 'mouseMoved' ? 'none' : 'left',
            buttons: up ? 0 : 1, force: up ? 0 : 0.65, clickCount: type === 'mouseMoved' ? 0 : 1 });
        await pen('mousePressed', 0, 0);
        await pen('mouseMoved', 28, 18);
        await pen('mouseMoved', 55, 0);
        return async () => { await pen('mouseReleased', 55, 0, true); await cdp.detach(); };
    }
    // WebKit exposes a real touch tap and a sustained mouse gesture through Playwright.
    // Test the continuous stroke separately from the passive capacitive tap checked below.
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + 28, y + 18, { steps: 4 });
    await page.mouse.move(x + 55, y, { steps: 4 });
    return () => page.mouse.up();
}

module.exports = async function ipadBoardTest({ name, browser, domain, join, startAssist, startFromLauncher, waitForPresentedBoard,
    waitForPresentationMessage, item, tool, draw, write, board }) {
    const noop = () => {};
    const sockets = [], received = [];
    function track(socket) {
        const url = new URL(socket.url()); sockets.push(url.pathname);
        if (url.pathname.endsWith('/live-share/board-companion')) socket.on('framereceived', f => {
            try { received.push(JSON.parse(String(f.payload))); } catch { /* Framework heartbeat. */ }
        });
    }
    const ipad = await join(browser, 'board_teacher', track, device(true));
    const wait = locator => locator.waitFor({ state: 'visible' });
    try { await wait(ipad.locator(invite)); } catch (error) {
        console.error('Initial iPad board state', await ipad.evaluate(() => ({
            uid: window.UserContext?._id, permission: !!window.UiContext?.boardCompanionUrl,
            hasSharePermission: !!window.UiContext?.liveShare?.boardCompanionUrl,
            ua: navigator.userAgent, platform: navigator.platform, touch: navigator.maxTouchPoints,
            visible: !document.hidden, hasPrompt: !!document.querySelector('[data-board-companion-invite]'),
        })), { sockets, statuses: received.map(m => m.type) });
        throw error;
    }
    await ipad.locator(accept).click();
    await wait(ipad.locator(standalone));
    await assertBoardFillsViewport(ipad.locator(standalone));
    const note = '仅本机的备课笔记 ' + name;
    await write(ipad, note, 130, 75);
    await ipad.reload({ waitUntil: 'domcontentloaded' });
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: note }));
    assert.equal(await ipad.locator(invite).isVisible(), false, 'Entering the personal board keeps the iPad in board mode after reload');
    await ipad.goto('about:blank');
    await ipad.goBack({ waitUntil: 'commit' });
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: note }));
    const { UserModel } = require('hydrooj');
    const lesson = require('../../packages/hydrooj/src/model/lesson');
    const teacherUid = (await UserModel.getByUname(domain, 'board_teacher'))._id;
    const pupilUid = (await UserModel.getByUname(domain, 'board_pupil'))._id;
    // Install an accepted, connected media seat. Opening a second device must never take this lease.
    const tab = 'desktop-classroom-owner';
    const media = await lesson.create(teacherUid, domain, { studentUid: pupilUid, tabId: tab, durationMinutes: 45 }, noop);
    await lesson.bind(teacherUid, domain, media._id, tab, 'desktop-media-connection', 'local-board-test');
    const otherTablet = await join(browser, 'board_teacher', track, device(true, false));
    await wait(otherTablet.locator(invite));
    await otherTablet.locator(dismiss).click();
    await wait(otherTablet.locator(reopen));
    await otherTablet.reload({ waitUntil: 'domcontentloaded' });
    await wait(otherTablet.locator(reopen));
    assert.equal(await otherTablet.locator(invite).isVisible(), false, 'Dismissing the same personal invite survives refresh');
    assert.deepEqual(await otherTablet.evaluate(() => window.boardTestMediaRequests), []);
    const seat = await lesson.members.findOne({ _id: teacherUid, lessonId: media._id });
    assert.equal(seat?.tabId, tab); assert.equal(seat?.connectionId, 'desktop-media-connection');
    assert.equal(seat?.connected, true);
    await lesson.finish(teacherUid, domain, media._id, 'ended', noop);

    let pupilSocket;
    const pupil = await join(browser, 'board_pupil', socket => {
        if (new URL(socket.url()).pathname.endsWith('/live-share/conn')) pupilSocket = socket;
    }, device(true, false));
    const teacher = await join(browser, 'board_teacher', noop, device(false));
    await startAssist(teacher);
    // Nobody has opened the classroom board. A tablet on the private board can explicitly switch.
    await wait(ipad.locator(reopen));
    await wait(teacher.locator('[data-share-whiteboard-launch]'));
    assert.equal(await teacher.locator(board).count(), 0);
    assert.equal(await ipad.locator(standalone).isVisible(), true);
    assert.equal(await teacher.locator(invite).isVisible(), false);
    assert.equal(await pupil.locator(invite).isVisible(), false);
    assert.equal(await pupil.locator(board).isVisible(), false, 'An open personal iPad board does not present to a student');

    // An earlier personal dismissal applies only to the personal invitation, not a new classroom.
    await wait(otherTablet.locator(invite));
    await otherTablet.locator(dismiss).click();
    await wait(otherTablet.locator(reopen));
    await otherTablet.reload({ waitUntil: 'domcontentloaded' });
    await wait(otherTablet.locator(reopen));
    assert.equal(await otherTablet.locator(invite).isVisible(), false);
    await otherTablet.context().close();
    await ipad.locator(reopen).click();
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await waitForPresentedBoard(pupil);
    await startFromLauncher(teacher);
    assert.equal(await item(teacher, 'text').filter({ hasText: note }).count(), 0);
    assert.equal(await item(pupil, 'text').filter({ hasText: note }).count(), 0);
    assert.equal(await item(ipad, 'text').filter({ hasText: note }).count(), 0);
    await tool(ipad, '画笔').click();
    const penUp = await beforePenUp(ipad, name);
    try {
        await Promise.all([teacher, pupil].map(p => wait(p.locator(board + ' [data-board-preview]').first())));
    } finally { await penUp(); }
    await Promise.all([teacher, pupil, ipad].map(p => wait(item(p, 'stroke'))));
    await Promise.all([teacher, pupil].map(p => p.locator(board + ' [data-board-preview]').waitFor({ state: 'detached' })));
    const strokeIds = await Promise.all([teacher, pupil, ipad].map(p => item(p, 'stroke').getAttribute('data-board-item')));
    assert.equal(new Set(strokeIds).size, 1, 'All three clients finalized a single identical pen stroke');
    if (name === 'webkit') {
        const bounds = await ipad.locator(collaborative + ' [data-board-surface]').boundingBox();
        await ipad.touchscreen.tap(Math.round(bounds.x + 140), Math.round(bounds.y + 140));
        await wait(item(teacher, 'stroke').nth(1));
        await wait(item(pupil, 'stroke').nth(1));
    }
    await draw(pupil, '矩形', 180, 150);
    await wait(item(ipad, 'rect'));
    await ipad.context().setOffline(true);
    await wait(ipad.locator(collaborative + '[data-readonly="true"]'));
    await write(teacher, '网络恢复后补回', 240, 80);
    await ipad.context().setOffline(false);
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await wait(item(ipad, 'text').filter({ hasText: '网络恢复后补回' }));
    await tool(teacher, '收起演示板').click();
    await teacher.getByRole('button', { name: '分享我的画面', exact: true }).click();
    await teacher.locator('[data-teacher-share-controls][data-mode="broadcast"]').waitFor();
    await startFromLauncher(teacher);
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await write(ipad, '切换讲解模式后继续写', 245, 140);
    try { await wait(item(teacher, 'text').filter({ hasText: '切换讲解模式后继续写' })); } catch (error) {
        console.error('iPad transport handover', received.slice(-16).map(({ type, code, joined, room, revision, item }) =>
            ({ type, code, joined, session: room?.sessionId?.slice(0, 5), revision, item: item?.kind })));
        throw error;
    }
    await wait(item(pupil, 'text').filter({ hasText: '切换讲解模式后继续写' }));
    assert.deepEqual(await ipad.evaluate(() => window.boardTestMediaRequests), []);
    assert.ok(received.some(m => m.type === 'companion:status' && m.joined));
    assert.ok(!sockets.some(u => u.endsWith('/lesson/conn')), 'No iPad took an audio/video seat');
    const { boards } = require('../../packages/hydrooj/src/model/live_share');
    const update = boards.findOneAndUpdate;
    const expected = await item(teacher, 'stroke').count() + 4;
    try {
        // Delay an actual commit so the remaining fast taps are still queued when Exit is pressed.
        boards.findOneAndUpdate = async function (...args) {
            await new Promise(resolve => setTimeout(resolve, 300));
            return update.apply(this, args);
        };
        await tool(ipad, '画笔').click();
        const box = await ipad.locator(collaborative + ' [data-board-surface]').boundingBox();
        const pencil = name === 'chromium' ? await ipad.context().newCDPSession(ipad) : null;
        for (let i = 0; i < 4; i++) {
            const x = Math.round(box.x + 90 + i * 15), y = Math.round(box.y + 110);
            if (!pencil) { await ipad.touchscreen.tap(x, y); continue; }
            await pencil.send('Input.dispatchMouseEvent', { type: 'mousePressed', pointerType: 'pen', button: 'left',
                buttons: 1, force: 0.65, clickCount: 1, x, y });
            await pencil.send('Input.dispatchMouseEvent', { type: 'mouseReleased', pointerType: 'pen', button: 'left',
                buttons: 0, force: 0, clickCount: 1, x, y });
        }
        await pencil?.detach();
        await tool(ipad, '退出手写板').click();
        await wait(item(teacher, 'stroke').nth(expected - 1));
        await wait(item(pupil, 'stroke').nth(expected - 1));
        await ipad.locator(collaborative).waitFor({ state: 'hidden' });
    } finally { boards.findOneAndUpdate = update; }
    await ipad.locator(reopen).click();
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await wait(item(ipad, 'stroke').nth(expected - 1));
    await tool(pupil, '收起演示板').click();
    // Exiting the newest presenter (iPad) reveals the older desktop presentation, without reopening the pupil's board.
    await Promise.all([waitForPresentationMessage(pupilSocket), tool(ipad, '退出手写板').click()]);
    assert.equal(await pupil.locator(board).isVisible(), false);
    // Reloading while the desktop still presents must restore the board. After the last presenter leaves it must stay closed.
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await waitForPresentedBoard(pupil);
    await Promise.all([waitForPresentationMessage(pupilSocket, false), tool(teacher, '收起演示板').click()]);
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await wait(pupil.locator('[data-share-whiteboard-launch]'));
    assert.equal(await pupil.locator(board).isVisible(), false);
    await ipad.locator(reopen).click();
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await waitForPresentedBoard(pupil);
    await ipad.reload({ waitUntil: 'domcontentloaded' });
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await wait(item(ipad, 'stroke').nth(expected - 1));
    await teacher.getByRole('button', { name: '结束分享', exact: true }).click();
    assert.equal(await pupil.locator(invite).isVisible(), false);
    // The teacher ends the room while this tablet is still writing. It stays on its own board without a prompt.
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: note }));
    assert.equal(await item(ipad, 'text').filter({ hasText: '网络恢复后补回' }).count(), 0);
    await assertBoardFillsViewport(ipad.locator(standalone));
    assert.equal(await ipad.locator(invite).isVisible(), false);
    if (process.env.BOARD_TEST_SCREENSHOTS) {
        fs.mkdirSync(process.env.BOARD_TEST_SCREENSHOTS, { recursive: true });
        await ipad.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-ipad-after-class.png') });
    }
    await tool(ipad, '退出手写板').click();
    await wait(ipad.locator(reopen));
    await ipad.reload({ waitUntil: 'domcontentloaded' });
    await wait(ipad.locator(reopen));
    assert.equal(await ipad.locator(board).isVisible(), false, 'An explicit Exit returns to the platform across reload');
    assert.equal(await ipad.locator(invite).isVisible(), false);
    console.log('PASS ' + name + ' iPad standalone and optional classroom join, both iPad UA forms, desktop/student exclusions, '
        + 'personal and classroom board mode across reload, manual exit persisted, three-device pen previews and commits, private note isolation, '
        + 'reconnect, share switch, return to personal board after class, and desktop AV ownership');
};
