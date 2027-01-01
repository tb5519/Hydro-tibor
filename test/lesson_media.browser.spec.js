const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const esbuild = require('esbuild');
const stylus = require('stylus');
const { chromium, webkit } = require('playwright');
const dropInitialIce = require('./helpers/drop_initial_ice');

const root = path.resolve(__dirname, '..');
const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find((item) => item && fs.existsSync(item));
const script = esbuild.buildSync({ entryPoints: [path.join(root, 'packages/ui-default/components/lesson/media.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'LessonMedia' }).outputFiles[0].text;
const clockScript = esbuild.buildSync({ entryPoints: [path.join(root, 'packages/ui-default/components/lesson/countdown.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'LessonClock' }).outputFiles[0].text;
const css = stylus.render(fs.readFileSync(path.join(root, 'packages/ui-default/components/lesson/media.styl'), 'utf8'));
let browser;
before(async () => {
    assert(executablePath, 'Chromium is required for real camera and Picture-in-Picture verification');
    browser = await chromium.launch({ executablePath, headless: true,
        args: ['--use-fake-device-for-media-stream=fps=30', '--use-fake-ui-for-media-stream'] });
});
after(async () => browser?.close());

async function fixture(t, options = {}) {
    // A fixed emulated viewport also overrides the native PiP window's requested size.
    const context = await (options.browser || browser).newContext({ viewport: options.noDocumentPip ? { width: 1280, height: 800 } : null });
    t.after(() => context.close());
    const page = await context.newPage();
    const errors = []; page.on('pageerror', (error) => errors.push(error.message));
    await page.route('https://lesson-camera.test/**', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>OneByOne 上课模式</title><style>
body{background:#f1f5f9;font:16px system-ui;color:#243044;padding:32px}main{background:white;padding:32px;border-radius:24px;height:500px}button{font:inherit;padding:10px 16px} ${css}
</style></head><body><main><h1>编程课堂</h1><p>老师分享页面，师生摄像头可以拖动及桌面悬浮。</p><button id="join">进入课堂</button></main>
<script>${script}</script><script>
${options.noDocumentPip ? "Object.defineProperty(window,'documentPictureInPicture',{value:undefined});" : ''}
window.screenRequests=[];
${options.fakeScreen ? `Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:(constraints)=>{
 screenRequests.push(constraints); const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
 const context=canvas.getContext('2d');context.fillStyle='#c7d2fe';context.fillRect(0,0,1280,720);
 context.fillStyle='#172554';context.font='48px sans-serif';context.fillText('Synthetic learner desktop',80,120);
 const stream=canvas.captureStream(8);window.screenTrack=stream.getVideoTracks()[0];
 ${options.movingScreen ? `let sample=0;const timer=setInterval(()=>{if(screenTrack.readyState!=='live'){clearInterval(timer);return}
 context.fillStyle=sample++%2?'#233d6b':'#407d75';context.fillRect(0,0,140,60);},200);` : ''}
 const settings=screenTrack.getSettings.bind(screenTrack);screenTrack.getSettings=()=>({...settings(),displaySurface:'monitor'});
 return Promise.resolve(stream);
}});` : ''}
${options.clock ? `${clockScript}
window.clockNow=Date.parse('2026-11-15T10:00:00+08:00');
window.clock=LessonClock.mountLessonCountdown(()=>clockNow);
clock.setEnd('2026-11-15T12:00:00+08:00');` : ''}
window.sent=[];window.left=0;window.leaveApproved=true;window.media=LessonMedia.mountLessonMedia({uid:${options.uid || 2}},{countdown:window.clock,send(message){sent.push(message);return true},onLeave(){left++;if(window.leaveApproved)media.stop()}});
window.room={_id:'camera-lesson',teacherUid:2,studentUid:5,teacherName:'唐老师',studentName:'橙子'};
document.querySelector('#join').onclick=()=>{const desktop=media.prepareDesktop();window.joined=(async()=>{await new Promise(resolve=>setTimeout(resolve,100));await media.start(room,desktop);media.setConnected(true);media.receive({type:'peer',online:true})})()};
</script></body></html>` }));
    await page.goto('https://lesson-camera.test/classroom');
    return { context, page, errors };
}

it('only a denied remote audio playback offers the sound button, and one click resumes that track', async t => {
    const { page, context } = await fixture(t);
    await page.evaluate(() => {
        media.dispose();
        const noop = async () => {};
        window.media = LessonMedia.mountLessonMedia({ uid: 5 }, {
            negotiateTransport: true, send: () => true, onLeave() {},
            directFactory(callbacks) {
                window.remote = callbacks.onRemoteTrack;
                return { setCamera: noop, setAudio: noop, setPeer: noop, dispose: noop };
            },
        });
        // Keep native play() for the successful retry. Only inject errors at the
        // browser boundary so the real classroom uses its usual recovery path.
        const nativePlay = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function (...args) {
            const remoteTrack = this.srcObject?.getTracks?.()[0];
            if (remoteTrack && remoteTrack === window.injectedTrack && window.playError) {
                this.autoplay = false; this.pause();
                window.rejections++;
                return Promise.reject(new DOMException('Browser playback result', playError));
            }
            return nativePlay.apply(this, args);
        };
        window.rejections = 0;
        document.querySelector('#join').onclick = () => {
            const desktop = media.prepareDesktop();
            const tone = new AudioContext();
            const oscillator = tone.createOscillator();
            const output = tone.createMediaStreamDestination();
            oscillator.connect(output); oscillator.start(); void tone.resume();
            window.inject = (kind, error) => {
                window.playError = error;
                window.injectedTrack = kind === 'audio' ? output.stream.getAudioTracks()[0].clone()
                    : document.createElement('canvas').captureStream(5).getVideoTracks()[0];
                remote(kind, injectedTrack);
            };
            window.joined = media.start(room, desktop).then(() => {
                media.configureTransport('trtc', { userId: '5', peerUserId: '2' }, { avTransport: 'direct', ownStreamId: 'self', iceServers: [] });
                media.setConnected(true);
                media.receive({ type: 'peer', online: true, streamId: 'teacher' });
            });
        };
    });
    await page.click('#join'); await page.evaluate(() => joined);
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-resume-sound]'));
    const desktop = context.pages().find(other => other !== page);
    const retry = desktop.locator('[data-lesson-resume-sound]');
    const pageRetry = page.locator('[data-lesson-page-resume-sound]');
    for (const [i, [kind, error]] of [['video', 'NotAllowedError'], ['audio', 'AbortError'], ['audio', 'NotAllowedError']].entries()) {
        await page.evaluate(([kind, error]) => inject(kind, error), [kind, error]);
        await page.waitForFunction(count => rejections >= count, i + 1);
        assert.equal(await retry.isVisible(), i === 2, kind + ' / ' + error);
        assert.equal(await pageRetry.isVisible(), i === 2, 'classroom tab agrees with its floating window');
    }
    assert.equal(await retry.innerText(), '点一下，听课堂声音');
    if (process.env.LESSON_AUDIO_SCREENSHOT) await desktop.screenshot({ path: process.env.LESSON_AUDIO_SCREENSHOT });
    await page.evaluate(() => { window.playError = null; });
    await retry.click();
    await page.waitForFunction(() => {
        const player = [...document.querySelectorAll('audio')].find(a => a.srcObject?.getAudioTracks()[0] === injectedTrack);
        return player && !player.paused && !player.muted && player.currentTime > 0;
    });
    assert.equal(await retry.isVisible(), false);
    assert.equal(await pageRetry.isVisible(), false);
    await page.evaluate(() => inject('audio', 'NotAllowedError'));
    await pageRetry.waitFor();
    await page.evaluate(() => { window.playError = null; });
    await pageRetry.click();
    await retry.waitFor({ state: 'hidden' });
    assert.equal(await pageRetry.isVisible(), false);
});

it('a recovered classroom with no prior click reports a native autoplay denial and plays after one click', async t => {
    const restricted = await chromium.launch({ executablePath, args: ['--autoplay-policy=document-user-activation-required'] });
    t.after(() => restricted.close());
    const { page, context } = await fixture(t, { browser: restricted, noDocumentPip: true });
    // Playwright evaluate() grants user activation; install this before the
    // navigation so the test receives the browser's genuine autoplay verdict.
    await context.addInitScript(() => window.addEventListener('load', async () => {
        const nativePlay = HTMLMediaElement.prototype.play;
        HTMLAudioElement.prototype.play = function (...args) {
            return nativePlay.apply(this, args).catch(error => {
                window.playbackDenial = error.name; throw error;
            });
        };
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: () =>
            Promise.reject(new DOMException('No input device', 'NotFoundError')) });
        media.dispose();
        const noop = async () => {};
        window.media = LessonMedia.mountLessonMedia({ uid: 5 }, {
            negotiateTransport: true, send: () => true, onLeave() {},
            directFactory(callbacks) {
                window.deliverTrack = callbacks.onRemoteTrack;
                return { setAudio: noop, setCamera: noop, setPeer: noop, dispose: noop };
            },
        });
        await media.start(room);
        media.configureTransport('trtc', { userId: '5', peerUserId: '2' }, { avTransport: 'direct', ownStreamId: 'self', iceServers: [] });
        media.setConnected(true);
        media.receive({ type: 'peer', online: true, streamId: 'teacher' });
        const source = new AudioContext();
        const output = source.createMediaStreamDestination();
        const tone = source.createOscillator(); tone.connect(output); tone.start();
        document.addEventListener('click', () => { void source.resume(); }, { capture: true, once: true });
        window.hadGesture = navigator.userActivation.hasBeenActive;
        deliverTrack('audio', output.stream.getAudioTracks()[0]);
    }));
    await page.reload();
    const retry = page.getByRole('button', { name: '点一下，听课堂声音', exact: true });
    await retry.waitFor({ timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => [hadGesture, playbackDenial]), [false, 'NotAllowedError']);
    await retry.click();
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].some(a => a.srcObject && !a.paused && !a.muted && a.currentTime > 0));
    assert.equal(await retry.isVisible(), false);
});

it('real Document PiP monitor selection supplies Tencent-compatible teacher and learner tracks', async t => {
    // A synthetic Chromium monitor exercises the real native picker without reading a physical display.
    const captureBrowser = await chromium.launch({ executablePath, headless: true, args: [
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen',
    ] });
    t.after(() => captureBrowser.close());
    for (const uid of [2, 5]) {
        const { page } = await fixture(t, { uid, browser: captureBrowser });
        if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
            t.skip('Document Picture-in-Picture requires a supported Chromium'); return;
        }
        await page.addScriptTag({ path: path.join(root, 'packages/ui-default/components/lesson/vendor/trtc-sdk-v5.21.2.js') });
        await page.evaluate(uid => {
            media.dispose();
            const local = TRTC.create({ enableAutoPlayDialog: false });
            const noop = async () => {};
            window.finishCapture = () => local.destroy();
            window.media = LessonMedia.mountLessonMedia({ uid }, { negotiateTransport: true, onLeave: noop, send: () => true,
                trtcFactory() {
                    return { join: noop, dispose: noop, setCamera: noop, setAudio: noop, setRemoteAudioMuted: noop, setRemoteView: noop,
                        async setScreen(track) {
                            if (!track) return;
                            const copy = track.clone();
                            try {
                                // Tencent validates the track's constructor in the classroom page's JS realm.
                                // Publish locally only; this test never enters or bills a Tencent room.
                                await local.startScreenShare({ streamType: TRTC.TYPE.STREAM_TYPE_SUB, publish: false, option: { videoTrack: copy } });
                                window.captureResult = track.getSettings().displaySurface;
                                await local.stopScreenShare();
                            } catch (error) { window.captureResult = String(error); } finally { copy.stop(); }
                        } };
                } });
            document.querySelector('#join').onclick = () => {
                const desktop = media.prepareDesktop();
                window.joined = (async () => {
                    await media.start(room, desktop);
                    media.configureTransport('trtc', { sdkAppId: 1, userId: String(uid), peerUserId: 'other',
                        strRoomId: 'local', userSig: 'local', privateMapKey: 'local', expiresAt: Date.now() + 60000 });
                    media.setConnected(true);
                    media.receive({ type: 'peer', online: true, streamId: 'peer', teacherScreen: true, screenModes: true });
                    if (uid === room.studentUid) media.receive({ type: 'screen-view', uid: room.teacherUid, lessonId: room._id,
                        streamId: 'peer', watching: true, mode: 'detail' });
                })();
            };
        }, uid);
        await page.locator('#join').click(); await page.evaluate(() => joined);
        const floating = page.context().pages().find(other => other !== page);
        await floating.locator(uid === 2 ? '[data-lesson-teacher-share]' : '[data-lesson-screen-share]').click();
        await page.waitForFunction(() => !!window.captureResult, null, { timeout: 12000 });
        assert.equal(await page.evaluate(() => captureResult), 'monitor');
        await page.evaluate(async () => { media.stop(); await finishCapture(); });
    }
});

if (process.env.LESSON_MAC_BROWSERS === '1') {
    for (const [role, uid] of [['teacher', 2], ['learner', 5]]) {
        it(`Mac WebKit ${role} can read Safari permission help without opening another device prompt`, async t => {
            const engine = await webkit.launch(); t.after(() => engine.close());
            const { page, errors } = await fixture(t, { uid, noDocumentPip: true, browser: engine });
            await page.evaluate(() => {
                window.requests = { microphone: 0, camera: 0, screen: 0 };
                Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'prompt' }) } });
                navigator.mediaDevices.getUserMedia = async constraints => {
                    requests[constraints.audio ? 'microphone' : 'camera']++;
                    throw new DOMException('Not allowed', 'NotAllowedError');
                };
                navigator.mediaDevices.getDisplayMedia = async () => {
                    requests.screen++;
                    if (requests.screen === 1) throw new DOMException('Not allowed', 'NotAllowedError');
                    const canvas = document.createElement('canvas');
                    canvas.getContext('2d').fillRect(0, 0, 80, 40);
                    const stream = canvas.captureStream(4); window.selection = stream.getVideoTracks()[0];
                    Object.defineProperty(selection, 'getSettings', { value: undefined });
                    return stream;
                };
            });
            await page.click('#join');
            await page.evaluate(() => joined);
            assert.equal(await page.locator('[data-lesson-device-permission]').count(), 0);
            assert.match(await page.locator('.lesson-media__status').innerText(), /Safari 设置中的「网站」/);
            assert.deepEqual(await page.evaluate(() => requests), { microphone: 1, camera: 1, screen: 0 });
            if (uid === 5) {
                await page.evaluate(() => media.receive({ type: 'screen-view', lessonId: room._id, uid: room.teacherUid, watching: true }));
                await page.getByRole('button', { name: '选择整个屏幕' }).click();
                await page.getByText('在 Mac 上检查屏幕录制权限').click();
                assert.match(await page.locator('details.lesson-media__screen-consent[open]').innerText(), /Safari 浏览器 → 设置 → 网站 → 屏幕共享/);
                assert.equal(await page.evaluate(() => requests.screen), 1);
                await page.evaluate(() => {
                    for (const watching of [false, true]) media.receive({ type: 'screen-view', lessonId: room._id, uid: room.teacherUid, watching });
                });
                await page.getByRole('button', { name: '选择整个屏幕' }).click();
                await page.getByText(/浏览器没有报告共享类型/).waitFor();
                assert.deepEqual(await page.evaluate(() => [selection.readyState, requests.screen, sent.filter(packet => packet.type === 'screen').length]), ['ended', 2, 0]);
            } else {
                await page.locator('[data-lesson-screen-toggle]').click();
                assert.equal(await page.getByText('在 Mac 上检查屏幕录制权限').isVisible(), false);
                assert.equal(await page.evaluate(() => requests.screen), 0);
            }
            assert.deepEqual(errors, []);
        });
    }
}

it('a learner can retry each real device after browser denial and remembered grants start without guidance', async t => {
    // Other capture tests auto-accept native prompts. This browser uses the same
    // test devices with real browser permission decisions.
    const promptBrowser = await chromium.launch({ executablePath, headless: true,
        args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    t.after(() => promptBrowser.close());
    const { context, page, errors } = await fixture(t, { uid: 5, noDocumentPip: true, browser: promptBrowser });
    const origin = 'https://lesson-camera.test';
    await context.grantPermissions([], { origin });
    await page.evaluate(() => {
        window.deviceRequests = []; window.tracks = {};
        const Worklet = window.AudioWorkletNode;
        window.AudioWorkletNode = class extends Worklet {
            constructor(context, name, options) {
                super(context, name, options);
                if (name === 'onebyone-voice') {
                    window.roomOutput = context;
                    window.outputMeter = context.createAnalyser(); this.connect(outputMeter);
                }
            }
        };
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = constraints => {
            const kind = constraints.audio ? 'microphone' : 'camera';
            deviceRequests.push(kind);
            return getUserMedia(constraints).then(stream => { tracks[kind] = stream.getTracks()[0]; return stream; });
        };
    });
    await page.click('#join');
    const camera = page.locator('[data-lesson-camera]');
    const microphone = page.locator('[data-lesson-microphone]');
    await page.evaluate(() => joined);
    await page.waitForFunction(() => !!window.outputMeter);
    await page.evaluate(() => {
        let seq = 0;
        const signal = btoa(String.fromCharCode(...Array.from({ length: 640 }, (_, i) => i % 32 < 16 ? 160 : 32)));
        window.teacherSpeech = setInterval(() => media.receive({
            type: 'audio', lessonId: room._id, uid: room.teacherUid, seq: seq++, data: signal,
        }), 40);
        window.hearTeacher = () => { const samples = new Float32Array(outputMeter.fftSize); outputMeter.getFloatTimeDomainData(samples); return samples.some(v => Math.abs(v) > .05); };
    });
    await page.waitForFunction(() => hearTeacher());
    await page.evaluate(async () => {
        window.resumeRoomOutput = roomOutput.resume.bind(roomOutput);
        roomOutput.resume = () => Promise.reject(new DOMException('Browser requires a click', 'NotAllowedError'));
        await roomOutput.suspend();
    });
    const sound = page.getByRole('button', { name: '点一下，听课堂声音' });
    await sound.waitFor();
    await page.evaluate(() => { roomOutput.resume = resumeRoomOutput; });
    await sound.click();
    await page.waitForFunction(() => roomOutput.state === 'running' && hearTeacher());
    await page.evaluate(() => clearInterval(teacherSpeech));
    assert.equal(await page.evaluate(() => deviceRequests.length), 2, 'resuming classroom speakers never reopens either device permission');
    assert.equal(await page.locator('[data-lesson-device-guides]').count(), 0);
    assert.match(await page.locator('.lesson-media__status').innerText(), /摄像头权限未开启/);
    await context.grantPermissions(['microphone'], { origin });
    await microphone.click();
    await page.waitForFunction(() => sent.some(message => message.type === 'audio'));
    assert.equal(await microphone.getAttribute('data-state'), 'on');
    assert.equal(await camera.getAttribute('data-state'), 'off', 'audio works while camera access is denied');
    await context.grantPermissions(['microphone', 'camera'], { origin });
    await camera.click();
    await page.waitForFunction(() => document.querySelector('[data-lesson-local-video]').srcObject?.getVideoTracks()[0]?.readyState === 'live');
    await page.waitForFunction(() => document.querySelector('[data-lesson-camera]').dataset.state === 'on');
    assert.deepEqual(await page.evaluate(() => deviceRequests.slice(2)), ['microphone', 'camera']);
    // Browsers do not dispatch "ended" for track.stop(). This models a system
    // wake where the previous USB inputs are gone without an event in the page.
    await page.evaluate(() => {
        window.oldInputs = { ...tracks }; oldInputs.camera.stop(); oldInputs.microphone.stop();
        window.dispatchEvent(new Event('pageshow'));
    });
    await page.waitForFunction(() => ['camera', 'microphone'].every(device => oldInputs[device] !== tracks[device] && tracks[device].readyState === 'live'));
    assert.deepEqual(await page.evaluate(() => deviceRequests.slice(4).sort()), ['camera', 'microphone']);
    await page.locator('[data-lesson-camera]').click();
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    assert.equal(await page.evaluate(() => document.querySelector('[data-lesson-local-video]').srcObject), null);
    assert.equal(await page.evaluate(() => deviceRequests.length), 6);
    await page.evaluate(() => {
        media.stop(); window.helpShown = [];
        new MutationObserver(changes => changes.forEach(({ target }) => {
            if (target.matches?.('[data-lesson-device-permission]:not([hidden])')) helpShown.push(target.dataset.lessonDevicePermission);
        })).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['hidden'] });
    });
    await page.click('#join'); await page.evaluate(() => joined);
    assert.deepEqual(await page.evaluate(() => helpShown), []);
    assert.deepEqual(errors, []);
});

it('a real browser captures bounded JPEG and microphone frames, lets the camera move and stops both tracks on leave', async (t) => {
    const { page, errors } = await fixture(t, { noDocumentPip: true });
    assert.equal(await page.locator('[data-lesson-media]').isVisible(), false);
    assert.equal(await page.evaluate(() => sent.length), 0);
    await page.locator('#join').click();
    await page.waitForFunction(() => sent.some((message) => message.type === 'video') && sent.some((message) => message.type === 'audio'));
    const stats = await page.evaluate(() => ({ video: sent.filter((message) => message.type === 'video').map((message) => message.data.length),
        audio: sent.filter((message) => message.type === 'audio').map((message) => message.data.length),
        camera: document.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0].getSettings() }));
    assert(stats.video.every((length) => length <= 262144)); assert(stats.audio.every((length) => length === 856));
    assert(stats.camera.width === 960 && stats.camera.height === 540);
    await page.evaluate(() => {
        const frame = sent.find((message) => message.type === 'video');
        media.receive({ ...frame, uid: 5, streamId: 'student-camera' });
    });
    await page.waitForFunction(() => !document.querySelector('[data-lesson-remote-video]').hidden);
    const before = await page.locator('[data-lesson-media]').boundingBox();
    const handle = await page.locator('.lesson-media__header').boundingBox();
    await page.mouse.move(handle.x + 60, handle.y + 15); await page.mouse.down();
    await page.mouse.move(handle.x - 200, handle.y - 120, { steps: 5 }); await page.mouse.up();
    const moved = await page.locator('[data-lesson-media]').boundingBox();
    assert(moved.x < before.x - 150 && moved.y < before.y - 80);
    await page.screenshot({ path: path.join(os.tmpdir(), 'onebyone-classroom-camera.png') });
    await page.locator('[data-lesson-media]').screenshot({ path: path.join(os.tmpdir(), 'onebyone-classroom-camera-panel.png') });
    await page.evaluate(() => { window.cameraTrack = document.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0]; });
    await page.locator('[data-lesson-media-leave]').click();
    assert.equal(await page.evaluate(() => cameraTrack.readyState), 'live');
    assert.equal(await page.locator('[data-lesson-exit-dialog]').isVisible(), true);
    await page.locator('[data-lesson-exit-cancel]').click();
    assert.equal(await page.locator('[data-lesson-media]').isVisible(), true);
    await page.locator('[data-lesson-media-leave]').click();
    await page.locator('[data-lesson-exit-confirm]').click();
    assert.equal(await page.evaluate(() => cameraTrack.readyState), 'ended');
    const count = await page.evaluate(() => sent.length);
    await page.waitForTimeout(350); assert.equal(await page.evaluate(() => sent.length), count);
    assert.equal(await page.evaluate(() => left), 1); assert.deepEqual(errors, []);
});

it('joining automatically opens a compact Document Picture-in-Picture window and targets 30 fps with teacher above learner', async (t) => {
    const { page, errors } = await fixture(t);
    if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
        t.skip('This installed Chromium does not expose Document Picture-in-Picture'); return;
    }
    await page.locator('#join').click();
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-local-video]')?.srcObject);
    await page.waitForFunction(() => !!documentPictureInPicture.window?.document.querySelector('[data-lesson-media]'));
    assert.equal(await page.locator('[data-lesson-media]').count(), 0);
    const result = await page.evaluate(() => {
        const pip = documentPictureInPicture.window;
        return { title: pip.document.title, local: !!pip.document.querySelector('[data-lesson-local-video]').srcObject,
            controls: pip.document.querySelectorAll('.lesson-media__controls button').length };
    });
    assert.equal(result.title, 'OneByOne 上课'); assert.equal(result.local, true); assert(result.controls >= 3);
    const stats = await page.evaluate(async () => {
        const pip = documentPictureInPicture.window;
        const start = sent.filter(message => message.type === 'video').length;
        const at = performance.now();
        await new Promise(resolve => pip.setTimeout(resolve, 1500));
        const frames = sent.filter(message => message.type === 'video').length - start;
        const tiles = Array.from(pip.document.querySelectorAll('[data-lesson-participant]'));
        return { fps: frames / ((performance.now() - at) / 1000),
            roles: tiles.map(tile => tile.dataset.lessonParticipant),
            top: tiles[0].getBoundingClientRect().top, bottom: tiles[1].getBoundingClientRect().top,
            width: pip.innerWidth, height: pip.innerHeight,
            camera: pip.document.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0].getSettings(),
            toggleVisible: !pip.document.querySelector('[data-lesson-desktop]').hidden };
    });
    assert(stats.fps >= 26, `expected the 30 fps camera to sustain at least 26 frames/sec, got ${stats.fps.toFixed(1)}`);
    assert.equal(stats.camera.width, 960); assert.equal(stats.camera.height, 540); assert(stats.camera.frameRate >= 29);
    assert.deepEqual(stats.roles, ['teacher', 'student']); assert(stats.top < stats.bottom);
    assert(stats.width <= 240, `compact desktop width was ${stats.width}`); assert(stats.height <= 370, `compact desktop height was ${stats.height}`);
    assert.equal(stats.toggleVisible, false);
    const recovery = await page.evaluate(async () => {
        const pip = documentPictureInPicture.window;
        const video = pip.document.querySelector('[data-lesson-local-video]');
        const stream = video.srcObject; const track = stream.getVideoTracks()[0];
        media.setConnected(false);
        const pausedAt = sent.length;
        await new Promise(resolve => pip.setTimeout(resolve, 180));
        const pausedFrames = sent.length - pausedAt;
        media.setConnected(true); media.receive({ type: 'peer', online: true });
        await new Promise(resolve => pip.setTimeout(resolve, 200));
        return { pausedFrames, sameWindow: documentPictureInPicture.window === pip,
            sameStream: video.srcObject === stream, sameTrack: video.srcObject.getVideoTracks()[0] === track,
            trackState: track.readyState, resumed: sent.slice(pausedAt).map(message => message.type) };
    });
    assert.equal(recovery.pausedFrames, 0);
    assert.equal(recovery.sameWindow, true); assert.equal(recovery.sameStream, true); assert.equal(recovery.sameTrack, true);
    assert.equal(recovery.trackState, 'live'); assert(recovery.resumed.includes('video')); assert(recovery.resumed.includes('audio'));
    await page.evaluate(() => documentPictureInPicture.window.close());
    await page.waitForFunction(() => !!document.querySelector('[data-lesson-media]'));
    await page.locator('[data-lesson-media-leave]').click(); await page.locator('[data-lesson-exit-confirm]').click(); assert.deepEqual(errors, []);
});

it('the desktop camera window opens beauty between both pictures and confirms end without native browser dialogs', async (t) => {
    const { page, errors } = await fixture(t);
    if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
        t.skip('This installed Chromium does not expose Document Picture-in-Picture'); return;
    }
    await page.locator('#join').click();
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-local-video]')?.srcObject);
    const cancelled = await page.evaluate(() => {
        const pip = documentPictureInPicture.window; const doc = pip.document;
        window.confirm = pip.confirm = () => { throw new Error('A native confirmation cannot be used inside desktop PiP'); };
        const camera = doc.querySelector('[data-lesson-local-video]'); window.cameraTrack = camera.srcObject.getVideoTracks()[0];
        const group = doc.querySelector('[aria-label="老师摄像头美颜"]');
        const collapsed = group.hidden; const footer = doc.querySelector('.lesson-media__controls').getBoundingClientRect();
        const footerVisible = footer.top >= 0 && footer.bottom <= pip.innerHeight;
        doc.querySelector('[data-lesson-beauty-toggle]').click();
        const expanded = !group.hidden && group.closest('.lesson-media__tile') === null;
        const sliders = Array.from(group.querySelectorAll('input')).map(input => input.dataset.lessonBeauty);
        const panel = group.getBoundingClientRect(); const teacher = doc.querySelector('[data-lesson-participant="teacher"]').getBoundingClientRect();
        const student = doc.querySelector('[data-lesson-participant="student"]').getBoundingClientRect();
        doc.querySelector('[data-lesson-media-leave]').click();
        const dialog = !doc.querySelector('[data-lesson-exit-dialog]').hidden;
        doc.querySelector('[data-lesson-exit-cancel]').click();
        return { collapsed, expanded, sliders, footerVisible, betweenCameras: panel.top >= teacher.bottom && panel.bottom <= student.top,
            dialog, cancelled: doc.querySelector('[data-lesson-exit-dialog]').hidden,
            state: cameraTrack.readyState, sameWindow: documentPictureInPicture.window === pip, left };
    });
    assert.equal(cancelled.collapsed, true); assert.equal(cancelled.expanded, true); assert.equal(cancelled.betweenCameras, true);
    assert.equal(cancelled.footerVisible, true);
    assert.deepEqual(cancelled.sliders, ['whitening', 'smoothing', 'eyeBrightening', 'lipTint', 'blush']);
    assert.equal(cancelled.dialog, true); assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.state, 'live'); assert.equal(cancelled.sameWindow, true); assert.equal(cancelled.left, 0);
    await page.evaluate(() => {
        const doc = documentPictureInPicture.window.document;
        doc.querySelector('[data-lesson-media-leave]').click(); doc.querySelector('[data-lesson-exit-confirm]').click();
    });
    await page.waitForFunction(() => !documentPictureInPicture.window);
    assert.equal(await page.evaluate(() => cameraTrack.readyState), 'ended');
    assert.equal(await page.evaluate(() => left), 1); assert.deepEqual(errors, []);
});

it('the real desktop window keeps the student camera and a docked preview while screen detail can move to the classroom tab', async t => {
    const { page, errors } = await fixture(t);
    if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
        t.skip('This installed Chromium does not expose Document Picture-in-Picture'); return;
    }
    await page.locator('#join').click();
    await page.evaluate(() => joined);
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-local-video]')?.srcObject);
    await page.evaluate(() => {
        const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
        const context = canvas.getContext('2d'); context.fillStyle = '#b8e3ff'; context.fillRect(0, 0, 1280, 720);
        context.fillStyle = '#0f172a'; context.font = '48px sans-serif'; context.fillText('Entire synthetic desktop', 40, 80);
        const image = canvas.toDataURL('image/jpeg', .7); let seq = 0;
        const live = () => {
            media.receive({ type: 'video', lessonId: room._id, uid: 5, streamId: 'learner-desktop', seq: ++seq, data: image });
            media.receive({ type: 'screen', lessonId: room._id, uid: 5, streamId: 'learner-desktop', seq, data: image });
        };
        live(); window.desktopFrames = setInterval(live, 160);
    });
    const desktopPage = page.context().pages().find(other => other !== page);
    const cameraPicture = desktopPage.locator('[data-lesson-remote-video]');
    await cameraPicture.waitFor();
    const originalPicture = await cameraPicture.evaluate(studentPictureSize);
    const desktop = desktopPage.locator('[data-lesson-media]');
    const originalDesktop = await desktopPage.evaluate(() => ({ height: innerHeight, width: innerWidth }));
    await desktopPage.locator('[data-lesson-screen-toggle]').click();
    const toggled = await page.evaluate(() => {
        const doc = documentPictureInPicture.window.document; const camera = doc.querySelector('[data-lesson-local-video]');
        window.originalCamera = camera.srcObject; window.originalCameraTrack = camera.srcObject.getVideoTracks()[0];
        const toggle = doc.querySelector('[data-lesson-screen-toggle]');
        const tile = toggle.closest('[data-lesson-participant]').dataset.lessonParticipant;
        return { tile, request: sent.find(message => message.type === 'screen-view' && message.watching), displayRequests: screenRequests.length };
    });
    assert.equal(toggled.tile, 'student'); assert(toggled.request); assert.equal(toggled.displayRequests, 0);
    await page.evaluate(() => media.receive({ type: 'screen-state', lessonId: room._id, uid: 5, streamId: 'learner-desktop', state: 'sharing' }));
    await page.waitForFunction(() => {
        const image = documentPictureInPicture.window.document.querySelector('[data-lesson-remote-screen]');
        const camera = documentPictureInPicture.window.document.querySelector('[data-lesson-remote-video]');
        return image && !image.hidden && image.complete && image.naturalWidth === 1280 && camera && !camera.hidden;
    });
    assertSameCameraPicture(await cameraPicture.evaluate(studentPictureSize), originalPicture, 'desktop docked');
    const fitted = await desktop.evaluate(panelGeometry);
    assert(Math.abs(fitted.remainingScroll) <= 1, 'the teacher sees the complete dock without internal scrolling');
    assert.equal(await desktopPage.evaluate(() => innerWidth), originalDesktop.width);
    assert(fitted.panel.height >= originalDesktop.height);
    const separate = await page.evaluate(() => {
        const pip = documentPictureInPicture.window;
        const doc = pip.document; const student = doc.querySelector('[data-lesson-participant=student]');
        const dock = doc.querySelector('[data-lesson-screen-dock]');
        const cameraBox = student.getBoundingClientRect(); const slot = dock.getBoundingClientRect();
        const below = Math.abs(slot.top - cameraBox.bottom) <= 2 && Math.abs(slot.left - cameraBox.left) <= 1
            && Math.abs(slot.width - cameraBox.width) <= 1 && Math.abs(slot.height - cameraBox.height) <= 1;
        dock.querySelector('[data-lesson-screen-float]').click();
        const onPage = !!document.querySelector('[data-lesson-screen-view=expanded] [data-lesson-remote-screen]');
        const blank = !dock.querySelector('[data-lesson-screen-view]') && Math.abs(dock.getBoundingClientRect().height - slot.height) <= 1;
        const cameraStayed = !student.querySelector('[data-lesson-remote-video]').hidden;
        doc.querySelector('[data-lesson-screen-recall]').click();
        return { below, blank, onPage, cameraStayed, restored: !!dock.querySelector('[data-lesson-screen-view=docked] [data-lesson-remote-screen]') };
    });
    assert.deepEqual(separate, { below: true, blank: true, onPage: true, cameraStayed: true, restored: true });
    const picture = desktopPage.locator('.lesson-screen-view__picture');
    const preview = await picture.boundingBox(); assert(preview);
    const from = { x: preview.x + preview.width / 2, y: preview.y + preview.height * .7 };
    await desktopPage.mouse.move(from.x, from.y);
    await desktopPage.mouse.down();
    await desktopPage.mouse.move(-120, from.y - 35, { steps: 12 });
    await page.locator('[data-lesson-screen-view=expanded]').waitFor();
    assert.equal(await desktopPage.locator('[data-lesson-screen-view]').count(), 0);
    assertSameCameraPicture(await cameraPicture.evaluate(studentPictureSize), originalPicture, 'desktop detached');
    await desktopPage.mouse.up();
    const grip = await page.locator('[data-lesson-screen-grip]').boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + 12);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width * .65, grip.y + 24, { steps: 4 });
    // DevTools targets have separate mice. Deliver the held mouse to the actual
    // desktop window when it crosses over, before releasing the page's button.
    const desktopInput = await page.context().newCDPSession(desktopPage);
    await desktopInput.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, buttons: 1, button: 'left' });
    await desktopPage.locator('[data-lesson-screen-view=docked]').waitFor({ timeout: 3000 });
    await page.mouse.up();
    await desktopInput.detach();
    assertSameCameraPicture(await cameraPicture.evaluate(studentPictureSize), originalPicture, 'desktop redocked');
    const previousHeight = await desktopPage.evaluate(() => {
        const resize = document.createElement('button');
        resize.id = 'test-manual-resize';
        resize.textContent = '改变悬浮窗大小';
        resize.style.cssText = 'position:fixed;top:0;left:0;z-index:999';
        resize.onclick = () => { window.resizeBy(0, -46); resize.remove(); };
        document.body.append(resize);
        return innerHeight;
    });
    await desktopPage.locator('#test-manual-resize').click();
    await desktopPage.waitForFunction(height => innerHeight < height - 5, previousHeight);
    const manualHeight = await desktopPage.evaluate(() => innerHeight);
    await desktopPage.locator('[data-lesson-screen-toggle]').click();
    assert.equal(await desktopPage.evaluate(() => innerHeight), manualHeight, 'closing the preview respects the manual resize');
    const received = await page.evaluate(() => {
        clearInterval(window.desktopFrames);
        const pip = documentPictureInPicture.window; const doc = pip.document;
        const image = doc.querySelector('[data-lesson-remote-screen]');
        const style = pip.getComputedStyle(image);
        const fit = style.objectFit; const transform = style.transform;
        return { fit, transform, hidden: image.hidden, src: image.getAttribute('src'),
            sameCamera: doc.querySelector('[data-lesson-local-video]').srcObject === originalCamera,
            cameraState: originalCameraTrack.readyState, watchingFalse: sent.filter(message => message.type === 'screen-view').at(-1)?.watching === false };
    });
    assert.equal(received.fit, 'contain'); assert.equal(received.transform, 'none'); assert.equal(received.hidden, true); assert.equal(received.src, null);
    assert.equal(received.sameCamera, true); assert.equal(received.cameraState, 'live'); assert.equal(received.watchingFalse, true);
    await page.evaluate(() => { const doc = documentPictureInPicture.window.document; doc.querySelector('[data-lesson-media-leave]').click(); doc.querySelector('[data-lesson-exit-confirm]').click(); });
    assert.deepEqual(errors, []);
});

it('a learner authorizes a synthetic whole-screen stream from PiP and ending class stops that track', async t => {
    const { page, errors } = await fixture(t, { uid: 5, fakeScreen: true });
    if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
        t.skip('This installed Chromium does not expose Document Picture-in-Picture'); return;
    }
    await page.locator('#join').click();
    await page.evaluate(() => joined);
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-local-video]')?.srcObject);
    await page.evaluate(() => media.receive({ type: 'screen-view', lessonId: room._id, uid: 2, streamId: 'teacher-desktop', watching: true }));
    assert.equal(await page.evaluate(() => screenRequests.length), 0);
    const desktopPage = page.context().pages().find(other => other !== page);
    const permission = '[data-lesson-screen-consent]:modal';
    for (const target of [page, desktopPage]) {
        const button = target.locator(permission).locator('[data-lesson-screen-share]');
        assert(await button.isVisible());
        assert(await button.evaluate(el => {
            const r = el.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
        }), 'the learner can reach the request above both cameras without scrolling');
    }
    await desktopPage.locator('[data-lesson-screen-decline]').click();
    await page.waitForFunction(() => sent.some(message => message.type === 'screen-state' && message.state === 'declined'));
    assert.equal(await page.locator(permission).count(), 0);
    assert.equal(await desktopPage.locator(permission).count(), 0);
    await page.evaluate(() => {
        const msg = { type: 'screen-view', lessonId: room._id, uid: 2, streamId: 'teacher-desktop' };
        media.receive({ ...msg, watching: false }); media.receive({ ...msg, watching: true });
        const pip = documentPictureInPicture.window;
        pip.navigator.mediaDevices.getDisplayMedia = constraints => {
            window.trustedPipPicker = pip.navigator.userActivation.isActive;
            return navigator.mediaDevices.getDisplayMedia(constraints);
        };
    });
    await desktopPage.locator('[data-lesson-screen-share]').click();
    assert.deepEqual(await page.evaluate(() => ({
        active: trustedPipPicker, calls: screenRequests.length, surface: screenRequests[0]?.video?.displaySurface,
    })), { active: true, calls: 1, surface: 'monitor' });
    await page.waitForFunction(() => !document.querySelector('[data-lesson-screen-consent]:modal'));
    await page.waitForFunction(() => sent.some(message => message.type === 'screen'));
    const frames = await page.evaluate(() => sent.filter(message => message.type === 'screen').map(message => message.data.length));
    assert(frames.every(length => length <= 262144));
    assert.equal(await page.evaluate(() => screenTrack.readyState), 'live');
    await page.evaluate(() => { const doc = documentPictureInPicture.window.document; doc.querySelector('[data-lesson-media-leave]').click(); doc.querySelector('[data-lesson-exit-confirm]').click(); });
    assert.equal(await page.evaluate(() => screenTrack.readyState), 'ended');
    assert.deepEqual(errors, []);
});

it('updates a three-digit clock in desktop PiP and restores the same header on return', async t => {
    const { page, errors } = await fixture(t, { clock: true });
    if (!await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
        t.skip('Document PiP unavailable'); return;
    }
    await page.locator('#join').click();
    await page.waitForFunction(() => !!documentPictureInPicture.window?.document.querySelector('[data-lesson-countdown]'));
    const info = await page.evaluate(() => {
        const doc = documentPictureInPicture.window.document;
        const header = doc.querySelector('.lesson-media__header');
        window.clockNow += 115 * 60000;
        return [header.querySelector('[role=timer]').textContent, header.querySelector('time').textContent,
            header.scrollWidth <= header.clientWidth, header.offsetHeight <= 32];
    });
    assert.deepEqual(info, ['120:00', '12:00', true, true]);
    await page.waitForFunction(() => documentPictureInPicture.window.document.querySelector('.is-urgent [role=timer]')?.textContent === '05:00');
    await page.evaluate(() => documentPictureInPicture.window.close());
    await page.locator('.lesson-media__header .is-urgent').waitFor();
    await page.evaluate(() => clock.setEnd(new Date(clockNow + 1440 * 60000).toISOString()));
    for (const width of [220, 195, 180, 165]) {
        const fits = await page.locator('[data-lesson-media]').evaluate((node, pixels) => {
            node.style.width = pixels + 'px';
            const header = node.querySelector('.lesson-media__header');
            return header.scrollWidth <= header.clientWidth && header.querySelector('[role=timer]').textContent === '1440:00'
                && header.querySelector('time').offsetWidth > 0 && header.querySelector('.lesson-media__peer').offsetWidth > 0;
        }, width);
        assert(fits, 'timetable and connection status should fit at ' + width);
    }
    await page.evaluate(() => clock.setEnd());
    await page.locator('.lesson-media__header strong').waitFor();
    assert.equal(await page.locator('[data-lesson-countdown]').count(), 0);
    assert.deepEqual(errors, []);
});

it('a learner sees a request in video-only PiP and can answer it above the active classroom page', async t => {
    const { page, errors } = await fixture(t, { uid: 5, noDocumentPip: true, fakeScreen: true, clock: true });
    await page.evaluate(() => {
        const original = CanvasRenderingContext2D.prototype.fillText;
        window.promptFrames = 0;
        CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
            if (text === '老师请求查看你的屏幕') window.promptFrames++;
            if (text === '120:00') window.clockInset = this.canvas.height - args[1];
            if (text === '12:00 下课') window.endInset = this.canvas.height - args[1];
            return original.call(this, text, ...args);
        };
    });
    await page.locator('#join').click(); await page.evaluate(() => joined);
    await page.waitForFunction(() => !!document.pictureInPictureElement);
    assert.equal(await page.evaluate(() => promptFrames), 0);
    await page.evaluate(() => media.receive({ type: 'screen-view', lessonId: room._id, uid: 2, streamId: 'teacher', watching: true }));
    await page.waitForFunction(() => promptFrames > 0);
    assert.deepEqual(await page.evaluate(() => [clockInset, endInset]), [10, 11]);
    assert.equal(await page.evaluate(() => screenRequests.length), 0);
    await page.locator('[data-lesson-screen-consent]:modal [data-lesson-screen-decline]').click();
    assert.equal(await page.locator('[data-lesson-screen-consent]:modal').count(), 0);
    assert.equal(await page.evaluate(() => !!document.pictureInPictureElement), true);
    assert.deepEqual(errors, []);
});

function studentPictureSize(image) {
    const { width, height } = image.getBoundingClientRect();
    return { width, height, encodedWidth: image.naturalWidth, encodedHeight: image.naturalHeight };
}

function assertSameCameraPicture(current, original, phase) {
    assert(original.width > 0 && original.height > 0 && original.encodedWidth > 0 && original.encodedHeight > 0);
    assert(Math.abs(current.width - original.width) <= 1 && Math.abs(current.height - original.height) <= 1,
        `${phase}: learner camera changed from ${original.width}×${original.height} to ${current.width}×${current.height}`);
    assert.equal(current.encodedWidth, original.encodedWidth, phase);
    assert.equal(current.encodedHeight, original.encodedHeight, phase);
}

function panelGeometry(root) {
    const rect = el => {
        const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
        return { x, y, width, height, right, bottom };
    };
    const content = root.querySelector('.lesson-media__content');
    const tiles = Array.from(root.querySelectorAll('[data-lesson-participant]'));
    const footerButtons = Array.from(root.querySelectorAll('.lesson-media__controls button:not([data-lesson-resize])'))
        .filter((button) => button.getClientRects().length);
    return {
        panel: rect(root), grid: rect(content.firstElementChild), tiles: tiles.map(rect),
        last: rect(Array.from(content.children).filter(el => el.getClientRects().length).at(-1)),
        footer: rect(root.querySelector('.lesson-media__controls')),
        buttonsBottom: Math.max(...footerButtons.map((button) => rect(button).bottom)),
        scrollWidth: content.scrollWidth, clientWidth: content.clientWidth, remainingScroll: content.scrollHeight - content.clientHeight - content.scrollTop,
    };
}

function assertPanelFits(layout, sideBySide = false) {
    const { panel, grid, tiles, footer, last } = layout;
    assert(Math.abs(grid.x - panel.x) <= 1 && Math.abs(grid.right - panel.right) <= 1,
        'the cameras span the panel from edge to edge');
    assert(Math.abs(grid.y - tiles[0].y) <= 1 && Math.abs(grid.bottom - tiles[1].bottom) <= 1);
    if (sideBySide) {
        assert(Math.abs(grid.x - tiles[0].x) <= 1 && Math.abs(grid.right - tiles[1].right) <= 1);
        assert(Math.abs(tiles[1].x - tiles[0].right) <= 2);
    } else {
        for (const tile of tiles) assert.equal(tile.width, grid.width);
        assert(Math.abs(tiles[1].y - tiles[0].bottom) <= 2);
    }
    assert(footer.y - last.bottom <= 6, 'no empty area between the last picture or status message and the controls');
    assert(last.bottom - footer.y <= layout.remainingScroll + 6, 'the last row can scroll fully above the fixed controls');
    assert(Math.abs(panel.bottom - footer.bottom) <= 1, 'no empty space below the controls');
    assert.equal(layout.scrollWidth, layout.clientWidth, 'no horizontal overflow');
}

async function showPeerCamera(page) {
    await page.waitForFunction(() => sent.some(message => message.type === 'video'));
    await page.evaluate(() => media.receive({ ...sent.find(message => message.type === 'video'), uid: 5, streamId: 'learner-camera' }));
    await page.waitForFunction(() => {
        const doc = window.documentPictureInPicture?.window?.document || document;
        return !doc.querySelector('[data-lesson-remote-video]').hidden;
    });
}

it('moves a tall desktop PiP into a small page panel and back with the same live camera, microphone state and countdown', async (t) => {
    const { page, errors } = await fixture(t, { clock: true });
    const supported = await page.evaluate(() => {
        const api = window.documentPictureInPicture;
        if (!api?.requestWindow) return false;
        const open = api.requestWindow.bind(api);
        api.requestWindow = (options) => {
            api.requestWindow = open;
            return open({ ...options, width: 300, height: 480 });
        };
        return true;
    });
    if (!supported) {
        t.skip('Document PiP unavailable');
        return;
    }
    await page.locator('#join').click(); await page.evaluate(() => window.joined);
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-microphone]')?.dataset.state === 'on');
    const desktop = page.context().pages().find((other) => other !== page);
    const original = await desktop.locator('[data-lesson-media]').evaluate(panelGeometry);
    await page.evaluate(() => {
        const doc = documentPictureInPicture.window.document;
        window.track = doc.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0];
        window.timer = doc.querySelector('[role=timer]');
    });
    await desktop.locator('[data-lesson-microphone]').click();
    await desktop.locator('[data-lesson-compact]').click();
    const panel = page.locator('[data-lesson-media].is-mini');
    await panel.waitFor();
    await page.waitForFunction(() => !documentPictureInPicture.window);
    const mini = await panel.evaluate(panelGeometry);
    assertPanelFits(mini);
    assert(Math.abs(mini.panel.width - 140) <= 1 && mini.panel.height < original.panel.height / 2);
    assert(mini.panel.bottom - mini.buttonsBottom >= 0 && mini.panel.bottom - mini.buttonsBottom <= 7,
        'the mini panel ends just below the visible buttons, including when the desktop footer was tall');
    assert(await page.evaluate(() => window.timer === document.querySelector('[role=timer]') && window.track.readyState === 'live'
        && document.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0] === window.track));
    assert.equal(await panel.locator('[data-lesson-microphone]').getAttribute('data-state'), 'off');
    // The page controller owns the clock while the native PiP is closed.
    await page.evaluate(() => {
        window.clockNow += 115 * 60000; window.clock.tick();
    });
    await panel.locator('.is-urgent [role=timer]').waitFor();
    await panel.locator('[data-lesson-compact]').click();
    await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-media]'));
    const restored = await page.evaluate(() => {
        const pip = documentPictureInPicture.window;
        const doc = pip.document;
        return {
            width: pip.innerWidth, height: pip.innerHeight,
            sameTrack: doc.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0] === window.track
                && window.track.readyState === 'live',
            sameClock: window.timer === doc.querySelector('[role=timer]'), remaining: window.timer.textContent,
            microphone: doc.querySelector('[data-lesson-microphone]').dataset.state,
            minimized: doc.querySelector('[data-lesson-compact]').getAttribute('aria-pressed'), left: window.left,
        };
    });
    assert.deepEqual(restored, { width: original.panel.width, height: original.panel.height,
        sameTrack: true, sameClock: true, remaining: '05:00', microphone: 'off', minimized: 'false', left: 0 });
    assert.equal(await page.locator('[data-lesson-media]').count(), 0);
    assert.deepEqual(errors, []);
});

it('fits one or two cameras against the real Document PiP edges at compact, tall and landscape sizes', async t => {
    for (const [width, height] of [[220, 350], [300, 480], [540, 240]]) {
        const { page, errors } = await fixture(t);
        const supported = await page.evaluate(([width, height]) => {
            const api = window.documentPictureInPicture;
            if (!api?.requestWindow) return false;
            const open = api.requestWindow.bind(api);
            api.requestWindow = options => open({ ...options, width, height });
            return true;
        }, [width, height]);
        if (!supported) return t.skip('This Chromium has no Document Picture-in-Picture');
        await page.locator('#join').click();
        await page.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-camera]')?.dataset.state === 'on');
        const panel = await page.evaluateHandle(() => documentPictureInPicture.window.document.querySelector('[data-lesson-media]'));
        const single = await panel.evaluate(panelGeometry);
        // The browser can cap PiP dimensions according to the available desktop.
        const viewport = await page.evaluate(() => {
            const pip = documentPictureInPicture.window;
            return { width: pip.innerWidth, height: pip.innerHeight };
        });
        assert.equal(single.panel.width, viewport.width);
        assert.equal(single.panel.height, viewport.height);
        assert.equal(viewport.width > viewport.height, width > height, 'the requested window orientation was exercised');
        assertPanelFits(single);
        assert(single.tiles[1].height <= 42 && single.tiles[0].height > single.tiles[1].height,
            'the offline peer fits in a status and controls row beside the live picture');
        await showPeerCamera(page);
        const both = await panel.evaluate(panelGeometry);
        const horizontal = both.panel.width >= 320 && both.panel.width / both.panel.height >= 1.5;
        assertPanelFits(both, horizontal);
        assert(Math.abs(both.tiles[0].height - both.tiles[1].height) <= 1);
        if (width === 540) assert(horizontal, 'the landscape PiP lays out both cameras side by side');
        const desktopPage = page.context().pages().find(other => other !== page);
        const learner = desktopPage.locator('[data-lesson-participant=student]');
        const before = await learner.boundingBox();
        await desktopPage.locator('[data-lesson-screen-toggle]').click();
        await desktopPage.waitForFunction(original => {
            const camera = document.querySelector('[data-lesson-participant=student]').getBoundingClientRect();
            const content = document.querySelector('.lesson-media__content');
            return Math.abs(camera.height - original.height) <= 1 && content.scrollHeight <= content.clientHeight + 1;
        }, before, { timeout: 3000 }).catch(async error => {
            assert.fail(JSON.stringify({ width, height, before, actual: await panel.evaluate(panelGeometry), error: error.message }));
        });
        const slots = await panel.evaluate(root => {
            const camera = root.querySelector('[data-lesson-participant=student]').getBoundingClientRect().toJSON();
            const screen = root.querySelector('[data-lesson-screen-dock]').getBoundingClientRect().toJSON();
            return { camera, screen };
        });
        slots.before = before;
        await desktopPage.locator('[data-lesson-screen-toggle]').click();
        assert(Math.abs(slots.before.width - slots.camera.width) <= 1 && Math.abs(slots.before.height - slots.camera.height) <= 1,
            `the ${width}×${height} desktop window preserves the learner camera size: ${JSON.stringify(slots)}`);
        assert(Math.abs(slots.screen.top - slots.camera.bottom) <= 2 && Math.abs(slots.screen.left - slots.camera.left) <= 1
            && Math.abs(slots.screen.width - slots.camera.width) <= 1 && Math.abs(slots.screen.height - slots.camera.height) <= 1,
            `the screen fits below the learner camera in the ${width}×${height} desktop window: ${JSON.stringify(slots)}`);
        await page.evaluate(() => {
            const doc = documentPictureInPicture.window.document;
            doc.querySelector('[data-lesson-camera]').click();
            doc.querySelector('[data-lesson-microphone]').click();
        });
        const remoteOnly = await panel.evaluate(panelGeometry);
        assertPanelFits(remoteOnly);
        assert(remoteOnly.tiles[0].height <= 42 && remoteOnly.tiles[1].height > remoteOnly.tiles[0].height);
        assert.equal(await page.evaluate(() => documentPictureInPicture.window.document.querySelector('[data-lesson-microphone]').dataset.state), 'off');
        await panel.dispose();
        await page.evaluate(() => documentPictureInPicture.window.close());
        await page.waitForFunction(() => !!document.querySelector('[data-lesson-media]'));
        await page.locator('[data-lesson-media-leave]').click(); await page.locator('[data-lesson-exit-confirm]').click();
        assert.equal(await page.evaluate(() => left), 1); assert.deepEqual(errors, []);
        await page.context().close();
    }
});

it('drags the page camera corner in both directions and clamps the scaled panel inside a narrow viewport', async (t) => {
    const { page, errors } = await fixture(t, { noDocumentPip: true });
    await page.locator('#join').click(); await page.evaluate(() => window.joined);
    await page.waitForFunction(() => document.pictureInPictureElement?.videoHeight === 180);
    const panel = page.locator('[data-lesson-media]');
    const grip = panel.locator('[data-lesson-resize]');
    const drag = async (handle, dx, dy) => {
        const { x, y, width, height } = await handle.boundingBox();
        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy, { steps: 4 });
        await page.mouse.up();
    };
    const anchored = await panel.boundingBox();
    const startGrip = panel.locator('.lesson-media__resize-start');
    await drag(startGrip, -60, -30);
    const enlarged = await panel.boundingBox();
    assert(enlarged.width > anchored.width + 55 && enlarged.height > anchored.height, JSON.stringify({ enlarged, anchored }));
    assert(Math.abs(enlarged.x + enlarged.width - anchored.x - anchored.width) <= 1
        && Math.abs(enlarged.y + enlarged.height - anchored.y - anchored.height) <= 1, 'the bottom right corner stays anchored');
    await drag(startGrip, 60, 30);
    await drag(panel.locator('.lesson-media__header'), -600, -320);
    const normal = await panel.boundingBox();
    await drag(grip, -150, -50);
    const small = await panel.boundingBox();
    assert(Math.abs(small.width - 140) <= 1 && Math.abs(small.height - normal.height * small.width / normal.width) <= 1);
    assert(Math.abs(small.x - normal.x) <= 1 && Math.abs(small.y - normal.y) <= 1, 'the top left corner stays anchored');
    await grip.press('ArrowRight');
    assert(Math.abs((await panel.boundingBox()).width - 150) <= 1);
    await drag(grip, 400, 200);
    const large = await panel.boundingBox();
    assert(Math.abs(large.width - 440) <= 1 && Math.abs(large.height - normal.height * 2) <= 1);
    await page.setViewportSize({ width: 360, height: 320 });
    await page.waitForFunction(() => {
        const rect = document.querySelector('[data-lesson-media]').getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }, null, { timeout: 3000 });
    await drag(grip, -260, -80);
    assert(Math.abs((await panel.boundingBox()).width - 140) <= 1);
    await panel.locator('[data-lesson-microphone]').click();
    assert.equal(await panel.locator('[data-lesson-microphone]').getAttribute('data-state'), 'off');
    assert.deepEqual(errors, []);
});

it('keeps the page fallback tight at desktop and mobile widths and crops the video-only PiP canvas to the available pictures', async t => {
    const { page, errors } = await fixture(t, { noDocumentPip: true });
    await page.locator('#join').click();
    await page.waitForFunction(() => document.querySelector('[data-lesson-camera]').dataset.state === 'on');
    const root = page.locator('[data-lesson-media]');
    for (const width of [1280, 360, 210]) {
        await page.setViewportSize({ width, height: 700 });
        const single = await root.evaluate(panelGeometry);
        assertPanelFits(single);
        assert(single.tiles[1].height <= 42);
        assert(Math.abs(single.tiles[0].width / single.tiles[0].height - 16 / 9) < .03);
        assert(single.panel.x >= 0 && single.panel.right <= width);
    }
    await page.waitForFunction(() => document.pictureInPictureElement?.videoWidth > 0);
    await page.waitForFunction(() => document.pictureInPictureElement.videoHeight === 180);
    await showPeerCamera(page);
    assertPanelFits(await root.evaluate(panelGeometry));
    await page.waitForFunction(() => document.pictureInPictureElement.videoHeight === 360);
    await page.setViewportSize({ width: 360, height: 220 });
    const short = await root.evaluate(panelGeometry);
    assert(short.panel.y >= 0 && short.footer.bottom <= 220, 'header and leave button stay on screen in a short viewport');
    await page.setViewportSize({ width: 360, height: 700 });
    await page.locator('[data-lesson-camera]').click();
    await page.waitForFunction(() => document.pictureInPictureElement.videoHeight === 180);
    const live = await root.evaluate(panelGeometry);
    assertPanelFits(live); assert(live.tiles[0].height <= 42);
    await page.locator('[data-lesson-microphone]').click();
    assert.equal(await page.locator('[data-lesson-microphone]').getAttribute('data-state'), 'off');
    await page.evaluate(() => document.exitPictureInPicture());
    await page.locator('[data-lesson-media-leave]').click(); await page.locator('[data-lesson-exit-confirm]').click();
    assert.equal(await page.evaluate(() => left), 1); assert.deepEqual(errors, []);
});

it('reserves the full screen slot below the learner camera in native video PiP while the teacher moves or docks its page view', async t => {
    const { page, errors } = await fixture(t, { noDocumentPip: true });
    await page.locator('#join').click(); await page.evaluate(() => joined);
    await page.waitForFunction(() => !!document.pictureInPictureElement);
    await page.locator('[data-lesson-screen-toggle]').click();
    await page.evaluate(() => {
        const solid = color => {
            const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
            const ctx = canvas.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, 320, 180);
            return canvas.toDataURL('image/jpeg');
        };
        const peer = { uid: 5, lessonId: room._id, streamId: 'classroom-video-pip' };
        const camera = solid('#256eac'); const screen = solid('#12b33e'); let seq = 0;
        media.receive({ ...peer, type: 'screen-state', state: 'sharing' });
        window.pipFeed = setInterval(() => {
            media.receive({ ...peer, type: 'video', seq: ++seq, data: camera });
            media.receive({ ...peer, type: 'screen', seq, data: screen });
        }, 160);
        const sample = document.createElement('canvas'); sample.width = 1; sample.height = 1;
        const ctx = sample.getContext('2d', { willReadFrequently: true });
        window.pipMatches = filled => {
            const video = document.pictureInPictureElement; if (!video || video.videoHeight !== 540) return false;
            const pixel = y => { ctx.drawImage(video, 160, y, 1, 1, 0, 0, 1, 1); return ctx.getImageData(0, 0, 1, 1).data; };
            const student = pixel(270); const screenSlot = pixel(450);
            return student[2] > student[1] + 30 && (filled ? screenSlot[1] > 120 && screenSlot[0] < 65
                : screenSlot[0] < 60 && screenSlot[1] < 75 && screenSlot[2] < 90);
        };
    });
    await page.waitForFunction(() => pipMatches(true), null, { timeout: 6000 });
    await page.locator('[data-lesson-screen-float]').click();
    await page.waitForFunction(() => pipMatches(false), null, { timeout: 4000 });
    await page.locator('[data-lesson-screen-recall]').click();
    await page.waitForFunction(() => pipMatches(true), null, { timeout: 4000 });
    await page.evaluate(() => { clearInterval(pipFeed); media.stop(); });
    assert.deepEqual(errors, []);
});

it('requests each classroom device directly even when browser permissions are undecided', async t => {
    const { page } = await fixture(t, { uid: 5, noDocumentPip: true });
    await page.evaluate(() => {
        window.starts = [];
        const query = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = descriptor => descriptor.name === 'camera'
            ? Promise.resolve({ state: 'prompt' }) : query(descriptor);
        const start = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = constraints => {
            starts.push(constraints.audio ? 'microphone' : 'camera');
            return start(constraints);
        };
    });
    await page.click('#join'); await page.evaluate(() => joined);
    assert.deepEqual(await page.evaluate(() => starts.sort()), ['camera', 'microphone']);
    assert.equal(await page.locator('[data-lesson-device-guides], [data-permission-walkthrough]').count(), 0);
});

for (const engine of process.env.LESSON_MAC_BROWSERS === '1' ? ['chromium', 'webkit'] : ['chromium']) {
    it(`${engine}: the teacher can drag, resize and redock a live screen below an uninterrupted student camera`, async t => {
        const testBrowser = engine === 'webkit' ? await webkit.launch() : browser;
        if (engine === 'webkit') t.after(() => testBrowser.close());
        const { page, errors } = await fixture(t, { noDocumentPip: true, browser: testBrowser });
        await page.evaluate(() => {
            // The teacher may watch with both of their own devices unplugged.
            Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'granted' }) } });
            navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('No local device', 'NotFoundError'); };
        });
        await page.locator('#join').click(); await page.evaluate(() => joined);
        await page.evaluate(() => {
            const frame = (width, color, label) => {
                const c = document.createElement('canvas'); c.width = width; c.height = width * 9 / 16;
                const ctx = c.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, c.width, c.height);
                ctx.font = '30px system-ui'; ctx.fillStyle = 'white'; ctx.fillText(label, 24, 50);
                return c.toDataURL('image/jpeg');
            };
            const camera = frame(320, '#3b576f', '学员摄像头'); const screen = frame(960, '#407d75', '学员的练习');
            const peer = { uid: 5, lessonId: room._id, streamId: 'student-camera-screen' };
            let seq = 0; window.share = false;
            window.acceptScreen = () => {
                media.receive({ ...peer, type: 'screen-state', state: 'sharing' }); window.share = true;
            };
            window.stopScreen = () => {
                window.share = false; media.receive({ ...peer, type: 'screen-state', state: 'stopped' });
            };
            window.feed = setInterval(() => {
                media.receive({ ...peer, type: 'video', seq: ++seq, data: camera });
                if (window.share) media.receive({ ...peer, type: 'screen', seq, data: screen });
            }, 140);
        });
        const camera = page.locator('[data-lesson-remote-video]'); const dock = page.locator('[data-lesson-screen-dock]');
        const screen = page.locator('[data-lesson-remote-screen]'); const panel = page.locator('[data-lesson-screen-view]');
        const student = page.locator('[data-lesson-participant=student]');
        await camera.waitFor(); assert.equal(await dock.isVisible(), false);
        const originalPicture = await camera.evaluate(studentPictureSize);
        await page.locator('[data-lesson-screen-toggle]').click(); await page.evaluate(() => acceptScreen()); await screen.waitFor();
        await page.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]').naturalWidth === 960
            && document.querySelector('[data-lesson-remote-video]').naturalWidth === 320);
        assert.equal(await camera.isVisible(), true);
        assert.equal(await screen.evaluate(node => node.closest('[data-lesson-participant]')), null, 'the preview has its own display surface');
        assertSameCameraPicture(await camera.evaluate(studentPictureSize), originalPicture, 'page docked');
        const tile = await student.boundingBox(); const thumb = await screen.boundingBox();
        assert(Math.abs(thumb.y - tile.y - tile.height) <= 2 && Math.abs(thumb.x - tile.x) <= 1
            && Math.abs(thumb.width - tile.width) <= 1 && Math.abs(thumb.height - tile.height) <= 1, JSON.stringify({ tile, thumb }));
        async function drag(start, end) {
            await page.mouse.move(start.x, start.y); await page.mouse.down();
            await page.mouse.move(end.x, end.y, { steps: 10 }); await page.mouse.up();
        }
        const grip = page.locator('[data-lesson-screen-grip]');
        const point = async (element, x, y) => {
            const b = await element.boundingBox(); return { x: b.x + b.width * x, y: b.y + b.height * y };
        };
        await drag(await point(screen, .5, .5), await point(screen, .65, .67));
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'docked');
        await drag(await point(screen, .5, .5), { x: 465, y: 350 });
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'expanded');
        assert.equal(await camera.isVisible(), true);
        assert.equal(await dock.locator('[data-lesson-screen-view]').count(), 0);
        assert.deepEqual(await dock.boundingBox(), thumb, 'the empty slot keeps the exact preview geometry');
        const box = await panel.boundingBox(); assert(box.width > thumb.width * 2);
        const handle = await point(grip, .17, .5);
        await drag(handle, { x: handle.x + 100, y: handle.y + 50 });
        const moved = await panel.boundingBox(); assert(moved.x > box.x + 85 && moved.y > box.y + 40, JSON.stringify({ box, moved }));
        const corner = await point(page.locator('[data-lesson-screen-resize]'), .5, .5);
        await drag(corner, { x: corner.x + 100, y: corner.y + 48 });
        assertSameCameraPicture(await camera.evaluate(studentPictureSize), originalPicture, 'page detached');
        const bigger = await panel.boundingBox(); assert(bigger.width > moved.width + 70 && bigger.height > moved.height + 30);
        if (process.env.LESSON_PERMISSION_SCREENSHOTS) await page.screenshot({ path: `/tmp/onebyone-lesson-${engine}-detached-screen.png` });
        const start = await point(grip, .22, .5);
        const teacher = await point(page.locator('[data-lesson-participant=teacher]'), .56, .5);
        const footer = await point(page.locator('[data-lesson-media-leave]'), .5, .5);
        const inside = await point(dock, .56, .5);
        const outside = thumb.x - 32;
        await page.mouse.move(start.x, start.y); await page.mouse.down();
        await page.mouse.move(outside, teacher.y, { steps: 8 });
        await page.mouse.move(teacher.x, teacher.y, { steps: 8 });
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'expanded', 'crossing the teacher camera leaves the screen floating');
        await page.mouse.move(outside, teacher.y, { steps: 8 });
        await page.mouse.move(outside, footer.y, { steps: 8 });
        await page.mouse.move(footer.x, footer.y, { steps: 8 });
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'expanded', 'crossing the classroom controls leaves the screen floating');
        await page.mouse.move(inside.x, inside.y, { steps: 12 });
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'docked', 'entering the empty slot docks the preview before the button is released');
        await page.mouse.up();
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'docked'); assert.equal(await dock.locator('[data-lesson-remote-screen]').count(), 1);
        assertSameCameraPicture(await camera.evaluate(studentPictureSize), originalPicture, 'page redocked');
        if (process.env.LESSON_PERMISSION_SCREENSHOTS) await page.screenshot({ path: `/tmp/onebyone-lesson-${engine}-screen-preview.png` });
        await page.locator('[data-lesson-screen-float]').focus(); await page.keyboard.press('Enter');
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'expanded');
        const resize = page.locator('[data-lesson-screen-resize]'); const initial = await panel.boundingBox();
        await resize.focus(); await page.keyboard.press('ArrowLeft'); assert((await panel.boundingBox()).width < initial.width);
        await page.evaluate(() => stopScreen()); await dock.waitFor({ state: 'hidden' });
        assert.equal(await panel.getAttribute('data-lesson-screen-view'), 'docked'); assert.equal(await screen.getAttribute('src'), null);
        assert.equal(await camera.isVisible(), true);
        assert.deepEqual(errors, []);
    });

    it(`${engine}: two classroom tabs exchange a real JPEG preview and start the Tencent screen only between dragging out and redocking`, async t => {
        const testBrowser = engine === 'webkit' ? await webkit.launch() : browser;
        if (engine === 'webkit') t.after(() => testBrowser.close());
        const teacher = await fixture(t, { noDocumentPip: true, browser: testBrowser });
        const learner = await fixture(t, { uid: 5, noDocumentPip: true, fakeScreen: true, movingScreen: true, browser: testBrowser });
        for (const [tab, uid] of [[teacher, 2], [learner, 5]]) {
            await tab.page.evaluate(async ({ id, useCamera }) => {
                media.dispose();
                Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'granted' }) } });
                const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                navigator.mediaDevices.getUserMedia = async constraints => {
                    if (id !== 5 || !constraints.video) throw new DOMException('No device', 'NotFoundError');
                    if (useCamera) return getUserMedia(constraints);
                    // WebKit's headless environment provides no camera. Use a live
                    // track with dimensions independent from the screen capture.
                    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 540;
                    canvas.getContext('2d').fillRect(0, 0, 960, 540);
                    return canvas.captureStream(30);
                };
                window.sent = []; window.delivered = 0; window.publish = []; window.subscribe = [];
                const noop = async () => {};
                const other = id === 2 ? 5 : 2;
                window.media = LessonMedia.mountLessonMedia({ uid: id }, {
                    negotiateTransport: true,
                    send(message) { sent.push({ ...message, uid: id, streamId: 'device-' + id }); return true; },
                    trtcFactory(events) {
                        window.cloudEvents = events;
                        return { join: noop, dispose: noop, setAudio: noop, setCamera: noop, setRemoteAudioMuted: noop,
                            setScreen: async track => { publish.push(!!track); },
                            setRemoteView: async (kind, view) => { if (kind === 'screen') subscribe.push(!!view); },
                        };
                    },
                });
                await media.start(room);
                media.configureTransport('trtc', { sdkAppId: 1, userId: String(id), peerUserId: String(other), strRoomId: room._id,
                    userSig: 'local-test', privateMapKey: 'local-test', expiresAt: Date.now() + 60000 });
                media.setConnected(true);
                media.receive({ type: 'peer', online: true, screenModes: true, screenSnapshots: true, streamId: 'device-' + other });
            }, { id: uid, useCamera: engine === 'chromium' });
        }
        async function relay(from, to) {
            const messages = await from.page.evaluate(() => { const batch = sent.slice(delivered); delivered = sent.length; return batch; });
            await to.page.evaluate(batch => batch.forEach(m => media.receive(m)), messages);
        }
        const teacherPage = teacher.page; const studentPage = learner.page;
        async function learnerCamera() {
            return studentPage.evaluate(() => {
                const track = document.querySelector('[data-lesson-local-video]').srcObject.getVideoTracks()[0];
                const { width, height, frameRate } = track.getSettings();
                return { id: track.id, state: track.readyState, width, height, frameRate };
            });
        }
        const baseline = await learnerCamera();
        assert.equal(baseline.state, 'live'); assert.equal(baseline.width, 960); assert.equal(baseline.height, 540);
        const dock = teacherPage.locator('[data-lesson-screen-dock]'); const image = teacherPage.locator('[data-lesson-remote-screen]');
        await teacherPage.locator('[data-lesson-screen-toggle]').click(); await relay(teacher, learner);
        await studentPage.locator('[data-lesson-screen-share]').click();
        await studentPage.waitForFunction(() => sent.some(m => m.type === 'screen-snapshot'), undefined, { timeout: 12000 });
        await relay(learner, teacher);
        await teacherPage.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]').naturalWidth > 0);
        assert.deepEqual(await learnerCamera(), baseline, 'preview preserves the student camera capture');
        const size = await image.evaluate(el => [el.naturalWidth, el.naturalHeight]);
        assert(size[0] <= 640 && size[1] <= 400); assert.deepEqual(await studentPage.evaluate(() => publish), []);
        await teacherPage.evaluate(() => { cloudEvents.onRemoteVideo('camera', true); cloudEvents.onRemoteVideo('screen', true); });
        assert.deepEqual(await teacherPage.evaluate(() => subscribe), []);
        async function midpoint(locator) {
            const bounds = await locator.boundingBox(); return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        }
        async function drag(from, target) {
            await teacherPage.mouse.move(from.x, from.y); await teacherPage.mouse.down();
            await teacherPage.mouse.move(target.x, target.y, { steps: 12 }); await teacherPage.mouse.up();
        }
        await drag(await midpoint(image), { x: 425, y: 320 }); await relay(teacher, learner);
        await studentPage.waitForFunction(() => publish.at(-1) === true);
        assert.equal(await teacherPage.evaluate(() => subscribe.at(-1)), true);
        assert.deepEqual(await learnerCamera(), baseline, 'high-definition screen preserves the student camera capture');
        const grip = await teacherPage.locator('[data-lesson-screen-grip]').boundingBox();
        await drag({ x: grip.x + grip.width * .17, y: grip.y + grip.height / 2 }, await midpoint(dock));
        assert.equal(await teacherPage.locator('[data-lesson-screen-view]').getAttribute('data-lesson-screen-view'), 'docked');
        await relay(teacher, learner);
        await studentPage.waitForFunction(() => publish.at(-1) === false);
        assert.equal(await teacherPage.evaluate(() => subscribe.at(-1)), false);
        assert.deepEqual(await learnerCamera(), baseline, 'redocking preserves the student camera capture');
        assert.deepEqual(await studentPage.evaluate(() => [screenRequests.length, screenTrack.readyState]), [1, 'live']);
        await teacherPage.waitForFunction(() => document.querySelector('[data-lesson-screen-view]').dataset.lessonScreenView === 'docked');
        const before = await studentPage.evaluate(() => sent.filter(m => m.type === 'screen-snapshot').length);
        await studentPage.waitForFunction(n => sent.filter(m => m.type === 'screen-snapshot').length > n, before, { timeout: 12000 });
        await relay(learner, teacher);
        await teacherPage.locator('[data-lesson-screen-toggle]').click(); await relay(teacher, learner);
        assert.equal(await dock.isVisible(), false); assert.equal(await image.getAttribute('src'), null);
        assert.deepEqual(await studentPage.evaluate(() => publish), [true, false]);
        assert.deepEqual(teacher.errors, []); assert.deepEqual(learner.errors, []);
    });
}

// Replace the paid room with a local WebRTC pair. The classroom UI still owns
// the capture, subscription and video elements, including the desktop PiP button.
const screenPairs = ['chromium/chromium', ...(process.env.LESSON_MAC_BROWSERS === '1' ? ['chromium/webkit', 'webkit/chromium'] : [])];
const screenCases = [...screenPairs.map(pair => ({ pair })), { pair: 'chromium/chromium', late: true },
    ...screenPairs.flatMap(pair => ['teacher', 'student'].map(failedPublisher => ({ pair, screenDirect: true, failedPublisher })))];
for (const { pair, late, screenDirect, failedPublisher } of screenCases) {
    it(screenDirect ? `${pair}: both HD desktops prefer peer-to-peer and a failed ${failedPublisher} screen leaves speech and the other desktop direct`
        : late ? 'direct classroom: late learner in PiP receives teacher desktop pixels after initial broadcast failures'
        : `${pair}: the teacher shares the whole desktop in both-direction screen calls`, async t => {
        const engines = pair.split('/');
        const wk = engines.includes('webkit') ? await webkit.launch() : null;
        if (wk) t.after(() => wk.close());
        const sessions = await Promise.all(engines.map((engine, index) => fixture(t, {
            uid: index ? 5 : 2, noDocumentPip: screenDirect || (late ? index === 0 : index === 1) || engine === 'webkit', browser: engine === 'webkit' ? wk : browser,
        })));
        const [teacher, student] = sessions.map(s => s.page);
        const screenAdapter = late && esbuild.buildSync({ entryPoints: [path.join(root, 'packages/ui-default/components/lesson/trtc.ts')],
            bundle: true, write: false, format: 'iife', globalName: 'LessonTencent' }).outputFiles[0].text;
        const largeScreens = screenDirect && pair === 'chromium/chromium' && failedPublisher === 'student';
        const teacherSize = largeScreens ? [2560, 1440] : [1920, 1080];
        const learnerSize = largeScreens ? [2560, 1600] : [1920, 1080];
        async function setup(page, uid) {
            if (screenAdapter) await page.addScriptTag({ content: screenAdapter });
            await page.evaluate(({ id, screenDirect, screenSize }) => {
                media.dispose();
                if (!window.documentPictureInPicture) {
                    Object.defineProperty(HTMLVideoElement.prototype, 'requestPictureInPicture', { configurable: true, value: undefined });
                    Object.defineProperty(HTMLVideoElement.prototype, 'webkitSetPresentationMode', { configurable: true, value: undefined });
                }
                const devices = navigator.mediaDevices;
                const peer = id === 2 ? 5 : 2;
                window.sent = []; window.picked = []; window.pub = []; window.peerReports = []; window.receivedPictures = 0;
                function source(desktop) {
                    const canvas = document.createElement('canvas');
                    canvas.width = desktop ? screenSize[0] : 640; canvas.height = desktop ? screenSize[1] : 360;
                    const ctx = canvas.getContext('2d');
                    const fill = () => {
                        ctx.fillStyle = desktop ? (id === 2 ? '#207bcb' : '#d45322') : '#78967a';
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 12, 3 + Math.floor(performance.now() / 30) % 25);
                        if (desktop && id === 2) {
                            ctx.fillStyle = 'white'; ctx.fillRect(128, 96, 180, 22);
                            ctx.fillStyle = '#172235'; ctx.font = '13px monospace';
                            ctx.fillText('if (x == 0) return 1;', 130, 112);
                            window.teacherDesktopCanvas = canvas;
                        }
                    };
                    fill(); const stream = canvas.captureStream(30); const track = stream.getVideoTracks()[0];
                    const timer = setInterval(() => { if (track.readyState === 'ended') clearInterval(timer); else fill(); }, screenDirect && desktop ? 33 : 66);
                    if (desktop) {
                        const settings = track.getSettings.bind(track);
                        track.getSettings = () => ({ ...settings(), displaySurface: 'monitor' });
                        window.grant = track;
                    } else window.cameraGrant = track;
                    return stream;
                }
                window.pick = async (constraints, active) => { picked.push({ constraints, active }); return source(true); };
                Object.defineProperty(devices, 'getDisplayMedia', { configurable: true, value: args => pick(args, navigator.userActivation?.isActive) });
                devices.getUserMedia = async c => {
                    if (c.video) return source(false);
                    return window.fixtureVoice || new AudioContext().createMediaStreamDestination().stream;
                };
                window.pc = new RTCPeerConnection({ iceServers: [] });
                if (screenDirect) {
                    const BrowserPeer = window.RTCPeerConnection;
                    window.lessonPeers = [];
                    window.RTCPeerConnection = class extends BrowserPeer {
                        constructor(...args) { super(...args); lessonPeers.push(this); }
                    };
                    window.receivedVoiceEnergy = async () => {
                        let energy = 0;
                        for (const peer of lessonPeers) if (peer.connectionState === 'connected') {
                            (await peer.getStats()).forEach(row => {
                                if (row.type === 'inbound-rtp' && row.kind === 'audio') energy += row.totalAudioEnergy || 0;
                            });
                        }
                        return energy;
                    };
                }
                window.sub = id === 2 ? pc.addTransceiver('video', { direction: 'sendrecv' }) : null;
                let video = null; let host = null; let incoming = null;
                function attach() {
                    if (host && incoming) {
                        if (!video) {
                            video = document.createElement('video'); video.muted = true; video.autoplay = true; video.playsInline = true;
                            video.dataset.fixtureCloud = '';
                        }
                        if (video.parentNode !== host) host.append(video);
                        if (!video.srcObject) video.srcObject = new MediaStream([incoming]);
                        video.play().catch(() => {});
                    } else if (video) { video.remove(); video.srcObject = null; video = null; }
                }
                pc.ontrack = event => { incoming = event.track; attach(); };
                const noop = async () => {};
                let version = 0;
                window.media = LessonMedia.mountLessonMedia({ uid: id }, {
                    negotiateTransport: true, onLeave: () => media.stop(),
                    send(message) {
                        sent.push({ ...message, uid: id, streamId: 'lease-' + id, ...(message.type === 'teacher-screen' ? { version: ++version } : {}) });
                        return true;
                    },
                    trtcFactory(callbacks) {
                        if (window.LessonTencent) {
                            // Simulate failures at the SDK boundary; the real classroom adapter must
                            // recover and publish/subscribe again. The video still travels over WebRTC.
                            window.attempts = { publish: 0, subscribe: 0 };
                            const listeners = new Map();
                            window.blockTeacherPlayback = () => {
                                video.pause();
                                listeners.get('AUTOPLAY_FAILED')({ userId: String(peer), mediaType: 'screen', resume: () => {
                                    window.resumedByClick = navigator.userActivation.isActive;
                                    return video.play().then(() => listeners.get('VIDEO_PLAY_STATE_CHANGED')?.({
                                        userId: String(peer), state: 'PLAYING', streamType: 'sub',
                                    }));
                                } });
                            };
                            const sdk = { EVENT: new Proxy({}, { get: (_, key) => key }),
                                TYPE: { STREAM_TYPE_SUB: 'sub', STREAM_TYPE_MAIN: 'main', SCENE_RTC: 'rtc', QOS_PREFERENCE_CLEAR: 'clear' },
                                create: () => ({
                                    on: (key, fn) => listeners.set(key, fn), off: () => listeners.clear(),
                                    enterRoom: async () => {
                                        window.reportAvailable = flag => listeners.get(flag ? 'REMOTE_VIDEO_AVAILABLE' : 'REMOTE_VIDEO_UNAVAILABLE')?.(
                                            { userId: String(peer), streamType: 'sub' });
                                        if (window.latestReport) reportAvailable(true);
                                    },
                                    exitRoom: noop, destroy: noop, muteRemoteAudio: noop,
                                    async startScreenShare({ option }) {
                                        if (++attempts.publish === 1) throw new Error('Temporary publication failure');
                                        await sub.sender.replaceTrack(option.videoTrack);
                                        const parameters = sub.sender.getParameters();
                                        parameters.encodings[0].maxBitrate = option.profile.bitrate * 1000;
                                        if (option.qosPreference === 'clear') parameters.degradationPreference = 'maintain-resolution';
                                        await sub.sender.setParameters(parameters);
                                        peerReports.push(true);
                                    },
                                    async startRemoteVideo({ view }) {
                                        if (++attempts.subscribe === 1) throw new Error('Temporary subscription failure');
                                        host = view; attach();
                                    },
                                    stopRemoteVideo: async () => { host = null; attach(); },
                                    stopScreenShare: async () => { await sub.sender.replaceTrack(null); peerReports.push(false); },
                                }) };
                            return LessonTencent.createLessonTrtc(callbacks, async () => sdk);
                        }
                        window.cloud = callbacks;
                        return { join: async () => callbacks.onConnection('connected'),
                            dispose: async () => {
                                // Leaving the real Tencent room releases its local publication and remote view.
                                if (sub?.sender.track) { await sub.sender.replaceTrack(null); peerReports.push(false); }
                                host = null; attach();
                            },
                            setAudio: noop, setCamera: noop, setRemoteAudioMuted: noop,
                            setScreen: async track => { pub.push(!!track); if (sub) await sub.sender.replaceTrack(track); peerReports.push(!!track); },
                            setRemoteView: async (kind, view) => { if (kind === 'screen') { host = view; attach(); } },
                        };
                    },
                });
                document.querySelector('#join').onclick = () => {
                    if (screenDirect) {
                        const context = new AudioContext(); void context.resume();
                        const tone = context.createOscillator(); tone.frequency.value = id === 2 ? 440 : 730;
                        const destination = context.createMediaStreamDestination(); tone.connect(destination); tone.start();
                        window.fixtureVoice = destination.stream;
                    }
                    const floating = media.prepareDesktop();
                    window.joined = (async () => {
                        await media.start(room, floating);
                        media.configureTransport('trtc', { sdkAppId: 1, userId: String(id), peerUserId: String(peer),
                            strRoomId: room._id, userSig: 'test', privateMapKey: 'test', expiresAt: Date.now() + 60000 },
                        window.LessonTencent || screenDirect ? { avTransport: 'direct', ownStreamId: 'lease-' + id, iceServers: [],
                            screenDirect: !!screenDirect, peerScreenDirect: !!screenDirect, screenPreviewDirect: !!screenDirect,
                            peerScreenPreviewDirect: !!screenDirect, avDiagnostics: !!screenDirect } : undefined);
                        media.setConnected(true);
                        media.receive({ type: 'peer', online: true, teacherScreen: true, screenModes: true, screenSnapshots: true,
                            screenDirect: !!screenDirect, screenPreviewDirect: !!screenDirect, streamId: 'lease-' + peer });
                    })();
                };
            }, { id: uid, screenDirect, screenSize: uid === 2 ? teacherSize : learnerSize });
            await page.locator('#join').click(); await page.evaluate(() => joined);
        }
        await Promise.all([setup(teacher, 2), setup(student, 5)]);
        const desktop = engines[0] === 'chromium' && !late && !screenDirect ? await (async () => {
            await teacher.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('[data-lesson-teacher-share]'));
            await teacher.evaluate(() => {
                const p = documentPictureInPicture.window;
                Object.defineProperty(p.navigator.mediaDevices, 'getDisplayMedia', { configurable: true, value: c => pick(c, p.navigator.userActivation.isActive) });
            });
            return teacher.context().pages().find(p => p !== teacher);
        })() : teacher;
        async function description(page, remoteOffer) {
            return page.evaluate(async offer => {
                if (offer) {
                    await pc.setRemoteDescription(offer);
                    window.sub = pc.getTransceivers()[0]; sub.direction = 'sendrecv';
                }
                await pc.setLocalDescription(await (offer ? pc.createAnswer() : pc.createOffer()));
                if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
                    const timeout = setTimeout(resolve, 2500);
                    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timeout); resolve(); } };
                });
                return pc.localDescription.toJSON();
            }, remoteOffer);
        }
        const offer = await description(teacher, null);
        const answer = await description(student, offer);
        await teacher.evaluate(d => pc.setRemoteDescription(d), answer);
        if (late) {
            const cameraReady = page => page.evaluate(() => {
                const doc = window.documentPictureInPicture?.window?.document || document;
                const camera = doc.querySelector('[data-lesson-direct-camera]');
                return camera?.readyState >= 2 && camera.videoWidth > 0;
            });
            const signal = async (from, to) => {
                const packets = await from.evaluate(() => {
                    const signals = sent.filter(p => p.type === 'av-signal');
                    window.sent = sent.filter(p => p.type !== 'av-signal');
                    return signals;
                });
                await to.evaluate(messages => messages.forEach(m => media.receive(m)), packets);
            };
            const until = Date.now() + 10000;
            let cameras;
            do {
                await signal(teacher, student); await signal(student, teacher);
                cameras = await Promise.all([cameraReady(teacher), cameraReady(student)]);
                if (cameras.every(Boolean)) break;
                await new Promise(done => setTimeout(done, 50));
            } while (Date.now() < until);
            assert.deepEqual(cameras, [true, true], 'both direct cameras are already playing before screen sharing');
        }
        async function relay(from, to) {
            const { packets, reports } = await from.evaluate(() => ({ packets: sent.splice(0), reports: peerReports.splice(0) }));
            await to.evaluate(({ packets, reports }) => {
                for (const msg of packets) media.receive(msg);
                for (const flag of reports) {
                    if (window.LessonTencent) { window.latestReport = flag; window.reportAvailable?.(flag); }
                    else cloud.onRemoteVideo('screen', flag);
                }
            }, { packets, reports });
        }
        async function actualFrame(page, teacherVideo, cloud = false) {
            const host = teacherVideo ? '[data-lesson-teacher-desktop]' : '[data-lesson-screen-view=expanded]';
            const selector = host + (cloud ? ' video[data-fixture-cloud]' : ' video');
            await page.waitForFunction(({ selector, blue }) => {
                const v = document.querySelector(selector); if (!v?.videoWidth || v.readyState < 2) return false;
                const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
                const ctx = canvas.getContext('2d'); ctx.drawImage(v, 0, 0, 1, 1);
                const [r, , b] = ctx.getImageData(0, 0, 1, 1).data;
                return blue ? b > r + 60 : r > b + 60;
            }, { selector, blue: teacherVideo }, { timeout: 12000 }).catch(async error => {
                const info = await page.evaluate(selector => ({
                    selector, match: document.querySelector(selector)?.outerHTML,
                    videos: [...document.querySelectorAll('video')].map(v => [v.clientWidth, v.videoWidth, v.readyState, v.className, v.parentElement.className]),
                    preview: document.querySelector('[data-lesson-screen-view]')?.dataset.lessonScreenView,
                    publish: pub, state: pc.connectionState, recv: sub.receiver.track.readyState,
                    screen: document.querySelector('.lesson-media__screen-status')?.textContent,
                }), selector);
                throw new Error(error.message + JSON.stringify(info));
            });
        }
        const share = desktop.locator('[data-lesson-teacher-share]');
        if (screenDirect) {
            const requests = [];
            const handoffs = [];
            const previewIds = new Set();
            const missingIce = failedPublisher === 'teacher' ? dropInitialIce() : null;
            let running = true;
            const pump = (async () => {
                while (running) {
                    for (const [from, to] of [[teacher, student], [student, teacher]]) {
                        const { packets, reports } = await from.evaluate(() => ({
                            packets: sent.splice(0), reports: peerReports.splice(0),
                        }));
                        for (const packet of packets) {
                            const msg = missingIce && packet.type === 'screen-signal' && !previewIds.has(packet.screenId)
                                ? missingIce.deliver(packet.uid, packet) : packet;
                            if (!msg) continue;
                            requests.push({ uid: msg.uid, type: msg.type, kind: msg.kind, publisher: msg.publisher, screenId: msg.screenId });
                            if (msg.type === 'screen-view' && msg.mode === 'preview' && msg.screenId) previewIds.add(msg.screenId);
                            if (msg.type === 'screen-fallback') {
                                handoffs.push(msg);
                                for (const [peer, own, remote] of [[teacher, 2, 5], [student, 5, 2]]) await peer.evaluate(msg => media.receive(msg), {
                                    type: 'screen-transport', lessonId: msg.lessonId, publisher: msg.publisher,
                                    screenId: msg.screenId, transport: previewIds.has(msg.screenId) ? 'snapshot' : 'trtc', reason: msg.reason,
                                    streamId: 'lease-' + remote, targetStreamId: 'lease-' + own,
                                });
                            } else await to.evaluate(msg => {
                                media.receive(msg);
                                if (msg.type === 'screen-snapshot') receivedPictures++;
                            }, msg);
                        }
                        for (const flag of reports) await to.evaluate(flag => window.cloud?.onRemoteVideo('screen', flag), flag);
                    }
                    await new Promise(done => setTimeout(done, 50));
                }
            })();
            // Let the original assertion report a setup or playback failure; finish all browser work before cleanup.
            const finished = pump.then(() => null, error => error);
            const peers = [teacher, student];
            const noCloud = async () => assert.deepEqual(await Promise.all(peers.map(p => p.evaluate(() => !!window.cloud))), [false, false]);
            try {
                await Promise.all(peers.map(p => p.waitForFunction(() => media.usage().directAv)));
                await noCloud();
                assert.deepEqual(await Promise.all(peers.map(p => p.evaluate(() => picked.length))), [0, 0]);
                await share.click();
                await actualFrame(student, true);
                await noCloud();
                assert.equal(await student.evaluate(() => picked.length), 0);
                await desktop.locator('[data-lesson-screen-toggle]').click();
                await student.locator('[data-lesson-screen-share]:visible').first().click();
                const preview = '[data-lesson-screen-view=docked] video';
                const waitForPreview = () => teacher.waitForFunction(selector => {
                    const video = document.querySelector(selector);
                    return video?.readyState >= 2 && video.videoWidth > 0 && video.videoWidth <= 640
                        && video.videoHeight > 0 && video.videoHeight <= 400;
                }, preview, { timeout: 15000 });
                await waitForPreview();
                const previewStarted = Date.now();
                const initialSnapshots = await teacher.evaluate(() => receivedPictures);
                assert.equal(previewIds.size, 1);
                assert.equal(await student.evaluate(() => picked.length), 1);
                if (failedPublisher === 'student') {
                    const rate = await teacher.evaluate(async selector => {
                        // Count the frames the viewer actually presented. Both engines can
                        // attach a video before exposing their first inbound RTP stats.
                        const video = document.querySelector(selector);
                        let rate = 0;
                        for (let attempt = 0; attempt < 6; attempt++) {
                            const initial = video.getVideoPlaybackQuality().totalVideoFrames;
                            const at = performance.now();
                            await new Promise(done => setTimeout(done, 2500));
                            rate = (video.getVideoPlaybackQuality().totalVideoFrames - initial) * 1000 / (performance.now() - at);
                            if (rate >= 10 && rate <= 17) break;
                        }
                        return rate;
                    }, preview);
                    t.diagnostic('docked moving preview decoded ' + rate.toFixed(1) + ' fps');
                    assert(rate >= 10 && rate <= 17, 'healthy moving preview stays near the 15 fps target: ' + rate);
                }
                if (largeScreens) {
                    // Cross a full five-second snapshot interval with a moving source.
                    await new Promise(done => setTimeout(done, Math.max(0, previewStarted + 5300 - Date.now())));
                    assert.equal(await teacher.evaluate(() => receivedPictures), initialSnapshots, 'live preview sends no recurring server screenshots');
                }
                await noCloud();
                await desktop.locator('[data-lesson-screen-float]').click();
                const unobstructed = await teacher.evaluate(() => Array.from(document.querySelectorAll(
                    '[data-lesson-participant="teacher"] .lesson-media__tile-controls button:not([hidden])',
                ), button => {
                    const rect = button.getBoundingClientRect();
                    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
                }));
                assert.deepEqual(unobstructed, [true, true, true, true, true], 'the expanded learner screen leaves all teacher controls reachable');
                await actualFrame(teacher, false);
                await actualFrame(student, true);
                await noCloud();
                for (const [page, host, size] of [[teacher, '[data-lesson-screen-view=expanded]', learnerSize], [student, '[data-lesson-teacher-desktop]', teacherSize]]) {
                    await page.waitForFunction(({host, size}) => {
                        const video = document.querySelector(host + ' video');
                        return video?.videoWidth === size[0] && video.videoHeight === size[1];
                    }, {host, size});
                    const originalSize = page.locator(host).getByText('原始大小', {exact:true});
                    await originalSize.click();
                    const rect = await page.locator(host + ' video').boundingBox();
                    assert.equal(Math.round(rect.width), size[0], 'original-size view preserves received text pixels');
                    assert.equal(Math.round(rect.height), size[1], 'original-size view preserves source aspect ratio');
                    await page.locator(host).getByText('适应窗口', {exact:true}).click();
                    await page.waitForFunction(async () => (await receivedVoiceEnergy()) > 0.0001);
                }
                const energyBefore = await Promise.all(peers.map(p => p.evaluate(() => receivedVoiceEnergy())));
                for (const publisher of ['teacher', 'student']) assert(requests.some(m => m.type === 'screen-signal'
                    && m.publisher === publisher && m.kind === 'offer'), 'separate direct ' + publisher + ' desktop');
                if (missingIce) {
                    assert.equal(missingIce.attempts.size, 2, 'both HD desktops saw an initial signaling interruption');
                    for (const attempt of missingIce.attempts.values()) assert(attempt.replayed.size > 0);
                }
                const failedTeacher = failedPublisher === 'teacher';
                const [sender, receiver] = failedTeacher ? [teacher, student] : [student, teacher];
                await sender.evaluate(() => {
                    const outgoing = lessonPeers.find(p => p.connectionState === 'connected'
                        && !p.getTransceivers().some(t => t.receiver.track.kind === 'audio')
                        && p.getSenders().some(s => s.track?.getSettings().width >= 1280));
                    if (!outgoing) throw new Error('Could not identify the outgoing direct desktop');
                    if (outgoing.getTransceivers().some(t => t.receiver.track.kind === 'audio')) throw new Error('Desktop shares the voice connection');
                    Object.defineProperty(outgoing, 'iceConnectionState', { configurable: true, get: () => 'failed' });
                    outgoing.dispatchEvent(new Event('iceconnectionstatechange'));
                });
                const receivingSelector = failedTeacher ? '[data-lesson-teacher-desktop]' : '[data-lesson-screen-view=expanded]';
                const unaffectedSelector = failedTeacher ? '[data-lesson-screen-view=expanded]' : '[data-lesson-teacher-desktop]';
                const cloudVideo = receiver.locator(receivingSelector + ' video[data-fixture-cloud]');
                await cloudVideo.waitFor({ state: 'visible', timeout: 15000 });
                await actualFrame(receiver, failedTeacher, true);
                await actualFrame(sender, !failedTeacher);
                assert.equal(await sender.locator(unaffectedSelector + ' video[data-fixture-cloud]').count(), 0);
                assert(handoffs.length > 0 && handoffs.every(m => m.publisher === failedPublisher && m.screenId));
                assert.equal(requests.some(m => m.type === 'av-fallback'), false);
                assert.deepEqual(await Promise.all(peers.map(p => p.evaluate(() => media.usage().directAv))), [true, true]);
                await Promise.all(peers.map((p, i) => p.waitForFunction(async before => (await receivedVoiceEnergy()) > before + 0.0001, energyBefore[i])));
                await share.click();
                await student.locator('[data-lesson-teacher-desktop]').waitFor({ state: 'hidden' });
                await actualFrame(teacher, false);
                assert.equal(await teacher.evaluate(() => grant.readyState), 'ended');
                assert.equal(await student.evaluate(() => grant.readyState), 'live');
                await desktop.locator('[data-lesson-screen-float]').click();
                await waitForPreview();
                assert.equal(previewIds.size, 2, 'redocking obtains a fresh preview route');
                assert.equal(await student.evaluate(() => picked.length), 1, 'resizing reuses the learner’s permission');
                await student.waitForFunction(() => !sub.sender.track);
                const lastPictures = await teacher.evaluate(() => receivedPictures);
                // Interrupt only the learner's new preview, after the previous HD route has retired.
                await student.evaluate(() => {
                    const outgoing = lessonPeers.find(p => p.connectionState === 'connected'
                        && !p.getTransceivers().some(t => t.receiver.track.kind === 'audio')
                        && p.getSenders().some(sender => sender.track?.kind === 'video'));
                    if (!outgoing) throw new Error('No active direct preview');
                    Object.defineProperty(outgoing, 'iceConnectionState', { configurable: true, get: () => 'failed' });
                    outgoing.dispatchEvent(new Event('iceconnectionstatechange'));
                });
                await teacher.waitForFunction(before => receivedPictures > before, lastPictures, { timeout: 15000 });
                await teacher.waitForFunction(() => document.querySelector('[data-lesson-screen-view=docked] img[src^="data:image/jpeg"]')?.naturalWidth > 0);
                assert.equal(await student.evaluate(() => !!sub.sender.track), false, 'a docked preview never publishes to Tencent');
                assert.deepEqual(await Promise.all(peers.map(p => p.evaluate(() => media.usage().directAv))), [true, true]);
                await desktop.locator('[data-lesson-screen-toggle]').click();
                await teacher.locator('[data-lesson-screen-dock]').waitFor({ state: 'hidden' });
                assert.deepEqual(sessions.flatMap(s => s.errors), []);
            } finally {
                running = false;
                const pumpError = await finished;
                await Promise.all(peers.map(p => p.evaluate(() => { media.stop(); pc.close(); })));
                if (pumpError) throw pumpError;
            }
            return;
        }
        assert.equal(await share.getAttribute('aria-label'), '分享整个屏幕');
        const shareRect = await share.boundingBox();
        const cameraRect = await desktop.locator('[data-lesson-camera]').boundingBox();
        assert(Math.abs(shareRect.y - cameraRect.y) <= 1, 'sharing and camera controls are on the same row');
        const gap = cameraRect.x - shareRect.x - shareRect.width;
        assert(gap >= 0 && gap <= 6, 'sharing is immediately to the left of the camera switch');
        assert.equal(await student.locator('[data-lesson-teacher-share]').isVisible(), false);
        await share.click();
        if (late) {
            await teacher.waitForFunction(() => peerReports.includes(true), undefined, { timeout: 10000 });
            assert.equal(await student.evaluate(() => window.attempts), undefined, 'no screen room until the learner receives the share');
        } else await teacher.waitForFunction(() => peerReports.includes(true));
        await relay(teacher, student);
        assert.equal(await share.getAttribute('aria-label'), '停止分享整屏');
        assert.equal(await student.locator('[data-lesson-teacher-desktop]').isVisible(), true);
        const [request] = await teacher.evaluate(() => picked);
        assert.equal(request.constraints.video.displaySurface, 'monitor');
        assert.equal(request.constraints.video.height.ideal, 1080); assert.equal(request.constraints.video.frameRate.ideal, 30);
        if (engines[0] === 'chromium') assert.equal(request.active, true);
        await actualFrame(student, true);
        const original = student.getByRole('button', { name: '原始大小', exact: true });
        await original.click();
        const dimensions = await student.locator('.lesson-teacher-desktop__video').evaluate(host => {
            const video = host.querySelector('video');
            return { width: host.clientWidth, height: host.clientHeight, frame: [video.videoWidth, video.videoHeight],
                scrollable: getComputedStyle(host.parentElement).overflow === 'auto' };
        });
        assert.deepEqual([dimensions.width, dimensions.height], dimensions.frame, 'original size preserves every decoded pixel for reading');
        assert(dimensions.scrollable, 'students can scroll across code in the original frame');
        await student.getByRole('button', { name: '适应窗口' }).click();
        assert.equal(await original.getAttribute('aria-pressed'), 'false');
        if (late) {
            const reference = await teacher.evaluate(() => {
                const rgba = teacherDesktopCanvas.getContext('2d').getImageData(128, 96, 180, 22).data;
                return Array.from(rgba.filter((_, i) => i % 4 === 0));
            });
            // Compare actual decoded glyph interiors and their white background separately:
            // a blurry or blank image can pass an average across this mostly empty patch.
            await student.waitForFunction(reference => {
                const video = document.querySelector('[data-lesson-teacher-desktop] video');
                if (video?.videoWidth !== 1920 || video.videoHeight !== 1080) return false;
                const tile = document.createElement('canvas'); tile.width = 180; tile.height = 22;
                const ctx = tile.getContext('2d'); ctx.drawImage(video, 128, 96, 180, 22, 0, 0, 180, 22);
                const decoded = ctx.getImageData(0, 0, 180, 22).data;
                const ink = reference.filter(value => value < 96).length;
                const paper = reference.filter(value => value > 236).length;
                let legibleInk = 0; let clearPaper = 0;
                for (const [i, value] of reference.entries()) {
                    if (value < 96 && decoded[i * 4] < 128) legibleInk++;
                    if (value > 236 && decoded[i * 4] > 200) clearPaper++;
                }
                return ink > 80 && legibleInk / ink > .95 && clearPaper / paper > .99;
            }, reference, { timeout: 12000 });
            assert.equal(await teacher.evaluate(() => attempts.publish), 2);
            assert.equal(await student.evaluate(() => attempts.subscribe), 2);
            assert.equal(await student.evaluate(() => picked.length), 0, 'watching the teacher does not grant learner capture');
            assert.equal(await student.evaluate(() => !!documentPictureInPicture.window), true);
            await student.locator('.lesson-teacher-desktop__waiting').waitFor({ state: 'hidden' });
            await student.evaluate(() => blockTeacherPlayback());
            assert.equal(await student.locator('[data-lesson-page-resume-sound]').isVisible(), false, 'a blocked screen leaves classroom speakers alone');
            await student.getByRole('button', { name: '点击播放老师的屏幕' }).click();
            await student.locator('.lesson-teacher-desktop__waiting').waitFor({ state: 'hidden' });
            assert.equal(await student.evaluate(() => resumedByClick), true);
            await actualFrame(student, true);
            await share.click();
            await teacher.waitForFunction(() => grant.readyState === 'ended' && sub.sender.track?.readyState !== 'live');
            await relay(teacher, student);
            await student.locator('[data-lesson-teacher-desktop]').waitFor({ state: 'hidden' });
            await Promise.all(sessions.map(({ page }) => page.evaluate(() => { media.stop(); pc.close(); })));
            assert.deepEqual(sessions.flatMap(s => s.errors), []);
            return;
        }
        await desktop.locator('[data-lesson-screen-toggle]').click(); await relay(teacher, student);
        assert.equal(await student.evaluate(() => picked.length), 0);
        await student.locator('[data-lesson-screen-share]:visible').first().click();
        await student.waitForFunction(() => sent.some(s => s.type === 'screen-state' && s.state === 'sharing'));
        await relay(student, teacher);
        await desktop.locator('[data-lesson-screen-float]').click(); await relay(teacher, student);
        await student.waitForFunction(() => peerReports.includes(true)); await relay(student, teacher);
        await actualFrame(teacher, false); await actualFrame(student, true);
        await share.click(); await teacher.waitForFunction(() => peerReports.includes(false)); await relay(teacher, student);
        assert.equal(await student.locator('[data-lesson-teacher-desktop]').isVisible(), false);
        assert.equal(await teacher.evaluate(() => grant.readyState), 'ended');
        assert.deepEqual(await student.evaluate(() => [grant.readyState, sub.sender.track?.readyState, cameraGrant.readyState]), ['live', 'live', 'live']);
        await actualFrame(teacher, false);
        await share.click(); await teacher.waitForFunction(() => peerReports.includes(true)); await relay(teacher, student);
        await actualFrame(student, true);
        await desktop.locator('[data-lesson-screen-toggle]').click(); await relay(teacher, student);
        await student.waitForFunction(() => !sub.sender.track); await relay(student, teacher);
        assert.deepEqual(await teacher.evaluate(() => [grant.readyState, sub.sender.track?.readyState, cameraGrant.readyState]), ['live', 'live', 'live']);
        await actualFrame(student, true);
        await Promise.all(sessions.map(({ page }) => page.evaluate(() => { media.stop(); pc.close(); })));
        assert.deepEqual(sessions.flatMap(s => s.errors), []);
    });
}

for (const teacherEngine of process.env.LESSON_MAC_BROWSERS === '1' ? ['chromium', 'webkit'] : ['chromium']) {
    it(`${teacherEngine}: independent lip tint and blush reach the learner's decoded camera video`, async t => {
        const engine = teacherEngine === 'webkit' ? await webkit.launch() : browser;
        if (engine !== browser) t.after(() => engine.close());
        const teacher = (await fixture(t, { noDocumentPip: true, browser: engine })).page;
        const student = (await fixture(t, { noDocumentPip: true, uid: 5 })).page;
        for (const [page, uid, other] of [[teacher, 2, student], [student, 5, teacher]]) {
            await page.exposeFunction('signalPeer', message => other.evaluate(m => media.receive(m), message));
            await page.evaluate(uid => {
                media.dispose();
                const off = { whitening: 0, smoothing: 0, eyeBrightening: 0, lipTint: 0, blush: 0 };
                localStorage.setItem('onebyone.lesson.beauty.v1:' + uid, JSON.stringify(off));
                navigator.mediaDevices.getUserMedia = async constraints => {
                    if (uid !== 2 || !constraints.video) throw new DOMException('No device', 'NotFoundError');
                    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
                    const ctx = canvas.getContext('2d'); ctx.scale(4, 4);
                    ctx.fillStyle = '#82aad2'; ctx.fillRect(0, 0, 160, 90);
                    const oval = (x, y, rx, ry, color) => {
                        ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
                    };
                    oval(80, 47, 33, 39, '#c08e73');
                    for (const x of [66, 94]) {
                        oval(x, 35, 5.5, 2.5, '#d2d7d7'); oval(x, 35, 1.5, 2.5, '#1c1e20');
                    }
                    oval(80, 66, 11, 3.5, '#b46068');
                    // Identical hues off the face must not receive either effect.
                    ctx.fillStyle = '#b46068'; ctx.fillRect(10, 48, 9, 9);
                    ctx.fillStyle = '#c08e73'; ctx.fillRect(10, 60, 9, 9);
                    const stream = canvas.captureStream(20);
                    window.cameraTimer = setInterval(() => {
                        ctx.fillStyle = performance.now() % 200 < 100 ? '#444' : '#555'; ctx.fillRect(0, 0, 2, 2);
                    }, 50);
                    return stream;
                };
                window.media = LessonMedia.mountLessonMedia({ uid }, { negotiateTransport: true, onLeave() {},
                    send(message) {
                        if (message.type === 'av-signal') void signalPeer({ ...message, uid, streamId: 'test-' + uid });
                        return true;
                    } });
                document.querySelector('#join').onclick = () => {
                    window.joined = media.start(room).then(() => {
                        media.configureTransport('trtc', { userId: String(uid) }, { avTransport: 'direct', ownStreamId: 'test-' + uid, iceServers: [] });
                        media.setConnected(true);
                    });
                };
            }, uid);
            await page.locator('#join').click(); await page.evaluate(() => joined);
        }
        await student.evaluate(() => media.receive({ type: 'peer', online: true, streamId: 'test-2' }));
        await teacher.evaluate(() => media.receive({ type: 'peer', online: true, streamId: 'test-5' }));
        await student.evaluate(() => {
            const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            window.cameraSample = () => {
                const video = document.querySelector('[data-lesson-direct-camera]');
                if (video.readyState < 2 || !video.videoWidth) return null;
                ctx.drawImage(video, 0, 0, 160, 90);
                const redness = (x, y) => {
                    const data = ctx.getImageData(x - 1, y - 1, 3, 3).data;
                    let sum = 0; for (let i = 0; i < data.length; i += 4) sum += data[i] - data[i + 1];
                    return sum / 9;
                };
                return [redness(80, 66), redness(63, 52), redness(97, 52), redness(80, 23), redness(14, 52), redness(14, 64)];
            };
        });
        await student.waitForFunction(() => {
            const values = cameraSample();
            return values && Math.abs(values[0] - values[4]) < 4 && Math.abs(values[1] - values[5]) < 4 && values[0] > 65;
        }, null, { timeout: 15000 });
        await teacher.locator('[data-lesson-beauty-toggle]').click();
        for (const [lip, blush] of [[100, 0], [0, 100], [100, 100], [0, 0]]) {
            await teacher.evaluate(([lipTint, blush]) => {
                for (const [key, value] of Object.entries({ lipTint, blush })) {
                    const slider = document.querySelector(`[data-lesson-beauty="${key}"]`);
                    slider.value = String(value); slider.dispatchEvent(new Event('input', { bubbles: true }));
                }
            }, [lip, blush]);
            await student.waitForFunction(({ lip, blush }) => {
                const values = cameraSample(); if (!values) return false;
                const [mouth, left, right, forehead, lipSwatch, skinSwatch] = values;
                // Compare equal source colors in the same decoded frame. RTC compression and
                // RGB/YUV conversion can shift the whole palette when a camera track is replaced.
                const matches = (difference, enabled) => enabled ? difference > 8 : Math.abs(difference) < 5;
                return matches(mouth - lipSwatch, lip) && matches(left - skinSwatch, blush) && matches(right - skinSwatch, blush)
                    && Math.abs(forehead - skinSwatch) < 5 && Math.abs(lipSwatch - 84) < 12 && Math.abs(skinSwatch - 50) < 10;
            }, { lip, blush }, { timeout: 6500 }).catch(async () => {
                assert.fail(`lip=${lip}, blush=${blush}, received=${await student.evaluate(() => cameraSample())}`);
            });
        }
        await teacher.evaluate(() => { media.stop(); clearInterval(cameraTimer); });
        await student.evaluate(() => media.stop());
    });
}

it('the teacher can bypass noise reduction from the camera controls while keeping one live microphone', async t => {
    const { page, errors } = await fixture(t);
    await page.evaluate(() => {
        media.dispose();
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        window.micRequests = 0;
        navigator.mediaDevices.getUserMedia = async constraints => {
            const stream = await getUserMedia(constraints);
            if (constraints.audio) { window.micRequests++; window.rawMic = stream.getAudioTracks()[0]; }
            return stream;
        };
        const noop = () => {};
        window.media = LessonMedia.mountLessonMedia({ uid: 2 }, {
            negotiateTransport: true, send: () => true, onLeave() {},
            directFactory() {
                return { setCamera: noop, setAudio(track) { window.outgoing = track; }, setPeer: noop, dispose: noop };
            },
        });
        document.querySelector('#join').onclick = () => {
            media.preparePlayback();
            const desktop = media.prepareDesktop();
            window.joined = media.start(room, desktop).then(() => {
                media.configureTransport('trtc', { userId: '2', peerUserId: '5' }, { avTransport: 'direct', ownStreamId: 'self', iceServers: [] });
                media.setConnected(true);
                media.receive({ type: 'peer', online: true, streamId: 'student', teacherScreen: true });
            });
        };
    });
    await page.click('#join'); await page.evaluate(() => joined);
    await page.waitForFunction(() => window.rawMic && window.outgoing && outgoing !== rawMic);
    const check = await page.evaluate(() => {
        const doc = window.documentPictureInPicture?.window?.document || document;
        const noise = doc.querySelector('[data-lesson-noise]');
        const tile = noise.closest('[data-lesson-participant="teacher"]');
        const bounds = tile.getBoundingClientRect();
        const controls = [...noise.parentNode.querySelectorAll('button')].filter(el => el.offsetWidth);
        const fits = controls.every(el => el.getBoundingClientRect().left >= bounds.left && el.getBoundingClientRect().right <= bounds.right);
        const mic = tile.querySelector('[data-lesson-microphone]');
        const previous = outgoing;
        noise.click();
        const bypass = outgoing === rawMic && previous.readyState === 'ended' && outgoing.readyState === 'live';
        const off = noise.dataset.state === 'off' && mic.dataset.state === 'on';
        noise.click();
        return { fits, count: controls.length, bypass, off, on: noise.dataset.state === 'on' };
    });
    assert.deepEqual(check, { fits: true, count: 5, bypass: true, off: true, on: true });
    await page.waitForFunction(() => window.outgoing && outgoing !== rawMic);
    assert.equal(await page.evaluate(() => micRequests), 1);
    await page.evaluate(() => media.dispose());
    assert.deepEqual(errors, []);
});
