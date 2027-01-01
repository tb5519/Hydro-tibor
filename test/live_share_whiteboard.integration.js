/* Run locally against prepared UI assets: node -r @hydrooj/register test/live_share_whiteboard.integration.js */
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');

const realHome = os.homedir();
const playwright = require(require.resolve('playwright', { paths: [process.cwd(),
    path.join(realHome, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')] }));
const port = Number(process.env.BOARD_TEST_PORT || 19484);
const origin = 'http://127.0.0.1:' + port;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onebyone-board-integration-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(realHome, '.cache/mongodb-binaries');
Object.assign(process.env, { CI: 'true', NODE_APP_INSTANCE: '0' });
process.argv.push('--port', String(port), '--host', '127.0.0.1');
const domain = 'board-class';
const password = randomBytes(24).toString('base64url');
const preparedAssets = process.env.BOARD_TEST_ASSETS;
const launch = '[data-share-whiteboard-launch]';
const board = '[data-whiteboard]:not([hidden])';
const surface = board + ' [data-board-surface]';

async function accounts() {
    const { UserModel, DomainModel } = require('hydrooj');
    const workspace = require('../packages/hydrooj/src/model/workspace').default;
    const settings = require('../packages/hydrooj/src/model/system').default;
    const teacher = await UserModel.create('teacher@board.test', 'board_teacher', password);
    await settings.set('workspace.enabled', true);
    await workspace.create('board-school', '演示板测试工作区', teacher);
    await DomainModel.add(domain, teacher, '演示板课堂', '', 'board-school');
    const pupil = await UserModel.createInDomain(domain, 'pupil@board.test', 'board_pupil', password);
    await workspace.addStudent('board-school', pupil, teacher);
    await DomainModel.setUserRole(domain, pupil, 'default', true);
    const colleague = await UserModel.create('colleague@board.test', 'board_colleague', password);
    await workspace.addMember('board-school', colleague, 'teacher');
    await DomainModel.setUserRole(domain, colleague, 'default', true);
    await Promise.all([teacher, colleague, pupil].map(uid => UserModel.setById(uid, { defaultDomain: domain })));
}

async function browserFor(name) {
    const type = playwright[name];
    const chromium = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = [name === 'chromium' && process.env.HERO_CHROMIUM_PATH, type.executablePath(),
        name === 'chromium' && chromium].find(p => p && fs.existsSync(p));
    assert(executablePath, 'Install the test browser: ' + name);
    return type.launch({ executablePath, headless: true });
}

async function login(context, username) {
    const result = await context.request.post(origin + '/login', { form: { uname: username, password }, maxRedirects: 0 });
    assert.equal(result.status(), 302);
}

async function join(browser, username, onSocket, options = {}) {
    const context = await browser.newContext({ viewport: { width: 1340, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block', ...options.context });
    if (options.init) await context.addInitScript(options.init, options.device);
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && preparedAssets && /^\/[\w.-]+\.(js|css)$/.test(url.pathname)) {
            const asset = path.join(preparedAssets, url.pathname.slice(1));
            if (fs.existsSync(asset)) return route.fulfill({ path: asset });
        }
        return ['data:', 'blob:', 'about:'].includes(url.protocol) || url.origin === origin
            ? route.continue() : route.abort();
    });
    await login(context, username);
    const page = await context.newPage();
    page.on('websocket', onSocket);
    page.setDefaultTimeout(15000);
    await page.goto(origin + '/d/' + domain + '/', { waitUntil: 'domcontentloaded' });
    return page;
}

async function startAssist(teacher) {
    await teacher.locator('[data-assistant-toggle]').click();
    await teacher.locator('[data-live-share-open]').click();
    await teacher.locator('.live-share-student').filter({ hasText: 'board_pupil' }).click();
    await teacher.locator('[data-teacher-share-controls][data-mode="assist"]').waitFor();
}

async function startFromLauncher(page) {
    const dialog = page.getByRole('dialog', { name: '协作演示板' });
    if (!await dialog.isVisible()) await page.locator(launch).click();
    await dialog.waitFor();
    await page.locator(board + '[data-readonly="false"]').waitFor();
}

async function waitForPresentedBoard(page) {
    await page.getByRole('dialog', { name: '协作演示板' }).waitFor();
    await page.locator(board + '[data-readonly="false"]').waitFor();
}

function waitForPresentationMessage(socket, active = true) {
    return socket.waitForEvent('framereceived', {
        predicate: frame => {
            try {
                const event = JSON.parse(String(frame.payload));
                return event.type === 'board:presentation' && !!event.presentationId === active;
            } catch { return false; }
        },
        timeout: 15000,
    });
}

const item = (page, kind) => page.locator(board + ' [data-board-item][data-kind="' + kind + '"]');
const tool = (page, name) => page.locator(board).getByRole('button', { name, exact: true });

async function mouseDrag(page, x, y, dx, dy) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
}

async function dragControl(page, locator, dx, dy) {
    const before = await locator.boundingBox();
    await mouseDrag(page, before.x + before.width / 2, before.y + before.height / 2, dx, dy);
    const after = await locator.boundingBox();
    assert.ok(after && Math.hypot(after.x - before.x, after.y - before.y) > 18, 'Control moved by dragging');
}

async function draw(page, name, x, y) {
    await tool(page, name).click();
    const bounds = await page.locator(surface).boundingBox();
    await mouseDrag(page, bounds.x + x, bounds.y + y, 60, 30);
}

async function write(page, text, x, y) {
    await tool(page, '文字').click();
    await page.locator(surface).click({ position: { x, y } });
    await page.locator(board + ' textarea').fill(text);
    // Clicking another tool commits multiline/IME text without relying on Enter semantics.
    await tool(page, '选择').click();
}

function worldTop(node) {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
    return -matrix.m42 / matrix.m22;
}

async function waitForSameTop(page, follower) {
    const selector = surface + ' .obo-board__world';
    const expected = await page.locator(selector).evaluate(worldTop);
    await follower.waitForFunction(({ selector, expected }) => {
        const world = document.querySelector(selector);
        if (!world) return false;
        const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        return Math.abs(-matrix.m42 / matrix.m22 - expected) < 1;
    }, { selector, expected });
    return expected;
}

async function concurrentViewportTest(teacher, pupil) {
    const pages = [teacher, pupil];
    const selector = surface + ' .obo-board__world';
    await Promise.all(pages.map(async page => {
        const box = await page.locator(surface).boundingBox();
        await page.mouse.move(box.x + 85, box.y + 65);
    }));
    await pupil.evaluate(() => { window.boardTestTransport.viewports.length = 0; });
    await Promise.all([teacher.mouse.wheel(0, -750), pupil.mouse.wheel(0, 1130)]);
    await pupil.waitForFunction(() => new Set(window.boardTestTransport.viewports.map(v => v.viewportId)).size >= 2);
    const top = await pupil.evaluate(() => window.boardTestTransport.viewports
        .reduce((a, b) => a.viewportVersion > b.viewportVersion ? a : b).top);
    for (const page of pages) await page.waitForFunction(({ selector, top }) => {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector(selector)).transform);
        return Math.abs(-matrix.m42 / matrix.m22 - top) < 1;
    }, { selector, top });
}

async function livePreviewTest(teacher, pupil, sample) {
    const textPreview = pupil.locator(board + ' [data-board-preview][data-kind="text"]');
    await tool(teacher, '文字').click();
    await teacher.locator(surface).click({ position: { x: 110, y: 60 } });
    const typing = teacher.locator(board + ' textarea');
    await typing.fill('像素');
    await textPreview.filter({ hasText: '像素' }).waitFor();
    await typing.fill(sample);
    await textPreview.filter({ hasText: sample }).waitFor();
    assert.equal(await item(pupil, 'text').count(), 0, 'A still-focused text draft is visible before persistence');
    await tool(teacher, '选择').click();
    await textPreview.waitFor({ state: 'detached' });
    await item(pupil, 'text').filter({ hasText: sample }).waitFor();

    await tool(pupil, '画笔').click();
    const bounds = await pupil.locator(surface).boundingBox();
    const x = bounds.x + 50, y = bounds.y + 175;
    const preview = teacher.locator(board + ' [data-board-preview][data-kind="stroke"]');
    await pupil.mouse.move(x, y);
    await pupil.mouse.down();
    try {
        await pupil.mouse.move(x + 25, y + 10, { steps: 3 });
        await preview.waitFor();
        const id = await preview.getAttribute('data-board-preview');
        const width = (await preview.boundingBox()).width;
        await pupil.mouse.move(x + 88, y + 30, { steps: 5 });
        await teacher.waitForFunction(({ id, width }) => {
            const stroke = document.querySelector('[data-board-preview="' + id + '"]');
            return stroke && stroke.getBoundingClientRect().width > width + 10;
        }, { id, width });
        assert.equal(await item(teacher, 'stroke').count(), 0, 'A growing stroke is visible while the learner still holds the button');
    } finally { await pupil.mouse.up(); }
    await item(teacher, 'stroke').waitFor();
    await preview.waitFor({ state: 'detached' });

    await tool(pupil, '文字').click();
    await item(pupil, 'text').click();
    const pupilInput = pupil.locator(board + ' textarea');
    await pupilInput.fill('还在输入的修改');
    const teacherPreview = teacher.locator(board + ' [data-board-preview][data-kind="text"]');
    await teacherPreview.filter({ hasText: '还在输入的修改' }).waitFor();
    await pupilInput.press('Escape');
    await teacherPreview.waitFor({ state: 'detached' });
    await item(teacher, 'text').filter({ hasText: sample }).waitFor();
}

async function studentPermissionsTest(teacher, pupil, socket) {
    const toggle = teacher.getByRole('switch', { name: '允许学员编辑' });
    const sessionSwitch = pupil.getByRole('switch', { name: '允许学员编辑' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await sessionSwitch.count(), 0);
    await tool(pupil, '文字').click();
    await pupil.locator(surface).click({ position: { x: 175, y: 120 } });
    await pupil.locator(board + ' textarea').fill('锁定时尚未提交的学员草稿');
    const draft = teacher.locator(board + ' [data-board-preview][data-kind="text"]');
    await draft.filter({ hasText: '锁定时尚未提交的学员草稿' }).waitFor();
    await toggle.click();
    await pupil.locator(board + '[data-readonly="true"]').waitFor();
    await draft.waitFor({ state: 'detached' });
    assert.equal(await pupil.locator(board + ' textarea').isVisible(), false);

    // Old tabs can still send control messages. Neither permission nor board state may change.
    const world = surface + ' .obo-board__world';
    const originalTop = await waitForSameTop(teacher, pupil);
    const denied = [
        ['board:edit', 'BOARD_READ_ONLY'], ['board:visibility', 'BOARD_READ_ONLY'], ['board:permissions', 'FORBIDDEN'],
    ].map(([operation, code]) => socket.waitForEvent('framereceived', {
        predicate: frame => {
            try {
                const m = JSON.parse(String(frame.payload));
                return m.type === 'board:error' && m.operation === operation && m.code === code;
            } catch { return false; }
        }, timeout: 10000,
    }));
    await pupil.evaluate(() => {
        const { socket, sessionId } = window.boardTestTransport;
        const id = 'readonly-regression';
        const textItem = { kind: 'text', x: 10, y: 20, width: 70, height: 36, text: '锁定后的文字', color: '#245edb' };
        for (const payload of [
            { type: 'board:edit', requestId: 'readonly-request', base: 0, item: { ...textItem, id } },
            { type: 'board:preview', previewId: id, item: textItem },
            { type: 'board:viewport', top: 5290 },
            { type: 'board:visibility', presentationId: 'student-close-locked', open: false },
            { type: 'board:permissions', permissionId: 'student-attempt', studentCanEdit: true },
        ]) socket.send(JSON.stringify({ ...payload, sessionId }));
    });
    await Promise.all(denied);
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await item(teacher, 'text').filter({ hasText: '锁定后的文字' }).count(), 0);
    assert.equal(await draft.count(), 0);

    await tool(teacher, '文字').click();
    await teacher.locator(surface).click({ position: { x: 215, y: 120 } });
    await teacher.locator(board + ' textarea').fill('老师仍在演示');
    await pupil.locator(board + ' [data-board-preview]').filter({ hasText: '老师仍在演示' }).waitFor();
    await teacher.locator(board + ' textarea').press('Escape');

    const bounds = await pupil.locator(surface).boundingBox();
    const originalBox = await pupil.locator(board).boundingBox();
    const handle = await pupil.locator(board + ' [data-board-drag]').boundingBox();
    assert.ok(await pupil.locator(board + ' [aria-label="收起演示板"]').isDisabled());
    await pupil.mouse.move(bounds.x + 70, bounds.y + 45);
    await pupil.mouse.wheel(0, 340);
    await mouseDrag(pupil, bounds.x + 70, bounds.y + 100, 12, 55);
    await mouseDrag(pupil, handle.x + 22, handle.y + 10, 88, 37);
    await pupil.keyboard.press('Escape');
    await pupil.waitForTimeout(150);
    assert.deepEqual(await pupil.locator(board).boundingBox(), originalBox);
    assert.equal(await pupil.locator(world).evaluate(worldTop), originalTop);
    assert.equal(await teacher.locator(world).evaluate(worldTop), originalTop);

    const teacherBounds = await teacher.locator(surface).boundingBox();
    await teacher.mouse.move(teacherBounds.x + 50, teacherBounds.y + 80);
    await teacher.mouse.wheel(0, 340);
    await teacher.waitForFunction(({ world, originalTop }) => {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector(world)).transform);
        return Math.abs(-matrix.m42 / matrix.m22 - originalTop) > 200;
    }, { world, originalTop });
    await waitForSameTop(teacher, pupil);
    await tool(teacher, '收起演示板').click();
    await pupil.locator(board).waitFor({ state: 'hidden' });
    assert.equal(await pupil.locator(launch).isVisible(), false);
    await startFromLauncher(teacher);
    await pupil.locator(board + '[data-board-locked="true"]').waitFor();
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await pupil.locator(board + '[data-board-locked="true"]').waitFor();
    await waitForSameTop(teacher, pupil);
    assert.ok(await pupil.locator(board + ' [aria-label="收起演示板"]').isDisabled());
    await toggle.click();
    await pupil.locator(board + '[data-readonly="false"]').waitFor();
}

async function pasteImage(page) {
    const png = new PNG({ width: 120, height: 68 });
    const heart = ['011000110', '111101111', '111111111', '011111110', '001111100', '000111000', '000010000'];
    for (let y = 0; y < png.height; y++) {
        for (let x = 0; x < png.width; x++) {
            const row = Math.floor((y - 6) / 8), col = Math.floor((x - 24) / 8);
            const rgb = heart[row]?.[col] === '1' ? [215, 83, 105] : [228, 244, 238];
            png.data.set([...rgb, 255], 4 * (y * png.width + x));
        }
    }
    const base64 = PNG.sync.write(png).toString('base64');
    await page.locator(surface).focus();
    await page.locator(surface).evaluate((node, data) => {
        // Feed a real PNG file to the browser paste event, keeping the host user's clipboard intact.
        const transfer = new DataTransfer();
        const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'board.png', { type: 'image/png' });
        transfer.items.add(file);
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: transfer });
        node.dispatchEvent(event);
    }, base64);
}

async function waitImage(page) {
    await page.waitForFunction(selector => {
        const img = document.querySelector(selector + ' [data-kind="image"] img');
        return img?.complete && img.naturalWidth === 120 && img.naturalHeight === 68;
    }, board);
    const pixel = await item(page, 'image').locator('img').evaluate(img => {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    });
    assert.deepEqual(pixel, [228, 244, 238, 255]);
}

async function checkPan(page, amount, label) {
    const bounds = await page.locator(surface).boundingBox();
    await page.mouse.move(bounds.x + 45, bounds.y + 40);
    await page.mouse.wheel(0, amount);
    const initialDocumentTop = await page.evaluate(() => scrollY);
    await write(page, label, 135, 110);
    const result = item(page, 'text').filter({ hasText: label });
    const offset = await result.evaluate(node => Number.parseFloat(node.style.top));
    assert.ok(amount < 0 ? offset < -1000 : offset > 1000, 'The board extends vertically in the scroll direction: ' + offset);
    assert.equal(await page.evaluate(() => scrollY), initialDocumentTop);
}

const soloEntry = '[data-assistant-personal-board]';
const privateNote = '本机备课草稿';
const secondPrivateNote = '仅老师可见的新备注';

async function openPersonal(page) {
    await page.locator('[data-assistant-toggle]').click();
    const entry = page.getByRole('dialog', { name: '老师助手' }).getByRole('button', { name: '演示板', exact: true });
    await entry.click();
    try {
        await page.getByRole('dialog', { name: '个人演示板' }).waitFor();
    } catch (error) {
        console.error('Personal board entry:', await page.locator(soloEntry).evaluate(node => ({
            text: node.innerText, panelOpen: !node.closest('[data-assistant-panel]').hidden,
            boardLabels: Array.from(document.querySelectorAll('[data-whiteboard]'), b => [b.getAttribute('aria-label'), b.hidden]),
        })));
        throw error;
    }
    assert.equal(await page.locator('[data-assistant-panel]').isVisible(), false);
}

async function personalBoardTest(teacher, pupil) {
    const db = require('../packages/hydrooj/src/service/db').default;
    const counts = () => Promise.all(['lesson.room', 'live.share.session', 'live.broadcast.room', 'live.share.board']
        .map(name => db.collection(name).countDocuments()));
    const before = await counts();
    assert.equal(await pupil.locator(soloEntry).count(), 0);
    await openPersonal(teacher);
    await dragControl(teacher, teacher.locator('[data-board-drag]'), 40, 40);
    await write(teacher, privateNote, 110, 68);
    await draw(teacher, '画笔', 130, 155);
    await pasteImage(teacher);
    await waitImage(teacher);
    await tool(teacher, '收起演示板').click();
    await teacher.reload({ waitUntil: 'domcontentloaded' });
    await openPersonal(teacher);
    await item(teacher, 'text').filter({ hasText: privateNote }).waitFor();
    await item(teacher, 'stroke').waitFor();
    await waitImage(teacher);
    await tool(teacher, '收起演示板').click();
    assert.equal(await pupil.locator(board).count(), 0);
    assert.deepEqual(await counts(), before, 'Personal editing creates no classes, live shares, broadcasts or collaborative boards');

    // Change identities in this same tab, preserving browser storage across both logins.
    const context = teacher.context();
    await context.clearCookies();
    await login(context, 'board_colleague');
    await teacher.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await teacher.locator('[data-live-share-open]').count(), 0, 'Personal use grants no teaching control of this domain');
    await openPersonal(teacher);
    assert.equal(await teacher.locator(board + ' [data-board-item]').count(), 0);
    await tool(teacher, '收起演示板').click();
    await context.clearCookies();
    await login(context, 'board_teacher');
    const desktop = teacher.viewportSize();
    await teacher.setViewportSize({ width: 390, height: 844 });
    await teacher.reload({ waitUntil: 'domcontentloaded' });
    await openPersonal(teacher);
    await item(teacher, 'text').filter({ hasText: privateNote }).waitFor();
    const bounds = await teacher.locator(board).boundingBox();
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 391 && bounds.y + bounds.height <= 845);
    await tool(teacher, '收起演示板').click();
    await teacher.setViewportSize(desktop);
}

async function exercise(name) {
    const browser = await browserFor(name);
    try {
        const exposed = new Set();
        const checkPrivate = (side, event) => socket => socket.on(event, frame => {
            const text = String(frame.payload);
            if (text.includes(privateNote) || text.includes(secondPrivateNote)) exposed.add(side);
        });
        const pupilSockets = new Set();
        const checkPupil = checkPrivate('student received private text', 'framereceived');
        const pupil = await join(browser, 'board_pupil', socket => {
            checkPupil(socket);
            if (new URL(socket.url()).pathname.endsWith('/live-share/conn')) {
                pupilSockets.add(socket);
                socket.on('close', () => pupilSockets.delete(socket));
            }
        }, { init: () => {
            const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function (data) {
                if (typeof data === 'string' && new URL(this.url).pathname.endsWith('/live-share/conn')) {
                    try {
                        const message = JSON.parse(data);
                        if (message.type === 'board:sync' && window.boardTestTransport?.socket !== this) {
                            window.boardTestTransport = { socket: this, sessionId: message.sessionId, viewports: [] };
                            this.addEventListener('message', event => {
                                if (!String(event.data).includes('board:viewport')) return;
                                const view = JSON.parse(event.data);
                                if (view.type === 'board:viewport') window.boardTestTransport.viewports.push(view);
                            });
                        }
                    } catch { /* Heartbeats use plain text. */ }
                }
                return send.call(this, data);
            };
        } });
        const teacher = await join(browser, 'board_teacher', checkPrivate('teacher sent private text', 'framesent'));
        await personalBoardTest(teacher, pupil);
        assert.equal(await teacher.locator(launch).isVisible(), false);
        assert.equal(await pupil.locator(launch).isVisible(), false);
        await startAssist(teacher);
        await Promise.all([teacher.locator(launch).waitFor(), pupil.locator(launch).waitFor()]);
        await openPersonal(teacher);
        await item(teacher, 'text').filter({ hasText: privateNote }).waitFor();
        assert.equal(await pupil.locator(board).count(), 0);
        await tool(teacher, '收起演示板').click();
        const pupilButton = await pupil.locator(launch).boundingBox();
        await dragControl(teacher, teacher.locator(launch), -52, -46);
        assert.deepEqual(await pupil.locator(launch).boundingBox(), pupilButton);
        assert.equal(await teacher.locator(board).isVisible(), false);
        // Students should see even an empty board before their teacher makes the first mark.
        await startFromLauncher(teacher);
        await waitForPresentedBoard(pupil);
        const pupilDialog = await pupil.locator(board).boundingBox();
        await dragControl(teacher, teacher.locator(board + ' [data-board-drag]'), 48, 36);
        assert.deepEqual(await pupil.locator(board).boundingBox(), pupilDialog);
        await tool(pupil, '收起演示板').click();
        await teacher.locator(board).waitFor({ state: 'hidden' });
        const [originalSocket] = pupilSockets;
        assert.ok(originalSocket, 'Student is connected to the shared class');
        await Promise.all([originalSocket.waitForEvent('close'), pupil.context().setOffline(true)]);
        const replay = pupil.waitForEvent('websocket', socket => new URL(socket.url()).pathname.endsWith('/live-share/conn'))
            .then(socket => waitForPresentationMessage(socket, false));
        await Promise.all([replay, pupil.context().setOffline(false)]);
        assert.equal(await pupil.locator(board).isVisible(), false, 'A closed board stays closed after reconnect');
        await startFromLauncher(pupil);
        await waitForPresentedBoard(teacher);
        const sample = '像素画练习：找到爱心的对称轴';
        const [currentSocket] = pupilSockets;
        await studentPermissionsTest(teacher, pupil, currentSocket);
        await livePreviewTest(teacher, pupil, sample);
        await item(pupil, 'text').filter({ hasText: '像素画练习：找到爱心的对称轴' }).waitFor();
        await item(teacher, 'stroke').waitFor();
        assert.equal(await item(teacher, 'text').filter({ hasText: privateNote }).count(), 0);
        assert.equal(await item(pupil, 'text').filter({ hasText: privateNote }).count(), 0);
        await tool(pupil, '文字').click();
        await item(pupil, 'text').click();
        await pupil.locator(board + ' textarea').fill('像素画练习：寻找对称轴');
        await tool(pupil, '选择').click();
        await item(teacher, 'text').filter({ hasText: '像素画练习：寻找对称轴' }).waitFor();
        assert.equal(await item(teacher, 'text').count(), 1, 'A learner edits the teacher’s original text object');
        await tool(teacher, '矩形').click();
        const rectArea = await teacher.locator(surface).boundingBox();
        await teacher.mouse.move(rectArea.x + 235, rectArea.y + 152);
        await teacher.mouse.down();
        try {
            await teacher.mouse.move(rectArea.x + 295, rectArea.y + 182, { steps: 5 });
            await pupil.locator(board + ' [data-board-preview][data-kind="rect"]').waitFor();
            assert.equal(await item(pupil, 'rect').count(), 0);
        } finally { await teacher.mouse.up(); }
        await item(pupil, 'rect').waitFor();
        await pupil.locator(board + ' [data-board-preview][data-kind="rect"]').waitFor({ state: 'detached' });
        await pasteImage(pupil);
        await Promise.all([waitImage(teacher), waitImage(pupil)]);
        const image = item(teacher, 'image');
        const oldY = await image.evaluate(n => n.style.top);
        await tool(teacher, '选择').click();
        const imgBox = await image.boundingBox();
        await mouseDrag(teacher, imgBox.x + imgBox.width / 2, imgBox.y + imgBox.height / 2, -37, 46);
        await pupil.waitForFunction(v => document.querySelector(v.selector)?.style.top !== v.oldY,
            {selector: board + ' [data-kind="image"]', oldY});
        assert.equal(await item(pupil, 'image').evaluate(n => n.style.top), await image.evaluate(n => n.style.top));
        if (process.env.BOARD_TEST_SCREENSHOTS) {
            fs.mkdirSync(process.env.BOARD_TEST_SCREENSHOTS, { recursive: true });
            await teacher.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-teacher.png') });
            await pupil.screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-following.png') });
            const permission = teacher.getByRole('switch', { name: '允许学员编辑' });
            await permission.click();
            await pupil.locator(board + '[data-readonly="true"]').waitFor();
            await teacher.locator(board).screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-teacher-editing-paused.png') });
            await pupil.locator(board).screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-student-readonly.png') });
            await permission.click();
            await pupil.locator(board + '[data-readonly="false"]').waitFor();
        }
        await checkPan(teacher, -6000, '演示板上方');
        await waitForSameTop(teacher, pupil);
        await checkPan(pupil, 15000, '演示板下方');
        await waitForSameTop(pupil, teacher);
        await concurrentViewportTest(teacher, pupil);
        await item(pupil, 'text').filter({ hasText:'演示板下方' }).waitFor({ state:'attached' });
        assert.equal(await item(pupil, 'text').count(), 3);
        const readIds = page => page.locator(board + ' [data-board-item]').evaluateAll(nodes => nodes.map(n => n.dataset.boardItem).sort());
        const ids = await readIds(pupil);
        assert.equal(ids.length, 6);
        await tool(pupil, '收起演示板').click();
        await teacher.locator(board).waitFor({ state: 'hidden' });
        await teacher.getByRole('button', { name: '分享我的画面', exact: true }).click();
        await teacher.locator('[data-teacher-share-controls][data-mode="broadcast"]').waitFor();
        await startFromLauncher(teacher);
        await waitForPresentedBoard(pupil);
        await Promise.all([waitImage(teacher), waitImage(pupil)]);
        assert.deepEqual(await readIds(teacher), ids);
        assert.deepEqual(await readIds(pupil), ids);
        await tool(teacher, '收起演示板').click();
        // While broadcasting, the assistant still opens the teacher's independent draft.
        await openPersonal(teacher);
        await item(teacher, 'text').filter({ hasText: privateNote }).waitFor();
        await write(teacher, secondPrivateNote, 215, 118);
        await tool(teacher, '收起演示板').click();
        assert.equal(await pupil.locator(board).isVisible(), false, 'The personal board stays private');
        const penToggle = teacher.getByRole('button', { name:'允许学员批注' });
        await penToggle.click();
        await startFromLauncher(pupil);
        await waitForPresentedBoard(teacher);
        assert.deepEqual(await readIds(pupil), ids);
        await draw(pupil, '椭圆', 120, 170);
        await startFromLauncher(teacher);
        await item(teacher, 'ellipse').waitFor();
        assert.equal(await item(teacher, 'text').filter({ hasText: secondPrivateNote }).count(), 0);
        const snapshot = await readIds(teacher);
        await tool(teacher, '收起演示板').click();
        await pupil.locator(board).waitFor({ state: 'hidden' });
        await teacher.getByRole('button', { name: '查看学员画面', exact: true }).click();
        await teacher.locator('[data-teacher-share-controls][data-mode="assist"]').waitFor();
        await startFromLauncher(teacher);
        await waitForPresentedBoard(pupil);
        await Promise.all([waitImage(teacher), waitImage(pupil)]);
        assert.deepEqual(await readIds(pupil), snapshot);
        assert.deepEqual(await readIds(teacher), snapshot);
        // Offline/online drives the product's socket close and reconnect logic without touching the teacher.
        await pupil.context().setOffline(true);
        await pupil.locator(board + '[data-readonly="true"]').waitFor();
        const teacherWorld = teacher.locator(surface + ' .obo-board__world');
        const before = await teacherWorld.evaluate(worldTop);
        const scrollArea = await teacher.locator(surface).boundingBox();
        await teacher.mouse.move(scrollArea.x + 90, scrollArea.y + 90);
        await teacher.mouse.wheel(0, -720);
        await teacher.waitForFunction(oldTop => {
            const matrix = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-whiteboard]:not([hidden]) .obo-board__world')).transform);
            return Math.abs(-matrix.m42 / matrix.m22 - oldTop) > 100;
        }, before);
        await pupil.context().setOffline(false);
        await waitForPresentedBoard(pupil);
        await waitForSameTop(teacher, pupil);
        await waitImage(pupil);
        assert.deepEqual(await readIds(pupil), snapshot);
        // Reloading a learner tab preserves the live connection's board, including independently fetched bitmaps.
        await pupil.reload({ waitUntil: 'domcontentloaded' });
        await waitForPresentedBoard(pupil);
        await waitImage(pupil);
        assert.deepEqual(await readIds(pupil), snapshot);
        if (process.env.BOARD_TEST_SCREENSHOTS) {
            fs.mkdirSync(process.env.BOARD_TEST_SCREENSHOTS, { recursive:true });
            await pupil.screenshot({path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-student.png')});
        }
        await tool(teacher, '收起演示板').click();
        await teacher.getByRole('button', { name: '断开共享', exact: true }).click();
        await Promise.all([teacher.locator(launch).waitFor({state:'hidden'}), pupil.locator(launch).waitFor({state:'hidden'}),
            pupil.locator(board).waitFor({state:'hidden'})]);
        await startAssist(teacher);
        await pupil.locator(launch).waitFor();
        assert.equal(await pupil.locator(board).isVisible(), false, 'A fresh share does not inherit an earlier presentation');
        // The student misses the initial open entirely. A new page in the same tab must recover the live presentation.
        const returnTo = pupil.url();
        await pupil.goto('about:blank');
        await startFromLauncher(teacher);
        await pupil.goto(returnTo, { waitUntil: 'domcontentloaded' });
        await waitForPresentedBoard(pupil);
        assert.equal(await teacher.getByRole('switch', { name: '允许学员编辑' }).getAttribute('aria-checked'), 'true');
        await write(teacher, '新的演示板', 90, 65);
        await item(pupil, 'text').filter({hasText:'新的演示板'}).waitFor();
        assert.equal((await readIds(pupil)).length, 1);
        assert.equal((await readIds(teacher)).length, 1);
        await tool(teacher, '收起演示板').click();
        await teacher.getByRole('button', { name: '断开共享', exact: true }).click();
        await pupil.locator(launch).waitFor({state:'hidden'});
        assert.deepEqual([...exposed], [], 'Private notes stayed off the live transport');
        console.log('PASS '+ name + ' authenticated personal assistant entry, private draft isolation, two-way open/close and viewport, read-only enforcement, in-progress strokes/shapes and text, '
            + 'clipboard image roundtrip and movement, vertical expansion, automatic student opening in both modes, restored presentation on reload and reconnect, student edits while page annotations disabled, and fresh board after restart');
    } finally { await browser.close(); }
}

let started = false;
const timer = setTimeout(() => { console.error('Local whiteboard integration timed out'); process.exit(2); }, 300000);
process.send = message => {
    if (message === 'ready' && !started) {
        started = true;
        (async () => {
            await accounts();
            for (const name of (process.env.BOARD_TEST_BROWSERS || 'chromium,webkit').split(',')) {
                if (!process.env.BOARD_TEST_CASE || process.env.BOARD_TEST_CASE === 'ink') {
                    const browser = await browserFor(name);
                    try {
                        await require('./helpers/whiteboard_ink')({ name, browser, join, startAssist,
                            startFromLauncher, waitForPresentedBoard, board, item, tool, pasteImage, write });
                    } finally { await browser.close(); }
                    if (process.env.BOARD_TEST_CASE === 'ink') continue;
                }
                if (process.env.BOARD_TEST_CASE !== 'ipad') await exercise(name);
                if (process.env.BOARD_TEST_CASE === 'existing') continue;
                const browser = await browserFor(name);
                try {
                    await require('./helpers/ipad_board_companion')({ name, browser, domain, join, startAssist,
                        startFromLauncher, waitForPresentedBoard, waitForPresentationMessage, item, tool, draw, write, board });
                } finally { await browser.close(); }
            }
        })().then(() => { clearTimeout(timer); process.exit(0); }, error => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
