const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { build } = require('esbuild');
const { chromium, webkit } = require('playwright');
const stylus = require('stylus');

const root = path.resolve(__dirname, '../packages/ui-default/components');
const engines = {};
let bundle;
const css = stylus.render(fs.readFileSync(path.join(root, 'lesson/media.styl'), 'utf8'));
before(async () => {
    const result = await build({ entryPoints: [path.join(root, 'live_share/controller.ts')], bundle: true,
        globalName: 'Assistant', format: 'iife', write: false, external: ['vj/*', 'monaco-editor/*'] });
    bundle = result.outputFiles[0].text;
    const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find(value => value && fs.existsSync(value));
    engines.chromium = await chromium.launch({ executablePath });
    if (process.env.LESSON_MAC_BROWSERS === '1') engines.webkit = await webkit.launch();
});
after(() => Promise.all(Object.values(engines).map(engine => engine.close())));

// Use the production classroom TRTC adapter; its SDK boundary sends the original
// captured video over a local browser-to-browser connection without paid cloud time.
function setupBrowser({ uid, navigationTest }) {
    const teacher = uid === 2;
    const state = window.probe = { picked: [], devices: 0, joined: [], profiles: [], pageAdapters: 0, stopped: 0 };
    const pc = window.pc = new RTCPeerConnection({ iceServers: [] });
    const sender = teacher ? pc.addTransceiver('video', { direction: 'sendonly' }).sender : null;
    let video; let track; let host; let available = false;
    function render() {
        if (!host || !track) return;
        if (!video) {
            video = document.createElement('video'); video.playsInline = true; video.muted = true; video.autoplay = true;
        }
        host.append(video); video.srcObject = new MediaStream([track]); void video.play().catch(() => {});
    }
    pc.ontrack = event => { track = event.track; render(); };
    const events = new Map();
    window.announceScreen = () => { available = true; events.get('REMOTE_VIDEO_AVAILABLE')?.({ userId: '2', streamType: 'sub' }); };
    const noop = async () => {};
    const sdk = { EVENT: new Proxy({}, { get: (_, key) => key }), TYPE: { STREAM_TYPE_SUB: 'sub', STREAM_TYPE_MAIN: 'main',
        QOS_PREFERENCE_CLEAR: 'clear', SCENE_RTC: 'rtc' }, create() { return {
        on: (key, fn) => events.set(key, fn), off: () => events.clear(),
        enterRoom: async options => { state.joined.push(options.strRoomId); if (available) setTimeout(window.announceScreen, 0); },
        exitRoom: noop, destroy: async () => { state.stopped++; if (sender) await sender.replaceTrack(null); }, muteRemoteAudio: noop,
        async startScreenShare({ option }) {
            state.profiles.push({ ...option.profile, qos: option.qosPreference });
            await sender.replaceTrack(option.videoTrack);
            await window.notifyViewer();
        },
        async startRemoteVideo({ userId, streamType, view }) {
            if (userId !== '2' || streamType !== 'sub') throw Error('Unexpected media subscription');
            host = view; render();
        },
        stopScreenShare: () => sender.replaceTrack(null), stopRemoteVideo: async () => { video?.remove(); host = null; video = null; },
    }; } };
    const devices = navigator.mediaDevices;
    // Keep Safari's native wrapper alive for this fixture's device overrides.
    Object.defineProperty(navigator, 'mediaDevices', { value: devices });
    Object.defineProperty(devices, 'getUserMedia', { value: async () => { state.devices++; throw Error('Unexpected camera/mic request'); } });
    Object.defineProperty(devices, 'getDisplayMedia', { value: async constraints => {
        state.picked.push({ constraints, active: navigator.userActivation?.isActive });
        if (window.cancelNext) { window.cancelNext = false; throw new DOMException('Cancelled', 'NotAllowedError'); }
        const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1080;
        const ctx = canvas.getContext('2d'); let count = 0;
        function paint() {
            ctx.fillStyle = '#2543b0'; ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = 'white'; ctx.fillRect(0, 0, ++count % 30 + 3, 5); ctx.font = '24px monospace';
            ctx.fillText('print("hello")', 100, 120);
        }
        paint(); const stream = canvas.captureStream(30);
        const original = window.source = stream.getVideoTracks()[0];
        const settings = original.getSettings.bind(original);
        original.getSettings = () => ({ ...settings(), width: 1920, height: 1080, displaySurface: 'monitor' });
        const timer = setInterval(() => { if (original.readyState === 'ended') clearInterval(timer); else paint(); }, 50);
        return stream;
    } });
    const unexpectedPageShare = async () => { state.pageAdapters++; throw Error('Page replay cannot supply a desktop'); };
    window.outgoing = [];
    window.stopAssistant = Assistant.installLiveShare({ enabled: true, canTeach: teacher, uid, domainId: 'C0001',
        pageGrant: teacher ? undefined : 'quiz-view-grant', socketUrl: '/live-share/conn' }, {
        getDesktopSdk: async () => sdk, loadBroadcastAdapters: unexpectedPageShare,
        socketFactory() {
            if (navigationTest && teacher) {
                const ws = new WebSocket('ws://' + location.host + '/live-share/conn');
                window.deliver = packet => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }));
                const send = ws.send.bind(ws);
                ws.send = data => { if (data !== 'ping') outgoing.push(JSON.parse(data)); send(data); };
                window.disconnect = () => ws.close();
                return ws;
            }
            const socket = new EventTarget();
            socket.readyState = WebSocket.CONNECTING;
            window.deliver = packet => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }));
            socket.send = payload => {
                if (payload === 'ping') return;
                const message = JSON.parse(payload); outgoing.push(message);
                if (message.type === 'hello') queueMicrotask(() => deliver({ type: 'ready', desktop: true, uid, canTeach: teacher }));
            };
            socket.close = () => { socket.readyState = WebSocket.CLOSED; };
            window.disconnect = () => { socket.close(); socket.dispatchEvent(new CloseEvent('close', { code: 1006 })); };
            setTimeout(() => { socket.readyState = WebSocket.OPEN; socket.dispatchEvent(new Event('open')); }, 0);
            return socket;
        },
    });
}

async function description(page, offer) {
    return page.evaluate(async remote => {
        if (remote) await pc.setRemoteDescription(remote);
        await pc.setLocalDescription(await (remote ? pc.createAnswer() : pc.createOffer()));
        if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
            const timer = setTimeout(resolve, 2500);
            pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } };
        });
        return pc.localDescription.toJSON();
    }, offer);
}

const scenarios = [['chromium', 'chromium'], ['chromium', 'chromium', true], ...(process.env.LESSON_MAC_BROWSERS === '1'
    ? [['chromium', 'webkit'], ['webkit', 'chromium'], ['webkit', 'chromium', true]] : [])];
for (const [publisher, viewer, navigationTest = false] of scenarios) it(navigationTest
    ? `${publisher}: navigating after reconnect dismisses the player even when its final websocket notification is dropped`
    : `${publisher}/${viewer}: shares a teacher desktop with one learner from the assistant alone`, { timeout: 45000 }, async t => {
    const pages = []; const errors = []; const wire = [];
    let origin = 'https://assistant.test';
    let targetSession;
    const beacons = [];
    const html = '<!doctype html><meta charset="utf-8"><button data-teacher-desktop-open>分享整个屏幕</button><input value="未完成的练习">';
    if (navigationTest) {
        const server = http.createServer((req, res) => {
            if (req.url !== '/live-share/desktop-stop' || req.method !== 'POST') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html); return;
            }
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const packet = JSON.parse(body); beacons.push(packet); res.writeHead(204).end();
                if (packet.sessionId === targetSession) {
                    void pages[1].evaluate(id => deliver({ type: 'broadcast:ended', sessionId: id }), targetSession);
                }
            });
        });
        const sockets = new WebSocketServer({ server });
        sockets.on('connection', ws => ws.on('message', raw => {
            if (String(raw) === 'ping') { ws.send('pong'); return; }
            const msg = JSON.parse(String(raw)); wire.push(msg);
            if (msg.type === 'hello') ws.send(JSON.stringify({ type: 'ready', desktop: true, uid: 2, canTeach: true }));
            // Model a dropped final websocket notification: only the same-origin
            // HTTP stop may dismiss the learner's player when the teacher navigates.
        }));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        origin = 'http://127.0.0.1:' + server.address().port;
        t.after(() => { sockets.clients.forEach(ws => ws.terminate()); sockets.close(); server.close(); });
    }
    for (const [index, engine] of [publisher, viewer, viewer].entries()) {
        const page = await engines[engine].newPage({ viewport: { width: 1152, height: 720 } });
        t.after(() => page.close()); pages.push(page);
        page.on('pageerror', error => errors.push(error.message));
        if (!navigationTest) await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: html }));
        await page.goto(origin + '/d/C0001/');
        await page.addStyleTag({ content: css }); await page.addScriptTag({ content: bundle });
        await page.evaluate(setupBrowser, { uid: [2, 5, 8][index], navigationTest });
    }
    const [teacher, student, other] = pages;
    await teacher.exposeFunction('notifyViewer', () => student.evaluate(() => announceScreen()));
    await teacher.evaluate(async answer => pc.setRemoteDescription(answer), await description(student, await description(teacher, null)));

    await teacher.click('[data-teacher-desktop-open]');
    await teacher.waitForFunction(() => outgoing.some(m => m.type === 'list'));
    assert.equal(await teacher.evaluate(() => outgoing.find(m => m.type === 'hello').desktop), true);
    await teacher.evaluate(() => deliver({ type: 'students', students: [
        { uid: 5, name: '目标学员', online: true, desktop: true }, { uid: 8, name: '其他学员', online: true, desktop: true },
        { uid: 9, name: '离线学员', online: false, desktop: false },
    ] }));
    const pick = name => teacher.getByRole('radio', { name: '分享给' + name });
    assert(await pick('离线学员').isDisabled());
    await pick('其他学员').check(); await pick('目标学员').check();
    assert.equal(await pick('其他学员').isChecked(), false);
    const start = teacher.locator('[data-broadcast-desktop-start]');
    await teacher.evaluate(() => { window.cancelNext = true; });
    await start.click();
    await teacher.waitForFunction(() => probe.picked.length === 1, null, { timeout: 2500 }).catch(async e => {
        throw new Error(e.message + ' ' + JSON.stringify({ errors, ui: await teacher.locator('body').innerText(), state: await teacher.evaluate(() => probe) }));
    });
    assert.equal(await teacher.evaluate(() => outgoing.some(m => m.type === 'broadcast:start')), false);
    await start.click(); await teacher.waitForFunction(() => outgoing.some(m => m.type === 'broadcast:start'));
    const starts = await teacher.evaluate(() => outgoing.filter(m => m.type === 'broadcast:start'));
    assert.deepEqual(starts.map(({ mode, studentUids }) => ({ mode, studentUids })), [{ mode: 'desktop', studentUids: [5] }]);

    const sessionId = 'desktop-standalone-001';
    const packet = { sessionId, mode: 'desktop', requestId: starts[0].requestId, pageId: await teacher.evaluate(() => outgoing.find(m => m.type === 'hello').pageId), connectionId: 'conn-teacher-2', teacherUid: 2,
        teacherName: '测试老师', studentUids: starts[0].studentUids, viewers: [{ uid: 5, name: '目标学员', online: true }] };
    const messages = [teacher, student].map((_, i) => ({
        ...packet, type: i ? 'broadcast:desktop-view' : 'broadcast:desktop-started', trtc: { sdkAppId: 1, userId: i ? '5' : '2',
            peerUserId: i ? '2' : '5', privateMapKey: 'test', userSig: 'test', strRoomId: sessionId, expiresAt: Date.now() + 120000 },
    }));
    // A delayed response for an earlier share to the same learner must not publish this user's new grant.
    const stale = { ...messages[0], sessionId: 'previous-desktop-1', requestId: 'previous-request-1' };
    await teacher.evaluate(p => deliver(p), stale);
    assert.equal(await teacher.evaluate(() => outgoing.some(m => m.type === 'broadcast:stop' && m.sessionId === 'previous-desktop-1')), true);
    await other.evaluate(p => deliver(p), messages[1]);
    await Promise.all([teacher, student].map((page, i) => page.evaluate(p => deliver(p), messages[i])));
    await student.waitForFunction(() => {
        const video = document.querySelector('[data-lesson-teacher-desktop] video');
        if (video?.videoWidth !== 1920 || video.videoHeight !== 1080 || video.readyState < 2) return false;
        const tile = document.createElement('canvas'); tile.width = tile.height = 1;
        const context = tile.getContext('2d'); context.drawImage(video, 300, 300, 1, 1, 0, 0, 1, 1);
        const [r, , b] = context.getImageData(0, 0, 1, 1).data; return b > r + 80;
    }, null, { timeout: 14000 }).catch(async error => {
        const details = await Promise.all([teacher, student].map(page => page.evaluate(() => {
            const v = document.querySelector('[data-lesson-teacher-desktop] video');
            return { probe, wire: outgoing.map(m => m.type), connection: pc.connectionState, video: v && [v.videoWidth, v.videoHeight, v.readyState] };
        })));
        throw new Error(error.message + ' ' + JSON.stringify(details));
    });
    await student.getByRole('button', { name: '原始大小' }).click();
    assert.equal(await student.locator('.lesson-teacher-desktop__video').evaluate(host => host.clientWidth), 1920);
    const [source, target, unrelated] = await Promise.all(pages.map(page => page.evaluate(() => probe)));
    assert.equal(source.picked[1].constraints.audio, false);
    assert.equal(source.picked[1].constraints.video.displaySurface, 'monitor');
    assert.equal(source.picked[1].constraints.video.frameRate.ideal, 30);
    if (publisher === 'chromium') assert.equal(source.picked[1].active, true);
    assert.deepEqual(source.profiles, [{ width: 1920, height: 1080, frameRate: 30, bitrate: 6000, qos: 'clear' }]);
    assert.equal(source.devices + target.devices + unrelated.devices, 0);
    assert.equal(source.pageAdapters + target.pageAdapters, 0);
    assert.deepEqual([target.picked.length, unrelated.picked.length, unrelated.joined.length], [0, 0, 0]);
    assert.equal(await other.locator('[data-lesson-teacher-desktop]:visible').count(), 0);
    assert.equal(await student.locator('.teacher-broadcast-overlay').count(), 0);
    if (publisher === viewer || navigationTest) {
        await teacher.evaluate(() => disconnect());
        await teacher.waitForFunction(() => probe.stopped > 0 && outgoing.filter(m => m.type === 'hello').length === 2);
        await teacher.evaluate(p => deliver(p), messages[0]);
        await teacher.waitForFunction(() => probe.profiles.length === 2 && probe.joined.length === 2);
        assert.equal(await teacher.evaluate(() => probe.picked.length), 2, 'a transient reconnect reuses the active grant');
    }
    if (navigationTest) {
        targetSession = sessionId;
        assert(!wire.some(p => p.type === 'broadcast:stop' && p.sessionId === sessionId), 'reconnecting did not end the share');
        assert.equal(beacons.length, 0, 'a transient disconnect did not ask to close the room');
        await teacher.goto(origin + '/outside-the-assistant');
        await student.locator('[data-lesson-teacher-desktop]').waitFor({ state: 'hidden', timeout: 4000 });
        assert(wire.some(p => p.type === 'broadcast:stop' && p.sessionId === sessionId), 'server received stop on the original socket');
        const { tabId, deviceId } = wire.find(p => p.type === 'hello');
        assert.deepEqual(beacons, [{ sessionId, tabId, deviceId }], 'HTTP stop survives destruction of the capture page');
        assert.deepEqual(errors, []);
        return;
    }
    const leaving = viewer === 'webkit' ? student : teacher;
    if (leaving === student) await student.getByRole('button', { name: '结束观看' }).click();
    else if (publisher === viewer) await teacher.getByRole('button', { name: '停止分享屏幕' }).click();
    else await teacher.evaluate(() => { source.stop(); source.dispatchEvent(new Event('ended')); });
    await leaving.waitForFunction(id => outgoing.some(p => p.type === 'broadcast:stop' && p.sessionId === id), sessionId);
    await Promise.all([teacher, student].map(page => page.evaluate(p => deliver(p), { type: 'broadcast:ended', sessionId })));
    await student.locator('[data-lesson-teacher-desktop]').waitFor({ state: 'hidden' });
    await teacher.waitForFunction(() => source.readyState === 'ended');
    assert.equal(await student.locator('input').first().inputValue(), '未完成的练习');
    await Promise.all(pages.map(page => page.evaluate(() => { stopAssistant(); pc.close(); })));
    assert.deepEqual(errors, []);
});
