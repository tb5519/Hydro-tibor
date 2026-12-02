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
const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find(file => file && fs.existsSync(file));
before(async () => {
    assert(executablePath, 'Install Chromium to run the classroom permission browser checks');
    browsers.set('chromium', await chromium.launch({ executablePath, headless: true,
        args: ['--autoplay-policy=no-user-gesture-required'] }));
    if (engines.includes('webkit')) browsers.set('webkit', await webkit.launch({ headless: true }));
});
after(async () => { await Promise.all([...browsers.values()].map(browser => browser.close())); });

function installDeviceBoundary(initial) {
    const devices = navigator.mediaDevices;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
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
        getUserMedia: { configurable: true, value: constraints => request(constraints.audio ? 'microphone' : 'camera', constraints) },
    });
}

async function fixture(t, engine, options = {}) {
    const context = await (options.browser || browsers.get(engine)).newContext({ viewport: options.viewport || { width: 1280, height: 800 },
        locale: 'zh-CN', reducedMotion: 'reduce' });
    t.after(() => context.close());
    const page = await context.newPage(); const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://classroom.test/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body:
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OneByOne · 课堂</title>'
        + '<style>html{font-family:system-ui,sans-serif;background:#f3f6fa;color:#223952}body{margin:0}header{padding:15px 24px;background:#fff;border-bottom:1px solid #dce4ed;font-weight:700}main{max-width:880px;margin:30px auto;padding:20px}button{font:inherit}'
        + css + '</style><body><header>OneByOne　学习平台</header><main class="ui-v2-home"><h1>我的课堂</h1><section class="ui-v2-home__body"></section></main><button data-voice-call-open>语音通话</button></body></html>' }));
    await page.goto('https://classroom.test/d/C0001/');
    await page.evaluate(installDeviceBoundary, options.permissions || {});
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
        window.watchScreen = (watching = true) => deliver({ type: 'screen-view', lessonId: room._id, uid: room.teacherUid, watching });
        window.cleanup = Classroom.installLesson({ enabled: true, uid, canTeach: uid === 2, apiUrl: '/d/C0001/lesson',
            socketUrl: '/d/C0001/lesson/conn' }, {
            fetch: async (_url, options) => {
                if (_url.endsWith('/resume')) return new Response(JSON.stringify({ uid, lesson: null, serverNow: new Date().toISOString() }));
                const operation = options.body && JSON.parse(options.body).operation;
                if (operation === 'join') {
                    if (window.audioRoom) await new Promise(resolve => setTimeout(resolve, 120));
                    joinCount++; room[uid === 2 ? 'teacherJoined' : 'studentJoined'] = true;
                }
                return new Response(JSON.stringify(operation ? { lesson: room } : { lessons: [room], history: [], students: [], serverNow: new Date().toISOString() }));
            },
            socketFactory() {
                const s = { readyState: 0, bufferedAmount: 0, send(data) {
                    const msg = JSON.parse(data); messages.push(msg);
                    if (msg.type === 'join') queueMicrotask(() => deliver({ type: 'ready', lesson: room, peerOnline: true, ...window.audioRoom }));
                    if (msg.type === 'av-signal') void window.sendSignal?.(msg);
                }, close() { this.readyState = 3; } };
                window.socket = s;
                setTimeout(() => { s.readyState = 1; s.onopen?.({}); }, 0);
                return s;
            },
        });
    }, options.role || 'student');
    return { page, errors };
}

const requested = page => page.evaluate(() => mediaRequests.map(item => item.name));
const classroomGuides = '[data-permission-walkthrough], [data-permission-waiting], [data-lesson-device-permission], [data-voice-permission-preview]:visible, [data-voice-permission-guide]:visible';
async function join(page, role = 'student') {
    await page.locator(role === 'teacher' ? '[data-lesson-home] [data-lesson-join]' : '[data-lesson-reminder-join]').click();
    await page.waitForFunction(() => messages.some(message => message.type === 'join'));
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
    try {
        await page.waitForFunction(({ name, count }) => mediaRequests.filter(request => request.name === name).length >= count, { name, count });
    } catch (cause) {
        assert.fail(`Expected ${count} ${name} requests, observed ${(await requested(page)).join(', ')}: ${cause.message}`);
    }
}
for (const engine of engines) {
    it(`${engine}: both real classroom join buttons start incoming audio, including when the peer joins later`, async t => {
        // Use the normal autoplay policy, without the permissive flag used by the
        // permission walkthrough tests. No test clicks the audio recovery button.
        const browser = engine === 'webkit' ? browsers.get(engine) : await chromium.launch({
            executablePath,
            args: ['--autoplay-policy=document-user-activation-required'],
        });
        if (engine === 'chromium') t.after(() => browser.close());
        const roles = ['teacher', 'student'];
        const sessions = await Promise.all(roles.map(role => fixture(t, engine, { role, browser })));
        const peers = sessions.map(s => s.page);
        for (const [i, page] of peers.entries()) {
            const remote = peers[1 - i];
            await page.exposeFunction('sendSignal', message => {
                if (!remote.isClosed()) return remote.evaluate(m => socket.onmessage({ data: JSON.stringify(m) }),
                    { ...message, uid: i === 0 ? 2 : 5, streamId: roles[i] });
            });
            await page.evaluate(({ role, uid, peer }) => {
                window.audioRoom = { peerOnline: false, ownStreamId: role, avTransport: 'direct', mediaProvider: 'trtc',
                    trtc: { sdkAppId: 1, userId: String(uid), peerUserId: String(peer), strRoomId: lesson._id, userSig: 'test', privateMapKey: 'test' } };
                Object.defineProperty(HTMLVideoElement.prototype, 'requestPictureInPicture', { configurable: true, value: undefined });
                Object.defineProperty(HTMLVideoElement.prototype, 'webkitSetPresentationMode', { configurable: true, value: undefined });
                const source = new AudioContext();
                const output = source.createMediaStreamDestination();
                const oscillator = source.createOscillator(); oscillator.connect(output); oscillator.start();
                window.inputMeter = source.createAnalyser();
                // Generate microphone samples without requiring physical audio devices.
                let joining = false;
                window.soundPrimedByClick = false;
                document.addEventListener('click', event => {
                    if (!event.isTrusted) return;
                    joining = true; void source.resume();
                    setTimeout(() => { joining = false; }, 0);
                }, { once: true, capture: true });
                const play = HTMLMediaElement.prototype.play;
                HTMLMediaElement.prototype.play = function (...args) {
                    if (this instanceof HTMLAudioElement && joining && !this.muted) window.soundPrimedByClick = true;
                    return play.apply(this, args);
                };
                Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async constraints => {
                    if (constraints.audio) return output.stream.clone();
                    throw new DOMException('Camera unavailable', 'NotFoundError');
                } });
                window.isPlayingPeer = () => {
                    const player = [...document.querySelectorAll('audio')].find(el => el.srcObject?.getAudioTracks()[0] && !el.muted && !el.paused);
                    if (!player || player.currentTime <= 0) return false;
                    if (window.measuredStream !== player.srcObject) {
                        window.measuredStream = player.srcObject;
                        window.remoteSource?.disconnect();
                        window.remoteSource = source.createMediaStreamSource(player.srcObject); remoteSource.connect(inputMeter);
                    }
                    const data = new Float32Array(inputMeter.fftSize); inputMeter.getFloatTimeDomainData(data);
                    return data.some(v => Math.abs(v) > .05);
                };
            }, { role: roles[i], uid: i === 0 ? 2 : 5, peer: i === 0 ? 5 : 2 });
        }
        await join(peers[0], 'teacher');
        assert.equal(await peers[0].locator('[data-lesson-resume-sound]').isVisible(), false, 'a room waiting for its peer is silent');
        await join(peers[1]);
        // Notify the answering peer first, as the signaling service does.
        for (const i of [1, 0]) await peers[i].evaluate(streamId => socket.onmessage({ data: JSON.stringify({ type: 'peer', online: true, streamId }) }), roles[1 - i]);
        await Promise.all(peers.map(page => page.waitForFunction(() => isPlayingPeer(), null, { timeout: 18000 })));
        for (const { page, errors } of sessions) {
            assert.equal(await page.evaluate(() => soundPrimedByClick), true, 'remote player was primed inside the classroom button gesture before the join response');
            assert.equal(await page.locator('[data-lesson-resume-sound]').isVisible(), false);
            assert.deepEqual(errors, []);
        }
    });

    it(`${engine}: entering a lesson does not open a chooser; a teacher request and learner click open it once`, async t => {
        const { page, errors } = await fixture(t, engine, { permissions: { microphone: 'granted', camera: 'granted' } });
        await join(page);
        await waitForDevice(page, 'camera');
        await waitForDevice(page, 'microphone');
        assert.equal(await page.locator(classroomGuides).count(), 0);
        const share = page.locator('[data-lesson-screen-share]');
        assert.equal(await share.isVisible(), false);
        assert.equal((await requested(page)).includes('screen'), false);
        await page.evaluate(() => {
            const overlay = document.createElement('dialog');
            overlay.id = 'test-workspace-dialog'; overlay.textContent = '学员正在查看题目';
            document.body.append(overlay); overlay.showModal();
        });
        await page.evaluate(() => watchScreen());
        await share.waitFor();
        assert.equal((await requested(page)).includes('screen'), false);
        assert(await share.evaluate(el => {
            const bounds = el.getBoundingClientRect();
            return el.closest('dialog').matches(':modal') && document.elementFromPoint(bounds.x + 5, bounds.y + 5) === el;
        }), 'the request appears above the active workspace dialog');
        await share.focus(); await page.keyboard.press('Enter');
        await waitForDevice(page, 'screen');
        const request = await page.evaluate(() => mediaRequests.find(item => item.name === 'screen'));
        assert.match(request.lastClick, /选择整个屏幕/);
        assert.notEqual(request.userActivated, false);
        assert.equal(request.constraints.audio, false); assert.equal(request.constraints.video.displaySurface, 'monitor');
        assert.equal(await page.locator(classroomGuides).count(), 0);
        await settle(page, 'screen', 'allow');
        assert.equal(await page.locator('[data-lesson-screen-consent]:modal').count(), 0);
        await page.evaluate(() => document.getElementById('test-workspace-dialog').close());
        assert.equal(await page.locator('[data-lesson-screen-stop]').count(), 0);
        await page.evaluate(() => {
            const track = tracks.find(item => item.name === 'screen').stream.getVideoTracks()[0];
            track.stop(); track.dispatchEvent(new Event('ended'));
        });
        await page.waitForFunction(() => messages.some(message => message.type === 'screen-state' && message.state === 'stopped'));
        await page.waitForFunction(() => tracks.find(item => item.name === 'screen').stream.getTracks()[0].readyState === 'ended');
        assert.equal(await page.evaluate(() => tracks.filter(item => item.name !== 'screen').every(item => item.stream.getTracks()[0].readyState === 'live')), true);
        assert.equal(await page.evaluate(() => joinCount), 1);
        assert.deepEqual(errors, []);
    });
    it(`${engine}: withdrawing a request while the picker is open releases a late grant; cancel and retry require fresh actions`, async t => {
        const { page, errors } = await fixture(t, engine, { viewport: { width: 390, height: 749 }, permissions: { microphone: 'granted', camera: 'granted' } });
        await join(page);
        await page.evaluate(() => watchScreen());
        const share = page.locator('[data-lesson-screen-share]');
        await share.click(); await waitForDevice(page, 'screen');
        await page.evaluate(() => watchScreen(false));
        await settle(page, 'screen', 'allow');
        await page.waitForFunction(() => tracks.find(item => item.name === 'screen').stream.getTracks()[0].readyState === 'ended');
        assert.equal(await page.evaluate(() => messages.some(message => message.type === 'screen-state' && message.state === 'sharing')), false);
        await page.evaluate(() => watchScreen());
        await share.click(); await waitForDevice(page, 'screen', 2);
        await settle(page, 'screen', 'cancel');
        await page.waitForFunction(() => messages.some(message => message.type === 'screen-state' && message.state === 'declined'));
        await page.evaluate(() => { watchScreen(false); watchScreen(true); });
        await share.waitFor();
        assert.equal((await requested(page)).filter(name => name === 'screen').length, 2);
        await share.click(); await waitForDevice(page, 'screen', 3);
        await settle(page, 'screen', 'allow');
        await page.waitForFunction(() => messages.some(message => message.type === 'screen-state' && message.state === 'sharing'));
        assert.equal(await page.locator(classroomGuides).count(), 0);
        assert.deepEqual(errors, []);
    });
    for (const [device, other, role] of [['microphone', 'camera', 'student'], ['camera', 'microphone', 'teacher']]) {
        it(`${engine}: ${role} can decline and retry the ${device} while the other device stays live without a tutorial`, async t => {
            const { page, errors } = await fixture(t, engine, { role, permissions: { [other]: 'granted' } });
            await join(page, role); await waitForDevice(page, device);
            await waitForDevice(page, other);
            assert.equal(await page.locator(classroomGuides).count(), 0);
            await settle(page, device, 'deny');
            await page.waitForFunction(label => document.querySelector('.lesson-media__status').textContent.includes(label + '权限未开启'), device === 'camera' ? '摄像头' : '麦克风');
            assert.equal(await page.locator(classroomGuides).count(), 0);
            assert.equal(await page.evaluate(name => tracks.find(row => row.name === name)?.stream.getTracks()[0].readyState, other), 'live');
            const button = page.locator(`[data-lesson-${device}]`);
            await button.click(); await waitForDevice(page, device, 2); await settle(page, device, 'allow');
            await page.waitForFunction(name => document.querySelector(`[data-lesson-${name}]`).dataset.state === 'on', device);
            assert.equal((await requested(page)).includes('screen'), false);
            assert.equal((await requested(page)).filter(name => name === other).length, 1);
            assert.equal(await page.locator(classroomGuides).count(), 0);
            assert.deepEqual(errors, []);
        });
    }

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
