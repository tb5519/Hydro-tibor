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

// Chromium supplies a pressure-sensitive pen. In WebKit use the real touch input
// path of passive capacitive pens (which iPadOS reports as a finger).
async function withPenTaps(ipad, engine, run) {
    const cdp = engine === 'chromium' ? await ipad.context().newCDPSession(ipad) : null;
    const tap = async (x, y) => {
        if (!cdp) return ipad.touchscreen.tap(x, y);
        const tip = { x, y, pointerType: 'pen', button: 'left', clickCount: 1 };
        await cdp.send('Input.dispatchMouseEvent', { ...tip, type: 'mousePressed', buttons: 1, force: 0.65 });
        await cdp.send('Input.dispatchMouseEvent', { ...tip, type: 'mouseReleased', buttons: 0, force: 0 });
    };
    try { await run(tap); } finally { await cdp?.detach(); }
}

async function checkPenAndEraser(ipad, others, engine, board, item, tool) {
    const pages = [ipad, ...others];
    const strokeIds = page => item(page, 'stroke').evaluateAll(rows => rows.map(el => el.dataset.boardItem).sort());
    const original = await strokeIds(ipad);
    await tool(ipad, '画笔').click();
    const surface = ipad.locator(board + ' [data-board-surface]');
    const box = await surface.boundingBox();
    const x = Math.round(box.x + 305), y = Math.round(box.y + 120);
    await withPenTaps(ipad, engine, async tap => {
        if (engine === 'chromium' && !others.length) {
            // A palm can briefly touch the iPad immediately before the first active pen contact.
            // This is still a single pen dot and must not trigger a tool switch.
            await ipad.touchscreen.tap(x, y);
        }
        await tap(x, y);
        await Promise.all(pages.map(p => item(p, 'stroke').nth(original.length).waitFor()));
        const retained = await strokeIds(ipad);
        const dot = retained.find(id => !original.includes(id));
        assert.ok(dot, 'A single tap produces a dot');
        async function doubleTap(expected) {
            await tap(x, y);
            await tap(x, y);
            await ipad.locator(board + ' [data-board-surface][data-tool="' + expected + '"]').waitFor();
            for (const p of pages) assert.deepEqual(await strokeIds(p), retained, 'Tool switches never ink or erase the target dot');
        }
        await doubleTap('eraser');
        await doubleTap('stroke');
        await doubleTap('eraser');
        await tap(x, y);
        await Promise.all(pages.map(p => p.locator(board + ' [data-board-item="' + dot + '"]').waitFor({ state: 'detached' })));
        await tap(x, y);
        await tap(x, y);
        await ipad.locator(board + ' [data-board-surface][data-tool="stroke"]').waitFor();
        for (const p of pages) assert.deepEqual(await strokeIds(p), original, 'Only the intended mark was erased');
    });
}

module.exports = async function ipadBoardTest({ name, browser, domain, join, startAssist, startFromLauncher, waitForPresentedBoard,
    waitForPresentationMessage, item, tool, draw, write, board }) {
    const noop = () => {};
    const sockets = [], received = [], leaked = [];
    const note = '仅本机的备课笔记 ' + name;
    const draft = '切换之前正在输入的备课内容 ' + name;
    function track(socket) {
        const url = new URL(socket.url()); sockets.push(url.pathname);
        socket.on('framesent', frame => {
            if ([note, draft].some(secret => String(frame.payload).includes(secret))) leaked.push(url.pathname);
        });
        if (url.pathname.endsWith('/live-share/board-companion')) socket.on('framereceived', f => {
            try { received.push(JSON.parse(String(f.payload))); } catch { /* Framework heartbeat. */ }
        });
    }
    let ipadSocket;
    const ipad = await join(browser, 'board_teacher', socket => {
        track(socket);
        if (new URL(socket.url()).pathname.endsWith('/live-share/board-companion')) ipadSocket = socket;
    }, device(true));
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
    await checkPenAndEraser(ipad, [], name, board, item, tool);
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
    const presentations = new Set();
    const pupil = await join(browser, 'board_pupil', socket => {
        if (!new URL(socket.url()).pathname.endsWith('/live-share/conn')) return;
        pupilSocket = socket;
        socket.on('framereceived', frame => {
            try {
                const m = JSON.parse(String(frame.payload));
                if (m.type === 'board:presentation' && m.presentationId) presentations.add(m.presentationId);
            } catch { /* Framework heartbeat. */ }
        });
    }, device(true, false));
    const teacher = await join(browser, 'board_teacher', noop, device(false));
    await startAssist(teacher);
    // Starting the room alone does not take the tablet out of its personal board.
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
    // The desktop is the only device to open the class board. Preserve unfinished private text.
    await tool(ipad, '文字').click();
    await ipad.locator(standalone + ' [data-board-surface]').click({ position: { x: 230, y: 180 } });
    const composing = ipad.locator(standalone + ' textarea');
    await composing.fill(draft);
    await composing.dispatchEvent('compositionstart');
    await Promise.all([ipadSocket.waitForEvent('framereceived', {
        predicate: frame => {
            try { const m = JSON.parse(String(frame.payload)); return m.type === 'companion:status' && m.joined; }
            catch { return false; }
        }, timeout: 15000,
    }), startFromLauncher(teacher)]);
    await waitForPresentedBoard(pupil);
    assert.equal(await composing.isVisible(), true, 'The iPad waits for the ongoing private composition to finish');
    await composing.dispatchEvent('compositionend');
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    assert.equal(await otherTablet.locator(board).isVisible(), false, 'A tablet that never opted in stays on the platform');
    await otherTablet.context().close();
    for (const p of [ipad, teacher, pupil]) {
        assert.equal(await item(p, 'text').count(), 0, 'No private notes entered the classroom board');
    }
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
    await checkPenAndEraser(ipad, [teacher, pupil], name, board, item, tool);
    await tool(pupil, '收起演示板').click();
    await teacher.locator(board).waitFor({ state: 'hidden' });
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: draft }));
    assert.equal(await item(ipad, 'stroke').count(), 0, 'The unfinished personal page does not contain classroom ink');
    await startFromLauncher(pupil);
    await waitForPresentedBoard(teacher);
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await wait(item(ipad, 'stroke').first());
    assert.equal(await item(ipad, 'text').filter({ hasText: draft }).count(), 0);
    assert.equal(presentations.size, 2, 'Each desktop open has a single presentation ID across all three participants');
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
        await withPenTaps(ipad, name, async tap => {
            for (let i = 0; i < 4; i++) await tap(Math.round(box.x + 90 + i * 20), Math.round(box.y + 110));
        });
        await tool(ipad, '退出手写板').click();
        await ipad.locator(collaborative).waitFor({ state: 'hidden' });
        await Promise.all([teacher, pupil].map(p => p.locator(board).waitFor({ state: 'hidden' })));
    } finally { boards.findOneAndUpdate = update; }
    await ipad.locator(reopen).click();
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await Promise.all([teacher, pupil, ipad].map(p => wait(item(p, 'stroke').nth(expected - 1))));
    await Promise.all([waitForPresentationMessage(pupilSocket, false), tool(pupil, '收起演示板').click()]);
    await teacher.locator(board).waitFor({ state: 'hidden' });
    await ipad.locator(collaborative).waitFor({ state: 'hidden' });
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await wait(pupil.locator('[data-share-whiteboard-launch]'));
    assert.equal(await pupil.locator(board).isVisible(), false, 'A pupil closure remains closed across reload');
    await ipad.locator(reopen).click();
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await waitForPresentedBoard(pupil);
    await waitForPresentedBoard(teacher);
    await ipad.reload({ waitUntil: 'domcontentloaded' });
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    await wait(item(ipad, 'stroke').nth(expected - 1));
    await teacher.getByRole('button', { name: '结束分享', exact: true }).click();
    assert.equal(await pupil.locator(invite).isVisible(), false);
    // The teacher ends the room while this tablet is still writing. It stays on its own board without a prompt.
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: note }));
    await wait(item(ipad, 'text').filter({ hasText: draft }));
    assert.equal(await item(ipad, 'text').filter({ hasText: '网络恢复后补回' }).count(), 0);
    await assertBoardFillsViewport(ipad.locator(standalone));
    assert.equal(await ipad.locator(invite).isVisible(), false);
    // A new broadcast session opens while the tablet has no network. Recover
    // from the still-active desktop presentation without a repeated click on either device.
    await pupil.locator('[data-share-whiteboard-launch]').waitFor({ state: 'hidden' });
    await startAssist(teacher);
    await teacher.getByRole('button', { name: '分享我的画面', exact: true }).click();
    await teacher.locator('[data-teacher-share-controls][data-mode="broadcast"]').waitFor();
    await wait(ipad.locator(reopen));
    assert.equal(await ipad.locator(standalone).isVisible(), true);
    await ipad.context().setOffline(true);
    await startFromLauncher(teacher);
    await waitForPresentedBoard(pupil);
    await ipad.context().setOffline(false);
    await wait(ipad.locator(collaborative + '[data-readonly="false"]'));
    assert.equal(await item(ipad, 'stroke').count(), 0, 'New rooms have independent boards');
    await write(ipad, '同一块演示板 · iPad 手写联动', 125, 85);
    await Promise.all([teacher, pupil].map(p => wait(item(p, 'text').filter({ hasText: 'iPad 手写联动' }))));
    await draw(ipad, '画笔', 135, 150);
    await Promise.all([teacher, pupil].map(p => wait(item(p, 'stroke'))));
    if (process.env.BOARD_TEST_SCREENSHOTS) {
        fs.mkdirSync(process.env.BOARD_TEST_SCREENSHOTS, { recursive: true });
        await ipad.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-ipad-following.png') });
        await pupil.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-student-following.png') });
    }
    await teacher.getByRole('button', { name: '结束分享', exact: true }).click();
    await wait(ipad.locator(standalone));
    await wait(item(ipad, 'text').filter({ hasText: draft }));
    assert.deepEqual(leaked, [], 'No private note was sent over any tablet transport');
    if (process.env.BOARD_TEST_SCREENSHOTS) {
        await ipad.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-ipad-after-class.png') });
    }
    await tool(ipad, '退出手写板').click();
    await wait(ipad.locator(reopen));
    await ipad.reload({ waitUntil: 'domcontentloaded' });
    await wait(ipad.locator(reopen));
    assert.equal(await ipad.locator(board).isVisible(), false, 'An explicit Exit returns to the platform across reload');
    assert.equal(await ipad.locator(invite).isVisible(), false);
    console.log('PASS ' + name + ' iPad follows desktop or learner visibility in both modes and restores private drafts; pen-tip double taps, synchronized eraser; '
        + 'opted-out iPad stays outside, offline-open recovery, uncommitted private notes; '
        + 'personal and classroom board mode across reload, manual exit persisted, three-device pen previews and commits, private note isolation, '
        + 'reconnect, share switch, return to personal board after class, and desktop AV ownership');
};
