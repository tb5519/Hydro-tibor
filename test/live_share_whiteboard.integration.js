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
        });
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
        const [originalSocket] = pupilSockets;
        assert.ok(originalSocket, 'Student is connected to the shared class');
        await Promise.all([originalSocket.waitForEvent('close'), pupil.context().setOffline(true)]);
        const replay = pupil.waitForEvent('websocket', socket => new URL(socket.url()).pathname.endsWith('/live-share/conn'))
            .then(async socket => {
                await waitForPresentationMessage(socket);
                return socket;
            });
        const [pupilSocket] = await Promise.all([replay, pupil.context().setOffline(false)]);
        const sample = '像素画练习：找到爱心的对称轴';
        // Neither the replayed open nor the following classroom edit should reopen the same presentation.
        await Promise.all([pupilSocket.waitForEvent('framereceived', {
            predicate: frame => String(frame.payload).includes(sample), timeout: 15000,
        }), write(teacher, sample, 110, 60)]);
        assert.equal(await pupil.locator(board).isVisible(), false);
        await tool(teacher, '收起演示板').click();
        await startFromLauncher(teacher);
        await waitForPresentedBoard(pupil);
        await draw(pupil, '画笔', 50, 175);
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
        await draw(teacher, '矩形', 235, 152);
        await item(pupil, 'rect').waitFor();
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
        }
        await checkPan(teacher, -6000, '演示板上方');
        await checkPan(teacher, 15000, '演示板下方');
        await item(pupil, 'text').filter({ hasText:'演示板下方' }).waitFor({ state:'attached' });
        assert.equal(await item(pupil, 'text').count(), 3);
        const readIds = page => page.locator(board + ' [data-board-item]').evaluateAll(nodes => nodes.map(n => n.dataset.boardItem).sort());
        const ids = await readIds(pupil);
        assert.equal(ids.length, 6);
        await tool(pupil, '收起演示板').click();
        await tool(teacher, '收起演示板').click();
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
        assert.deepEqual(await readIds(pupil), ids);
        const penToggle = teacher.getByRole('button', { name:'允许学员批注' });
        await penToggle.click();
        await draw(pupil, '椭圆', 120, 170);
        await startFromLauncher(teacher);
        await item(teacher, 'ellipse').waitFor();
        assert.equal(await item(teacher, 'text').filter({ hasText: secondPrivateNote }).count(), 0);
        const snapshot = await readIds(teacher);
        await Promise.all([tool(teacher, '收起演示板').click(), tool(pupil, '收起演示板').click()]);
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
        await pupil.context().setOffline(false);
        await waitForPresentedBoard(pupil);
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
        await write(teacher, '新的演示板', 90, 65);
        await item(pupil, 'text').filter({hasText:'新的演示板'}).waitFor();
        assert.equal((await readIds(pupil)).length, 1);
        assert.equal((await readIds(teacher)).length, 1);
        await tool(teacher, '收起演示板').click();
        await teacher.getByRole('button', { name: '断开共享', exact: true }).click();
        await pupil.locator(launch).waitFor({state:'hidden'});
        assert.deepEqual([...exposed], [], 'Private notes stayed off the live transport');
        console.log('PASS '+ name + ' authenticated personal assistant entry, private account draft across reload, no class created, clean collaborative session, independent floating controls, concurrent text and drawing, '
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
