const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const esbuild = require('esbuild');
const stylus = require('stylus');
const { chromium, webkit } = require('playwright');

const repo = path.resolve(__dirname, '..');
const components = path.join(repo, 'packages/ui-default/components');
const js = esbuild.buildSync({ stdin: { resolveDir: components, contents:
    "export { installLesson } from './lesson/controller'; export { installVoiceCall } from './voice_call/ui';" },
    bundle: true, write: false, format: 'iife', globalName: 'Classroom' }).outputFiles[0].text;
const css = ['lesson.page.styl', 'voice_call.page.styl'].map(name => {
    const filename = path.join(components, name);
    return stylus.render(fs.readFileSync(filename, 'utf8'), { filename });
}).join('\n');

const engines = process.env.LESSON_MAC_BROWSERS === '1' ? ['chromium', 'webkit'] : ['chromium'];
const browsers = new Map();
before(async () => {
    const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find(file => file && fs.existsSync(file));
    assert(executablePath, 'Install Chromium to run the classroom permission browser checks');
    browsers.set('chromium', await chromium.launch({ executablePath, headless: true,
        args: ['--autoplay-policy=no-user-gesture-required'] }));
    if (engines.includes('webkit')) browsers.set('webkit', await webkit.launch({ headless: true }));
});
after(async () => { await Promise.all([...browsers.values()].map(browser => browser.close())); });

function installDeviceBoundary(initial) {
    const devices = navigator.mediaDevices;
    const status = {}; const pending = {}; const tracks = [];
    window.mediaRequests = [];
    window.tracks = tracks;
    const getStatus = name => {
        if (!status[name]) Object.assign(status[name] = new EventTarget(), { state: initial[name] || 'prompt' });
        return status[name];
    };
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: {
        query: ({ name }) => Promise.resolve(getStatus(name)),
    } });
    Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true });
    function grant(name, surface = 'monitor') {
        const permission = getStatus(name); permission.state = 'granted'; permission.dispatchEvent(new Event('change'));
        let stream;
        if (name === 'microphone') {
            const ctx = new AudioContext();
            const oscillator = ctx.createOscillator(); const output = ctx.createMediaStreamDestination();
            oscillator.connect(output); oscillator.start(); stream = output.stream;
        } else {
            const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
            const ctx = canvas.getContext('2d'); ctx.fillStyle = '#315f82'; ctx.fillRect(0, 0, 640, 360);
            stream = canvas.captureStream(8);
            if (name === 'screen') {
                const track = stream.getVideoTracks()[0]; const settings = track.getSettings.bind(track);
                Object.defineProperty(track, 'getSettings', { value: () => ({ ...settings(), displaySurface: surface }) });
            }
        }
        tracks.push({ name, stream }); return stream;
    }
    let lastClick = '';
    document.addEventListener('click', event => { if (event.isTrusted) lastClick = event.target.closest?.('button')?.textContent || ''; }, true);
    function request(name, constraints) {
        mediaRequests.push({ name, constraints, lastClick, userActivated: navigator.userActivation?.isActive });
        if (name !== 'screen' && initial[name] === 'granted') return Promise.resolve(grant(name));
        return new Promise((resolve, reject) => { (pending[name] ||= []).push({ resolve, reject }); });
    }
    window.settle = (name, choice) => {
        const attempt = pending[name]?.shift(); if (!attempt) throw new Error('No pending ' + name + ' request');
        if (choice === 'cancel' || choice === 'deny') {
            if (choice === 'deny') { const permission = getStatus(name); permission.state = 'denied'; permission.dispatchEvent(new Event('change')); }
            attempt.reject(new DOMException('User declined', 'NotAllowedError'));
        } else attempt.resolve(grant(name, choice === 'window' ? 'window' : 'monitor'));
    };
    Object.defineProperties(devices, {
        getDisplayMedia: { value: constraints => request('screen', constraints) },
        getUserMedia: { value: constraints => request(constraints.audio ? 'microphone' : 'camera', constraints) },
    });
}

async function fixture(t, engine, options = {}) {
    const context = await browsers.get(engine).newContext({ viewport: options.viewport || { width: 1280, height: 800 },
        locale: 'zh-CN', reducedMotion: 'reduce' });
    t.after(() => context.close());
    await context.addInitScript(installDeviceBoundary, options.permissions || {});
    const page = await context.newPage(); const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://classroom.test/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body:
        '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OneByOne · 课堂</title>'
        + '<style>html{font-family:system-ui,sans-serif;background:#f3f6fa;color:#223952}body{margin:0}header{padding:15px 24px;background:#fff;border-bottom:1px solid #dce4ed;font-weight:700}main{max-width:880px;margin:30px auto;padding:20px}button{font:inherit}'
        + css + '</style><body><header>OneByOne　学习平台</header><main class="ui-v2-home"><h1>我的课堂</h1><section class="ui-v2-home__body"></section></main><button data-voice-call-open>语音通话</button></body></html>' }));
    await page.goto('https://classroom.test/d/C0001/');
    await page.addScriptTag({ content: js });
    await page.evaluate(role => {
        window.messages = []; window.joinCount = 0;
        if (role === 'voice') {
            Classroom.installVoiceCall({ enabled: true, uid: 5, canTeach: false, socketUrl: '/voice/conn' }, {
                transportFactory(_config, handlers) {
                    window.voiceHandlers = handlers;
                    return { get ready() { return true; }, send(message) { messages.push(message); return true; },
                        start() { handlers.onConnection(true); handlers.onMessage({ type: 'ready' }); }, dispose() {} };
                },
            });
            return;
        }
        const now = Date.now(); const uid = role === 'teacher' ? 2 : 5;
        const room = { _id: 'lesson-permission-walkthrough', domainId: 'C0001', workspaceId: 'legacy', teacherUid: 2, studentUid: 5,
            teacherName: '唐老师', studentName: '小宇', title: '图形化编程课', startAt: new Date(now - 65000).toISOString(),
            endAt: new Date(now + 3600000).toISOString(), status: 'active', teacherJoined: uid === 5, studentJoined: false };
        function deliver(message) { window.socket.onmessage?.({ data: JSON.stringify(message) }); }
        window.lesson = room;
        window.watchScreen = () => deliver({ type: 'screen-view', lessonId: room._id, uid: room.teacherUid, watching: true });
        window.cleanup = Classroom.installLesson({ enabled: true, uid, canTeach: uid === 2, apiUrl: '/d/C0001/lesson',
            socketUrl: '/d/C0001/lesson/conn' }, {
            fetch: async (_url, options) => {
                if (_url.endsWith('/resume')) return new Response(JSON.stringify({ uid, lesson: null, serverNow: new Date().toISOString() }));
                const operation = options.body && JSON.parse(options.body).operation;
                if (operation === 'join') { joinCount++; room[uid === 2 ? 'teacherJoined' : 'studentJoined'] = true; }
                return new Response(JSON.stringify(operation ? { lesson: room } : { lessons: [room], history: [], students: [], serverNow: new Date().toISOString() }));
            },
            socketFactory() {
                const s = { readyState: 0, bufferedAmount: 0, send(data) {
                    const msg = JSON.parse(data); messages.push(msg);
                    if (msg.type === 'join') queueMicrotask(() => deliver({ type: 'ready', lesson: room, peerOnline: true }));
                }, close() { this.readyState = 3; } };
                window.socket = s;
                setTimeout(() => { s.readyState = 1; s.onopen?.({}); }, 0);
                return s;
            },
        });
    }, options.role || 'student');
    return { page, errors };
}

async function screenshot(page, engine, name) {
    if (process.env.LESSON_PERMISSION_SCREENSHOTS) {
        const folder = process.env.LESSON_PERMISSION_SCREENSHOTS === '1' ? '/tmp' : process.env.LESSON_PERMISSION_SCREENSHOTS;
        await page.screenshot({ path: path.join(folder, `onebyone-permission-${engine}-${name}.png`) });
    }
}
const requested = page => page.evaluate(() => mediaRequests.map(item => item.name));

const screenGuide = page => page.locator('[data-permission-walkthrough="screen"]:visible');
const deviceGuide = (page, name) => page.locator(`[data-lesson-device-permission="${name}"]:visible`);
async function openScreenGuide(page) {
    await page.locator('[data-lesson-reminder-join]').click();
    const guide = screenGuide(page); await guide.waitFor();
    return guide;
}
async function readSteps(container, kind, total) {
    const guide = container.locator(`[data-permission-steps="${kind}"]:visible`);
    await guide.waitFor();
    const steps = guide.locator('[data-permission-step]');
    assert.deepEqual(await steps.evaluateAll(nodes => nodes.map(node => node.dataset.permissionStep)), Array.from({ length: total }, (_, i) => String(i + 1)));
    for (const step of await steps.all()) assert(await step.locator('[data-permission-pointer]').isVisible(), 'each numbered action shows its pointing hand');
    assert.equal(await guide.locator('button, [role=button], input, select, a[href]').count(), 0,
        'sample permission controls are illustrations, not page buttons that could be mistaken for native approval');
    return guide;
}
async function settle(page, kind, value) {
    await page.evaluate(([name, choice]) => window.settle(name, choice), [kind, value]);
}
async function waitForDevice(page, name, count = 1) {
    await page.waitForFunction(({ name, count }) => mediaRequests.filter(request => request.name === name).length === count, { name, count });
}
async function fitsHorizontally(locator) {
    await locator.scrollIntoViewIfNeeded();
    const bounds = await locator.evaluate(node => {
        const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, viewport: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    assert(bounds.left >= -1 && bounds.right <= bounds.viewport + 1 && bounds.overflow <= 1, JSON.stringify(bounds));
}

for (const engine of engines) {
    it(`${engine}: learner sees three real screen-sharing instructions before one native picker, including keyboard confirmation`, async t => {
        const { page, errors } = await fixture(t, engine, { permissions: { microphone: 'granted', camera: 'granted' } });
        const guide = await openScreenGuide(page);
        assert.deepEqual(await requested(page), []);
        await readSteps(guide, 'screen', 3);
        const labels = await guide.locator('[data-permission-steps="screen"] [data-permission-step]').allTextContents();
        assert.match(labels[0], engine === 'chromium' ? /整个屏幕/ : /屏幕/);
        assert.match(labels[1], /屏幕|预览/); assert.match(labels[2], /分享|共享/);
        assert.equal(await guide.locator('[data-permission-preview]:visible').count(), 0, 'previously granted devices need no tutorial');
        await screenshot(page, engine, 'screen');
        await page.evaluate(() => document.querySelector('[data-lesson-reminder-join]')?.click());
        assert.equal(await screenGuide(page).count(), 1);
        assert.deepEqual(await requested(page), []);
        const proceed = guide.locator('[data-permission-continue]');
        await proceed.focus(); await page.keyboard.press('Enter');
        await waitForDevice(page, 'screen');
        const first = await page.evaluate(() => mediaRequests[0]);
        assert.match(first.lastClick, /选|共享|分享/);
        assert.notEqual(first.userActivated, false, 'the native picker uses the real confirmation gesture');
        assert.equal(first.constraints.audio, false); assert.equal(first.constraints.video.displaySurface, 'monitor');
        assert.deepEqual(await requested(page), ['screen'], 'the screen chooser does not compete with camera or microphone prompts');
        const companion = page.locator('[data-permission-waiting=screen]');
        await readSteps(companion, 'screen', 3);
        assert.equal(await companion.count(), 1);
        await screenshot(page, engine, 'screen-while-choosing');
        await settle(page, 'screen', 'allow');
        await waitForDevice(page, 'camera'); await waitForDevice(page, 'microphone');
        assert.equal(await companion.count(), 0);
        assert.equal(await page.evaluate(() => joinCount), 1);
        assert.equal(await screenGuide(page).count(), 0);
        assert.deepEqual(errors, []);
    });

    it(`${engine}: skipping the three-step guide joins without capture; a later screen denial can be retried`, async t => {
        const { page, errors } = await fixture(t, engine, { viewport: { width: 360, height: 680 },
            permissions: { microphone: 'granted', camera: 'granted' } });
        const guide = await openScreenGuide(page); await readSteps(guide, 'screen', 3);
        await fitsHorizontally(guide);
        await fitsHorizontally(guide.locator('[data-permission-skip]'));
        await screenshot(page, engine, 'screen-narrow');
        const skip = guide.locator('[data-permission-skip]');
        await skip.focus(); await page.keyboard.press('Space');
        await waitForDevice(page, 'camera');
        assert.equal((await requested(page)).includes('screen'), false);
        assert.equal(await page.evaluate(() => joinCount), 1);
        await page.waitForFunction(() => window.socket?.readyState === 1);
        await page.evaluate(() => watchScreen());
        const share = page.locator('[data-lesson-screen-share]');
        await share.click(); await screenGuide(page).waitFor();
        assert.equal((await requested(page)).includes('screen'), false);
        await screenGuide(page).locator('[data-permission-continue]').click();
        await waitForDevice(page, 'screen'); await settle(page, 'screen', 'cancel');
        await page.locator('[data-permission-waiting=screen]').waitFor({ state: 'detached' });
        await share.click(); await screenGuide(page).waitFor();
        assert.equal((await requested(page)).filter(name => name === 'screen').length, 1);
        await screenGuide(page).locator('[data-permission-continue]').click();
        await waitForDevice(page, 'screen', 2); await settle(page, 'screen', 'allow');
        await page.locator('[data-lesson-screen-stop]').waitFor();
        assert.equal(await page.evaluate(() => joinCount), 1);
        assert.deepEqual(errors, []);
    });

    for (const [device, other] of [['microphone', 'camera'], ['camera', 'microphone']]) {
        it(`${engine}: the ${device} guide points to its permission choices and clears after grant`, async t => {
            const { page, errors } = await fixture(t, engine, { permissions: { [other]: 'granted' },
                viewport: device === 'camera' ? { width: 390, height: 749 } : { width: 1280, height: 800 } });
            const screen = await openScreenGuide(page);
            await screen.locator('[data-permission-preview] summary').click();
            await readSteps(screen, device, 2);
            assert.equal(await screen.locator(`[data-permission-steps="${other}"]:visible`).count(), 0);
            assert.deepEqual(await requested(page), []);
            await screen.locator('[data-permission-skip]').click();
            await waitForDevice(page, device);
            const guide = deviceGuide(page, device);
            await readSteps(guide, device, 2);
            assert.equal(await guide.getAttribute('data-state'), 'pending');
            await fitsHorizontally(guide);
            assert.match(await guide.innerText(), device === 'camera' ? /摄像头/ : /麦克风/);
            assert.match(await guide.innerText(), /允许/);
            assert.equal(await deviceGuide(page, other).count(), 0);
            await screenshot(page, engine, device);
            assert.equal((await requested(page)).filter(k => k === device).length, 1);
            await settle(page, device, 'allow');
            await guide.waitFor({ state: 'hidden' });
            assert.equal(await page.evaluate(name => tracks.filter(row => row.name === name).length, device), 1);
            assert.deepEqual(errors, []);
        });
    }

    it(`${engine}: teacher may open one device after its instructions and skip the other`, async t => {
        const { page, errors } = await fixture(t, engine, { role: 'teacher' });
        await page.locator('[data-lesson-home] [data-lesson-join]').click();
        const microphone = deviceGuide(page, 'microphone'); const camera = deviceGuide(page, 'camera');
        await readSteps(microphone, 'microphone', 2); await readSteps(camera, 'camera', 2);
        assert.equal(await microphone.getAttribute('data-state'), 'preview'); assert.equal(await camera.getAttribute('data-state'), 'preview');
        assert.deepEqual(await requested(page), []);
        await camera.locator('[data-voice-permission-cancel]').click(); await camera.waitFor({ state: 'hidden' });
        await microphone.getByRole('button', { name: '打开麦克风授权' }).click();
        await waitForDevice(page, 'microphone'); assert.deepEqual(await requested(page), ['microphone']);
        await settle(page, 'microphone', 'allow'); await microphone.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => joinCount), 1);
        assert.deepEqual(errors, []);
    });

    it(`${engine}: a voice call explains microphone access before acceptance and shows retry only after denial`, async t => {
        const { page, errors } = await fixture(t, engine, { role: 'voice' });
        await page.evaluate(() => voiceHandlers.onMessage({ type: 'snapshot', callId: 'voice-permission-walkthrough',
            status: 'ringing', teacherUid: 2, studentUid: 5, teacherName: '唐老师', studentName: '小宇',
            createdAt: Date.now(), ringExpiresAt: Date.now() + 60000, isOwner: false }));
        const preview = page.locator('[data-voice-permission-preview]:visible');
        await readSteps(preview, 'microphone', 2); assert.deepEqual(await requested(page), []);
        await page.getByRole('button', { name: '接听', exact: true }).click();
        await waitForDevice(page, 'microphone');
        const callGuide = page.locator('[data-voice-permission-guide]:visible');
        await readSteps(callGuide, 'microphone', 2);
        await settle(page, 'microphone', 'deny');
        await page.locator('[data-voice-permission-guide][data-state=blocked]').waitFor();
        assert.equal(await page.evaluate(() => messages.some(msg => msg.type === 'accept')), false);
        await callGuide.locator('[data-voice-permission-retry]').click();
        await waitForDevice(page, 'microphone', 2); await settle(page, 'microphone', 'allow');
        await page.waitForFunction(() => messages.some(msg => msg.type === 'accept'));
        assert.equal(await callGuide.count(), 0);
        assert.deepEqual(errors, []);
    });
}
