const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { WebSocketServer, WebSocket } = require('ws');
const protocol = { exports: {} };
require('node:vm').runInNewContext(buildSync({ entryPoints: [path.join(__dirname, '../packages/hydrooj/src/lib/lesson.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text, { module: protocol, exports: protocol.exports, Buffer });
const { chromium, webkit } = require('playwright');

const classroom = { _id: 'lesson-camera-latency', domainId: 'class', workspaceId: 'workspace', teacherUid: 2, studentUid: 5,
    teacherName: '老师', studentName: '学员', title: '长连摄像头', startAt: new Date().toISOString(),
    endAt: new Date(Date.now() + 3600000).toISOString(), status: 'active', teacherJoined: true, studentJoined: true };
const client = buildSync({ entryPoints: [path.join(__dirname, '../packages/ui-default/components/lesson/controller.ts')],
    bundle: true, write: false, globalName: 'Lesson', format: 'iife' }).outputFiles[0].text;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture(t, options = {}) {
    const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find(value => value && fs.existsSync(value));
    assert(executablePath, 'Chromium is required to measure displayed camera frames');
    const room = { ...classroom };
    const actions = [];
    const unreachable = new Set();
    const httpServer = http.createServer(async (request, response) => {
        if (options.texturedCamera && request.url === '/camera-scene.jpg') {
            response.setHeader('Content-Type', 'image/jpeg');
            fs.createReadStream(path.join(__dirname, '../examples/editor-themes/wind-summer-demo/background.jpg')).pipe(response); return;
        }
        if (request.url === '/classroom.js') {
            response.setHeader('Content-Type', 'text/javascript'); response.end(client); return;
        }
        const uid = Number(request.url.split('/')[2]);
        const apiUrl = `/d/${uid}/lesson`; const socketUrl = `${apiUrl}/conn`;
        if (request.url.startsWith(apiUrl)) {
            if (unreachable.has(uid)) { request.socket.destroy(); return; }
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
            const membership = uid === room.teacherUid ? 'teacherJoined' : 'studentJoined';
            if (body.operation) actions.push({ uid, operation: body.operation, lessonId: body.lessonId });
            if (body.lessonId === room._id) {
                if (body.operation === 'leave') room[membership] = false;
                if (body.operation === 'join' && room.status === 'active') room[membership] = true;
                if (body.operation === 'end' && uid === room.teacherUid) {
                    room.status = 'ended'; room.studentJoined = false; room.teacherJoined = false;
                    for (const peer of peers.values()) send(peer, { type: 'ended', lessonId: room._id });
                }
            }
            const resumable = room.status === 'active' && room[membership];
            const scheduled = { ...room, apiUrl, socketUrl };
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({ uid, apiUrl, socketUrl, lesson: request.url.endsWith('/resume') && !resumable ? null : scheduled,
                lessons: room.status === 'active' ? [scheduled] : [], students: [],
                canTeach: uid === 2, serverNow: new Date().toISOString() })); return;
        }
        response.setHeader('Content-Type', 'text/html');
        response.end(`<!doctype html><meta charset="utf-8"><main class="ui-v2-home"><div class="ui-v2-home__body"></div></main>
            <button id="start">Enter classroom</button><script src="/classroom.js"></script><script>
            const expectedImages = new Map(); window.displayed = []; window.audioPackets = 0; window.lastAudioAt = 0;
            window.audioPlayed = 0; window.lastPlayableAt = 0;
            if (${!!options.throttleHidden}) {
                // Keep real visibility/network events while making background camera clocks
                // as restrictive as a suspended interval in a silent tab.
                const interval = window.setInterval.bind(window);
                window.skippedCameraTicks = 0;
                window.setInterval = (callback, ms, ...args) => interval(() => {
                    if (ms < 1000 && document.hidden && window.holdHiddenClock) { window.skippedCameraTicks++; return; }
                    callback(...args);
                }, ms);
            }
            window.AudioWorkletNode = class extends AudioWorkletNode {
                constructor(...args) {
                    super(...args);
                    if (args[1] !== 'onebyone-voice') return;
                    const post = this.port.postMessage.bind(this.port);
                    this.port.postMessage = (message, ...rest) => {
                        if (message.type === 'play') { window.audioPlayed++; window.lastPlayableAt = Date.now(); }
                        return post(message, ...rest);
                    };
                }
            };
            window.nativePaints = [];
            if (${!!options.nativeCamera}) {
                const draw = CanvasRenderingContext2D.prototype.drawImage;
                CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
                    const result = draw.call(this, source, ...args);
                    if (this.canvas.hasAttribute('data-lesson-decoded-camera') && !this.canvas.hidden && this.canvas.isConnected) {
                        nativePaints.push({ at: Date.now(), width: this.canvas.width, frame: source.timestamp });
                    }
                    return result;
                };
            }
            window.deviceTracks = [];
            window.screenCaptureTracks = []; window.audioArrivals = []; window.playedAudio = []; window.sharpArrivals = [];
            if (${!!options.complexScreen}) {
                const postMessage = MessagePort.prototype.postMessage;
                MessagePort.prototype.postMessage = function(message, ...args) {
                    if (message?.type === 'play' && message.bytes && audioArrivals.length)
                        playedAudio.push({ seq: audioArrivals.at(-1).seq, at: Date.now() });
                    return postMessage.call(this, message, ...args);
                };
            }
            if (${!!options.complexScreen}) navigator.mediaDevices.getDisplayMedia = async () => {
                const canvas = document.createElement('canvas'); canvas.width = ${options.screenTiles ? 1920 : 1280}; canvas.height = ${options.screenTiles ? 1080 : 720};
                const ctx = canvas.getContext('2d'); const texture = ctx.createImageData(${options.screenModes ? '180, 125' : '680, 500'});
                let seed = 91;
                for (let i = 0; i < texture.data.length; i += 4) {
                    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                    texture.data[i] = seed >>> 24; texture.data[i + 1] = (seed >>> 16) & 255;
                    texture.data[i + 2] = (seed >>> 8) & 255; texture.data[i + 3] = 255;
                }
                let codeBackground; let sceneTick = 0; let nextPaint = performance.now(); window.sourcePaints = [];
                const fps = ${options.screenModes ? 30 : 8};
                const stream = canvas.captureStream(fps); const track = stream.getVideoTracks()[0];
                const originalSettings = track.getSettings.bind(track);
                track.getSettings = () => ({ ...originalSettings(), displaySurface: 'monitor' });
                screenCaptureTracks.push(track);
                function paint() {
                    if (track.readyState === 'ended') return;
                    if (${!!options.screenTiles}) {
                        window.detailSource = canvas;
                        if (codeBackground) ctx.drawImage(codeBackground, 0, 0);
                        else {
                            ctx.fillStyle = '#f8f9fa'; ctx.fillRect(0, 0, canvas.width, canvas.height);
                            ctx.font = '14px monospace';
                            const lines = ['def move_player(x, y):', '    if x >= 19 and y < 8:', '        return (x - 1, y + 3)',
                                '    return (x, y)', 'print(move_player(24, 7))', '# 将星星的分数增加一分，观察学员的代码'];
                            for (let col = 0; col < 3; col++) for (let n = 0; n < 52; n++) {
                                ctx.fillStyle = ['#21384c', '#335184', '#613c5a'][n % 3];
                                ctx.fillText((n + 1) + '  ' + lines[n % lines.length], 24 + col * 640, 29 + n * 20);
                            }
                            codeBackground = document.createElement('canvas'); codeBackground.width = canvas.width; codeBackground.height = canvas.height;
                            codeBackground.getContext('2d').drawImage(canvas, 0, 0); window.codeReference = codeBackground;
                        }
                        if (window.darkEditor && codeBackground) {
                            if (!window.otherFile) {
                                const file = document.createElement('canvas'); file.width=1920; file.height=1080;
                                const theme = file.getContext('2d'); theme.drawImage(codeBackground, 0, 0);
                                theme.globalCompositeOperation='difference'; theme.fillStyle='white'; theme.fillRect(0,0,1920,1080);
                                window.otherFile = file;
                            }
                            ctx.drawImage(window.otherFile, 0, 0);
                        }
                        if (window.scrollLesson && codeBackground) {
                            // A pinned editor title stays unchanged while a full page of small
                            // type moves. Short reading pauses and switching files exercise
                            // the transitions between motion video and the sharp still image.
                            const elapsed = Date.now() - scrollLesson.start;
                            const cycle = Math.floor(elapsed / 4800);
                            const scroll = Math.min(3000, elapsed % 4800);
                            const pos = Math.floor(scroll / (1000 / 30)) * 7 % 800;
                            ctx.save();
                            ctx.beginPath(); ctx.rect(0, 80, 1920, 1000); ctx.clip();
                            ctx.drawImage(codeBackground, cycle % 2 ? 28 : 0, -pos);
                            ctx.drawImage(codeBackground, cycle % 2 ? 28 : 0, 1080 - pos);
                            ctx.restore();
                        }
                        // A changing line lets the test distinguish a current, fully
                        // decoded frame from a previous high-quality screen.
                        if (${!!options.screenVp8} && !window.holdScreenStill && !window.scrollLesson) {
                            if (window.broadMotion) { ctx.fillStyle = Math.floor(Date.now() / 100) % 2 ? '#caeef0' : '#f4cdb0'; ctx.fillRect(10, 650, 1880, 350); }
                            ctx.fillStyle = '#216696'; ctx.fillRect(60 + sceneTick++ * 9 % 1280, 850, 100, 78);
                        }
                        ctx.fillStyle = window.detailMark || '#cc2020'; ctx.fillRect(600, 540, 30, 30);
                        ctx.fillStyle = '#21384c'; ctx.fillText(window.detailMark === '#159624' ? 'score = 42' : 'score = 12', 634, 559);
                        if (${!!options.screenVp8}) sourcePaints.push(Date.now());
                        nextPaint = Math.max(nextPaint + 1000 / fps, performance.now());
                        setTimeout(paint, nextPaint - performance.now()); return;
                    }
                    ctx.fillStyle = '#f1f5f9'; ctx.fillRect(0, 0, 1280, 720);
                    if (${!options.screenModes || !!options.texturedDesktop}) ctx.putImageData(texture, 0, 40);
                    else {
                        ctx.fillStyle = '#e5ecf2'; ctx.fillRect(16, 62, 710, 470);
                        ctx.fillStyle = '#233a51'; ctx.font = '22px monospace';
                        ['score = 0', 'for star in stars:', '    if player.touches(star):', '        score += 1', 'print(score)']
                            .forEach((line, row) => ctx.fillText(line, 42, 115 + 43 * row));
                    }
                    if (${!!options.screenModes}) {
                        ctx.fillStyle = '#2e8192'; ctx.fillRect(210 + Math.floor(Date.now() / 33) % 500, 300, 82, 82);
                    }
                    ctx.fillStyle = '#172554'; ctx.font = '18px monospace';
                    if (${options.screenModes && !options.texturedDesktop ? 'true' : 'false'}) {
                        ctx.fillText('Output', 795, 95);
                        ctx.fillText('Score: ' + (Math.floor(Date.now() / 400) % 100), 795, 134);
                    } else {
                        for (let i = 0; i < 26; i++) ctx.fillText('line ' + i + '   print(score)', 795, 50 + i * 24);
                    }
                    ctx.fillText('Shared lesson screen ' + Date.now(), 10, 27);
                    setTimeout(paint, 1000 / fps);
                }
                paint(); return stream;
            };
            window.lifecycle = [];
            for (const event of ['freeze', 'resume', 'visibilitychange']) {
                document.addEventListener(event, () => lifecycle.push(event + '/' + document.visibilityState));
            }
            const getDevices = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async constraints => {
                let stream;
                if (${!!options.texturedCamera} && constraints.video) {
                    const landscape = new Image(); landscape.src = '/camera-scene.jpg'; await landscape.decode();
                    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 540;
                    const ctx = canvas.getContext('2d'); let tick = 0;
                    const cadence = constraints.video?.frameRate?.ideal || 25;
                    stream = canvas.captureStream(cadence); const track = stream.getVideoTracks()[0];
                    const paint = () => {
                        if (track.readyState === 'ended') return;
                        if (!window.stillCamera) tick++;
                        ctx.drawImage(landscape, 0, 0, canvas.width, canvas.height);
                        ctx.fillStyle = '#253b70'; ctx.fillRect((tick * 7) % 810, 240, 64, 90);
                        setTimeout(paint, 1000 / cadence);
                    };
                    paint();
                } else stream = await getDevices(constraints);
                deviceTracks.push(...stream.getTracks()); return stream;
            };
            if (!${!!options.desktopTeacher && uid === 2}) Object.defineProperty(window, 'documentPictureInPicture', { value: undefined });
            document.querySelector('#start').onclick = () => {
                if (${!!options.webkitUid}) {
                    // Exercise each engine's actual canvas/video and Web Audio graphs
                    // without opening the test machine's physical camera or microphone.
                    Object.defineProperty(navigator, 'permissions', { value: {
                        query: async () => Object.assign(new EventTarget(), { state: 'granted' }),
                    } });
                    const tone = new AudioContext(); void tone.resume();
                    const oscillator = tone.createOscillator(); const mic = tone.createMediaStreamDestination();
                    oscillator.connect(mic); oscillator.start();
                    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
                    const ctx = canvas.getContext('2d');
                    const paint = () => { ctx.fillStyle = '#064e3b'; ctx.fillRect(0, 0, 320, 180);
                        ctx.fillStyle = 'white'; ctx.fillText(String(Date.now()), 15, 32); };
                    paint(); setInterval(paint, 100);
                    navigator.mediaDevices.getUserMedia = async constraints => {
                        const stream = constraints.audio ? mic.stream.clone() : canvas.captureStream(10);
                        deviceTracks.push(...stream.getTracks()); return stream;
                    };
                }
                Lesson.installLesson({ enabled: true, uid: ${uid}, canTeach: ${uid === 2}, apiUrl: '${apiUrl}', socketUrl: '${socketUrl}' }, {
                    socketFactory(url) {
                        const socket = new WebSocket(url);
                        socket.addEventListener('message', event => {
                            const m = JSON.parse(event.data);
                            if (${!!options.screenSharp} && m.type === 'screen' && m.sharp) sharpArrivals.push({at:Date.now(),seq:m.seq,ticket:m.ticket,x:m.tile?.x,y:m.tile?.y});
                            if (m.type === 'video') {
                                expectedImages.set(m.data, m.seq);
                                if (expectedImages.size > 96) expectedImages.delete(expectedImages.keys().next().value);
                            }
                            if (m.type === 'audio') {
                                audioPackets++; window.lastAudioAt = Date.now();
                                if (${!!options.complexScreen}) audioArrivals.push({ seq: m.seq, at: lastAudioAt });
                            }
                        });
                        return socket;
                    }
                });
                const remote = document.querySelector('[data-lesson-remote-video]');
                remote.addEventListener('load', () => {
                    const seq = expectedImages.get(remote.currentSrc);
                    queueMicrotask(() => {
                        if (!remote.hidden && seq !== undefined) displayed.push({ seq, at: Date.now(), width: remote.naturalWidth });
                    });
                }, true);
            };
        </script>`);
    });
    const sockets = new WebSocketServer({ server: httpServer });
    const peers = new Map(); const timers = new Set(); const frames = new Map();
    let serial = 0; let nextArrival = 0; const cameraArrival = new Map(); const deliveries = new Map();
    const link = { bytesPerMs: 0, pauseCamera: false, blocked: null, maxBacklogMs: 0, audioSent: { 2: 0, 5: 0 },
        nativeSamples: [], forcedCameraLevel: options.texturedCamera ? 0 : undefined };
    const screenFrames = []; const audioTimes = new Map();
    const send = (peer, packet) => { if (peer?.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(packet)); };
    function deliverInOrder(uid, peer, packet, at) {
        const queue = deliveries.get(uid) || [];
        const idle = queue.length === 0;
        deliveries.set(uid, queue);
        queue.push({ peer, packet, at });
        function schedule() {
            const timer = setTimeout(() => {
                timers.delete(timer);
                while (queue.length && queue[0].at <= Date.now()) {
                    const head = queue.shift(); send(head.peer, head.packet);
                }
                if (queue.length) schedule();
            }, Math.max(1, queue[0].at - Date.now()));
            timers.add(timer);
        }
        if (idle) schedule();
    }
    sockets.on('connection', (ws, request) => {
        const uid = Number(request.url.split('/')[2]); const otherUid = uid === 2 ? 5 : 2;
        if (unreachable.has(uid)) { ws.terminate(); return; }
        const self = { ws, id: `socket-${++serial}` };
        ws.on('message', raw => {
            const message = JSON.parse(raw); const other = peers.get(otherUid);
            if (options.nativeCamera || options.screenTiles) {
                try { protocol.exports.validateLessonMessage(message); }
                catch { errors.push('Invalid classroom ' + message.type + ' message'); return; }
            }
            if (message.type === 'join') {
                if (room.status !== 'active' || !room[uid === room.teacherUid ? 'teacherJoined' : 'studentJoined']) {
                    send(self, { type: 'error', code: 'ENDED' }); return;
                }
                peers.set(uid, self);
                const capabilities = options.screenModes ? { screenModes: true, screenFlow: true, ...(options.screenTiles && { screenTiles: true }), ...(options.screenVp8 && { screenVp8: true }), ...(options.screenSharp && { screenSharp: true }) } : {};
                send(self, { type: 'ready', ...(options.nativeCamera && { cameraVp8: true }), lesson: room, peerOnline: !!other, peerStreamId: other?.id, cameraFlow: true, screenFlow: true, ...capabilities });
                send(other, { type: 'peer', online: true, streamId: self.id, cameraFlow: true, ...capabilities }); return;
            }
            if (message.type === 'pulse') { send(self, { type: 'pulse' }); return; }
            if (!other || peers.get(uid) !== self) return;
            const packet = { ...message, uid, streamId: self.id };
            if (message.type === 'camera-window' && link.holdCameraWindows) return;
            if (options.screenModes && uid === 2 && message.type === 'screen-view') link.lastScreenView = packet;
            if (options.screenModes && uid === 2 && message.type === 'screen-window') {
                link.screenLevel = packet.level;
                if (options.screenVp8 && packet.repair) link.screenRepairAt = Date.now();
                if (options.screenSharp) (link.screenTickets ||= new Map()).set(packet.seq,{ at:Date.now(), repair:packet.repair });
            }
            if (message.type === 'camera-window' && link.forcedCameraLevel !== undefined) packet.level = link.forcedCameraLevel;
            if (message.type === 'audio') {
                link.audioSent[uid]++;
                if (uid === 5 && link.pauseAudio) { link.blockedAudio = packet; return; }
            }
            if (uid === 5 && options.complexScreen) {
                if (message.type === 'audio') audioTimes.set(message.seq, Date.now());
                if (message.type === 'screen') {
                    screenFrames.push({ at: Date.now(), bytes: raw.length, ticket: message.ticket, tile: message.tile, codec: message.codec, key: message.key, sharp: message.sharp, mime:message.sharp ? message.data.slice(11,message.data.indexOf(';')) : undefined });
                    link.lastScreen = packet;
                    if (link.dropScreenPatch && message.tile?.base !== undefined) { link.dropScreenPatch = false; return; }
                    if (message.codec && link.dropScreenDeltas && !message.key) {
                        link.dropScreenDeltas--; link.lastScreenDrop = Date.now(); return;
                    }
                }
            }
            if (uid === 5 && message.type === 'video') {
                frames.set(message.seq, Date.now());
                if (options.screenTiles) (link.screenCameraTraffic ||= []).push({ at: Date.now(), bytes: raw.length });
                if (link.pauseCamera) { link.blocked = packet; return; }
            }
            if (options.nativeCamera && (packet.type === 'video' || packet.type === 'camera-window')) {
                link.nativeSamples.push({ at: Date.now(), uid, type: packet.type, codec: packet.codec, key: packet.key, bytes: raw.length, level: packet.level });
            }
            if (options.nativeCamera && link.bytesPerMs) {
                if (link.cameraDrops && packet.type === 'video' && packet.codec === 'vp8' && uid === 5 && !(link.cameraDrops === 3 && packet.key)) {
                    link.cameraDrops--; link.droppedCamera = { frame: packet.frame, at: Date.now() }; return;
                }
                const arrival = Math.max(Date.now(), cameraArrival.get(uid) || 0) + raw.length / link.bytesPerMs;
                cameraArrival.set(uid, arrival);
                // A retransmission delays all following traffic on this ordered
                // connection; the queued frames arrive together when it clears.
                const jitter = link.jitterSince && (Date.now() - link.jitterSince) % 1000 < 60 ? 115 : 0;
                deliverInOrder(uid, other, packet, Math.ceil(arrival + 75 + jitter));
                return;
            }
            if (uid !== 5 || !link.bytesPerMs) { send(other, packet); return; }
            // Serialize audio, camera and controls through one ordered downlink.
            nextArrival = Math.max(nextArrival, Date.now()) + raw.length / link.bytesPerMs;
            const delay = Math.max(0, nextArrival - Date.now()) + 35;
            link.maxBacklogMs = Math.max(link.maxBacklogMs, delay);
            const timer = setTimeout(() => { timers.delete(timer); send(other, packet); }, delay);
            timers.add(timer);
        });
        ws.on('close', () => {
            if (peers.get(uid) !== self) return;
            peers.delete(uid); send(peers.get(otherUid), { type: 'peer', online: false, streamId: self.id });
        });
    });
    let browser; let browserServer; let safariEngine;
    t.after(async () => {
        await browser?.close();
        await safariEngine?.close();
        await browserServer?.close();
        for (const timer of timers) clearTimeout(timer);
        for (const peer of peers.values()) peer.ws.terminate();
        await new Promise(resolve => sockets.close(resolve));
        await new Promise(resolve => httpServer.close(resolve));
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const launch = { executablePath, headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] };
    if (options.nativeTabs) {
        // Playwright normally forces every test tab into the foreground. Connect to
        // Chrome's default context without that override to get real hide/freeze events.
        browserServer = await chromium.launchServer({ ...launch, args: [...launch.args, '--headless=new', '--remote-debugging-port=0'] });
        const profile = browserServer.process().spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
        const [port] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
    } else browser = await chromium.launch(launch);
    const tabs = options.nativeTabs ? browser.contexts()[0] : browser;
    if (options.webkitUid) safariEngine = await webkit.launch();
    const learner = await (options.webkitUid === 5 ? safariEngine : tabs).newPage();
    const teacher = await (options.webkitUid === 2 ? safariEngine : tabs).newPage();
    const errors = [];
    for (const [page, uid] of [[teacher, 2], [learner, 5]]) {
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${httpServer.address().port}/class/${uid}`);
        if (options.nativeTabs) await page.bringToFront();
        await page.locator('#start').click();
    }
    if (safariEngine) {
        // On Mac the first automatic attempt to play sound may need a user gesture.
        const page = options.webkitUid === 5 ? learner : teacher;
        await page.waitForFunction(() => audioPlayed || !document.querySelector('[data-lesson-resume-sound]').hidden
            || !document.querySelector('[data-lesson-device-retry]').hidden);
        for (const control of ['[data-lesson-resume-sound]', '[data-lesson-device-retry]']) {
            const button = page.locator(control);
            if (await button.isVisible()) {
                try { await button.click({ timeout: 1500 }); }
                catch (error) { if (await button.isVisible()) throw error; } // Playback may resume and remove the action first.
            }
        }
    }
    if (options.texturedCamera || options.nativeCamera) await teacher.waitForFunction(() => audioPackets > 0);
    else await teacher.waitForFunction(() => displayed.length >= 5 && audioPackets > 0, null, { polling: 50 });
    return { teacher, learner, peers, link, frames, screenFrames, audioTimes, errors, room, actions, unreachable,
        deliver: packet => send(peers.get(2), packet) };
}

if (process.env.LESSON_MAC_BROWSERS === '1') {
    for (const [uid, role] of [[2, 'teacher'], [5, 'learner']]) it(`macOS WebKit ${role} and Chrome exchange camera and speech after reconnect`, async t => {
        const { teacher, learner, peers, errors } = await fixture(t, { webkitUid: uid });
        const bothPlaying = since => Promise.all([teacher, learner].map(page => page.waitForFunction(at =>
            displayed.some(frame => frame.at > at) && lastPlayableAt > at, since, { timeout: 13000 })));
        await bothPlaying(0);
        const oldId = peers.get(uid).id;
        const before = Date.now();
        peers.get(uid).ws.terminate();
        const mac = uid === 2 ? teacher : learner;
        await mac.waitForFunction(() => document.querySelector('[data-lesson-remote-video]').hidden);
        await bothPlaying(before);
        assert.notEqual(peers.get(uid)?.id, oldId);
        for (const page of [teacher, learner]) {
            assert.equal(await page.evaluate(() => deviceTracks.filter(track => track.readyState === 'live').length), 2);
        }
        assert.deepEqual(errors, []);
    });
}

it('recovers both participants three times across real background/frozen tabs, then releases devices on offline leave and end', async t => {
    const { teacher, learner, peers, room, actions, errors, unreachable } = await fixture(t, { nativeTabs: true, complexScreen: true });
    const pages = [teacher, learner]; const context = teacher.context();
    const eventually = { polling: 50, timeout: 12000 };
    const cut = async () => {
        await context.setOffline(true);
        for (const peer of peers.values()) peer.ws.terminate();
        await Promise.all(pages.map(page => page.waitForFunction(() =>
            !navigator.onLine && document.querySelector('[data-lesson-remote-video]').hidden, null, eventually)));
    };
    const freshConversation = time => Promise.all(pages.map(page => page.waitForFunction(start =>
        lastAudioAt > start && lastPlayableAt > start && displayed.some(frame => frame.at > start), time, eventually)));
    const allReleased = page => page.waitForFunction(() => deviceTracks.length >= 2
        && [...deviceTracks, ...(window.screenCaptureTracks || [])].every(track => track.readyState === 'ended'), null, eventually);
    const stop = async page => {
        await page.bringToFront();
        await page.locator('[data-lesson-media-leave]').click();
        await page.locator('[data-lesson-exit-confirm]').click();
        await allReleased(page);
    };
    await freshConversation(Date.now());
    for (const page of pages) await page.evaluate(() => { window.originalTracks = [...deviceTracks]; });
    for (let round = 0; round < 3; round++) {
        const background = pages[round % 2]; const foreground = pages[1 - round % 2];
        await background.bringToFront(); await foreground.bringToFront();
        await background.waitForFunction(() => document.hidden, null, eventually);
        const previous = [peers.get(2).id, peers.get(5).id];
        await cut();
        const session = await context.newCDPSession(background);
        await session.send('Page.enable');
        await session.send('Page.setWebLifecycleState', { state: 'frozen' });
        await wait(200);
        const restart = Date.now();
        await context.setOffline(false);
        await session.send('Page.setWebLifecycleState', { state: 'active' });
        await background.bringToFront(); await session.detach();
        await freshConversation(restart);
        assert.notEqual(peers.get(2).id, previous[0]); assert.notEqual(peers.get(5).id, previous[1]);
        for (const page of pages) {
            assert(await page.evaluate(() => originalTracks.length === 2 && deviceTracks.length === 2
                && originalTracks.every(track => track.readyState === 'live' && deviceTracks.includes(track))),
            'the accepted camera and microphone survive each transport renewal');
        }
        assert(await background.evaluate(() => lifecycle.includes('visibilitychange/hidden') && !document.hidden));
        t.diagnostic(`round ${round + 1} recovered both camera and microphone directions in ${Date.now() - restart} ms`);
    }
    const events = (await Promise.all(pages.map(page => page.evaluate(() => [...lifecycle])))).flat();
    assert(events.includes('freeze/hidden') && events.some(event => event.startsWith('resume/')), events.join(', '));
    await teacher.bringToFront();
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.bringToFront();
    await learner.locator('[data-lesson-screen-share]').click();
    await learner.locator('[data-permission-continue]').click();
    assert(await learner.evaluate(() => screenCaptureTracks.length === 1 && screenCaptureTracks[0].readyState === 'live'));
    await teacher.waitForFunction(start => document.hidden && lastPlayableAt > start, Date.now(), eventually);
    // Chromium can defer image decoding in a background tab. Check a newly
    // decoded desktop when the teacher is actually looking at the lesson again.
    await teacher.bringToFront();
    await teacher.evaluate(() => { window.previousScreen = document.querySelector('[data-lesson-remote-screen]'); });
    await teacher.waitForFunction(() => {
        const screen = document.querySelector('[data-lesson-remote-screen]');
        return !document.hidden && screen !== previousScreen && !screen.hidden && screen.naturalWidth > 0;
    }, null, eventually);
    await learner.bringToFront();
    await cut();
    await teacher.waitForFunction(() => {
        const screen = document.querySelector('[data-lesson-remote-screen]');
        return document.hidden && screen.hidden && !screen.hasAttribute('src');
    }, null, eventually);
    await stop(learner);
    await learner.waitForFunction(() => JSON.parse(localStorage.getItem('onebyone.lesson.recovery:5') || '{}').pending === 'leave', null, eventually);
    await context.setOffline(false);
    await learner.waitForFunction(() => !localStorage.getItem('onebyone.lesson.recovery:5'), null, eventually);
    assert.equal(room.studentJoined, false);
    assert.equal(actions.filter(item => item.operation === 'leave' && item.uid === 5).length, 1);
    assert.equal(peers.has(5), false);
    await allReleased(learner);
    await learner.locator('[data-lesson-home] [data-lesson-join]').click();
    await learner.locator('[data-permission-continue]').click();
    await learner.waitForFunction(() => deviceTracks.filter(track => track.readyState === 'live').length === 2
        && screenCaptureTracks.length === 2 && screenCaptureTracks[1].readyState === 'live', null, eventually);
    assert(await learner.evaluate(() => originalTracks.every(track => track.readyState === 'ended') && screenCaptureTracks[0].readyState === 'ended'));
    assert.equal(actions.filter(item => item.operation === 'join' && item.uid === 5).length, 1);
    await teacher.bringToFront();
    if (await teacher.locator('[data-lesson-screen-toggle]').getAttribute('aria-pressed') === 'true') {
        await teacher.locator('[data-lesson-screen-toggle]').click();
    }
    await freshConversation(Date.now());
    await cut(); await stop(teacher);
    await teacher.waitForFunction(() => JSON.parse(localStorage.getItem('onebyone.lesson.recovery:2') || '{}').pending === 'end', null, eventually);
    unreachable.add(5); // The learner cannot receive the end notification or query the room yet.
    await context.setOffline(false);
    await teacher.waitForFunction(() => !localStorage.getItem('onebyone.lesson.recovery:2'), null, eventually);
    assert.equal(room.status, 'ended');
    assert.equal(actions.filter(item => item.operation === 'end' && item.uid === 2).length, 1);
    assert(!peers.has(5));
    unreachable.delete(5);
    await learner.bringToFront();
    await Promise.all(pages.map(allReleased));
    await teacher.bringToFront();
    await wait(1100);
    assert.equal(peers.size, 0);
    for (const page of pages) {
        assert(await page.evaluate(() => document.querySelector('[data-lesson-media]').hidden && deviceTracks.every(track => track.readyState === 'ended')));
    }
    assert.deepEqual(errors, []);
});

it('bounds decoded camera delay on a 768 kbps link, expires held frames and resumes after reconnect', async t => {
    const { teacher, learner, peers, link, frames, errors, deliver } = await fixture(t);
    const [initial, learnerAudioBefore] = await Promise.all([
        teacher.evaluate(() => ({ at: Date.now(), audio: audioPackets })), learner.evaluate(() => audioPackets),
    ]);
    const audioBefore = { ...link.audioSent };
    link.bytesPerMs = 96;
    const durationMs = Math.max(15000, Number(process.env.LESSON_CAMERA_SLOW_MS) || 15000);
    await wait(durationMs);
    const slow = await teacher.evaluate(({ start, duration }) => ({
        first: displayed.filter(frame => frame.at >= start && frame.at < start + 10000),
        frames: displayed.filter(frame => frame.at >= start + duration - 10000), audio: audioPackets,
    }), { start: initial.at, duration: durationMs });
    const learnerAudioAfter = await learner.evaluate(() => audioPackets);
    assert(slow.frames.length >= 12, `slow link displayed only ${slow.frames.length} frames in its final ten seconds`);
    const frameAges = sample => sample.map(frame => frame.at - frames.get(frame.seq)).sort((a, b) => a - b);
    const ages = frameAges(slow.frames);
    const firstAges = frameAges(slow.first);
    const p95 = ages[Math.floor(ages.length * .95)];
    t.diagnostic(`768 kbps over ${durationMs / 1000} s: first 10 s p95 ${firstAges[Math.floor(firstAges.length * .95)]} ms; final 10 s ${slow.frames.length} decoded frames, p95 ${p95} ms, max ${ages.at(-1)} ms; peak queue ${Math.round(link.maxBacklogMs)} ms`);
    t.diagnostic(`Audio received/sent: learner to teacher ${slow.audio - initial.audio}/${link.audioSent[5] - audioBefore[5]}, teacher to learner ${learnerAudioAfter - learnerAudioBefore}/${link.audioSent[2] - audioBefore[2]}`);
    assert(p95 < 1000, 'a frame delayed by the network cannot restart its lifetime on arrival');
    for (const [uid, received] of [[5, slow.audio - initial.audio], [2, learnerAudioAfter - learnerAudioBefore]]) {
        const sent = link.audioSent[uid] - audioBefore[uid];
        assert(sent > 30 && received >= sent * .85, 'both microphones keep delivering during camera congestion');
    }
    link.bytesPerMs = 0; link.pauseCamera = true;
    await wait(450); const expired = link.blocked; assert(Number.isSafeInteger(expired?.ticket));
    await wait(1800); deliver(expired); await wait(200);
    assert.equal(await teacher.evaluate(seq => displayed.some(frame => frame.seq === seq), expired.seq), false);
    const restart = Date.now(); link.pauseCamera = false;
    await teacher.waitForFunction(time => displayed.some(frame => frame.at > time), restart, { timeout: 4500 });
    const first = await teacher.evaluate(time => displayed.find(frame => frame.at > time), restart);
    assert(first.at - frames.get(first.seq) < 900);
    link.pauseAudio = true;
    await wait(150); const oldVoice = link.blockedAudio;
    assert(Number.isSafeInteger(oldVoice?.ticket), 'negotiated microphone packets carry the listener timestamp ticket');
    await wait(3000);
    const beforeOldVoice = await teacher.evaluate(() => ({ received: audioPackets, played: audioPlayed }));
    deliver(oldVoice);
    await teacher.waitForFunction(count => audioPackets > count, beforeOldVoice.received);
    assert.equal(await teacher.evaluate(() => audioPlayed), beforeOldVoice.played, 'a three-second-old sample never enters the real audio worklet');
    link.pauseAudio = false;
    await teacher.waitForFunction(count => audioPlayed > count, beforeOldVoice.played);
    const previousPeer = peers.get(5); previousPeer.ws.terminate();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-video]').hidden);
    const rejoin = Date.now();
    await teacher.waitForFunction(time => displayed.some(frame => frame.at > time), rejoin, { timeout: 9000 });
    assert.notEqual(peers.get(5).id, previousPeer.id);
    const recovered = await teacher.evaluate(time => displayed.find(frame => frame.at > time), rejoin);
    await Promise.all([teacher, learner].map(page => page.waitForFunction(time => lastAudioAt > time, rejoin)));
    link.blocked = null; link.pauseCamera = true;
    const deadline = Date.now() + 2000;
    while (!link.blocked && Date.now() < deadline) await wait(20);
    assert(link.blocked, 'new connection has a freshly requested frame');
    const oldOwner = { ...link.blocked, seq: link.blocked.seq + 1000000, streamId: previousPeer.id };
    deliver(oldOwner); await wait(150);
    assert.equal(await teacher.evaluate(seq => displayed.some(frame => frame.seq === seq), oldOwner.seq), false);
    t.diagnostic(`fresh frame after backlog ${first.at - restart} ms; after reconnect ${recovered.at - rejoin} ms`);
    assert.equal(errors.length, 0, errors.join('\n'));
});

it('limits a complex whole-screen stream beside camera and audio on one ordered 768 kbps connection', async t => {
    const { teacher, learner, link, frames, screenFrames, audioTimes, errors, deliver } = await fixture(t, { complexScreen: true });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click();
    await learner.locator('[data-permission-continue]').click();
    await teacher.waitForFunction(() => {
        const screen = document.querySelector('[data-lesson-remote-screen]');
        return !screen.hidden && screen.complete && screen.naturalWidth > 0;
    });
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]').naturalWidth === 1280, undefined, { timeout: 25000 });
    assert(screenFrames.some(frame => frame.bytes >= 32000 && Number.isSafeInteger(frame.ticket)), 'healthy link preserves detail in a complex screenshot');
    link.bytesPerMs = 96; const start = Date.now();
    await wait(14000);
    const observations = await teacher.evaluate(() => ({
        audio: playedAudio, screenVisible: !document.querySelector('[data-lesson-remote-screen]').hidden,
        cameraAlive: !!document.querySelector('[data-lesson-local-video]').srcObject?.active,
    }));
    const since = start + 6500;
    const recent = screenFrames.filter(frame => frame.at >= since);
    const ages = observations.audio.filter(frame => frame.at >= since && audioTimes.has(frame.seq))
        .map(frame => frame.at - audioTimes.get(frame.seq)).sort((a, b) => a - b);
    const p95 = ages[Math.floor(ages.length * .95)];
    const sentAudio = [...audioTimes.values()].filter(at => at >= since && at < Date.now() - 500).length;
    assert(ages.length >= sentAudio * .85 && sentAudio > 90, 'speech continues to reach the teacher');
    assert(p95 < 850, `speech p95 lag was ${p95} ms`);
    assert(recent.length >= 4 && recent.some(frame => frame.bytes < 15000), 'screen adapts to the shared link');
    assert([...frames.values()].filter(at => at >= since).length >= 6, 'camera continues producing fresh frames');
    assert(observations.screenVisible && observations.cameraAlive);
    t.diagnostic(`768 kbps with screen + camera + voice: final ${ages.length} microphone frames, p95 ${p95} ms; screen ${recent.length} packets, median ${recent.map(frame => frame.bytes).sort((a,b) => a-b)[Math.floor(recent.length/2)]} bytes`);
    const held = link.lastScreen;
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]').hidden);
    deliver({ ...held, seq: held.seq + 50 });
    await wait(250);
    assert.equal(await teacher.locator('[data-lesson-remote-screen]').getAttribute('src'), null);
    await learner.locator('[data-lesson-screen-stop]').click();
    assert.equal(await learner.evaluate(() => screenCaptureTracks.at(-1).readyState), 'ended');
    assert(await learner.evaluate(() => document.querySelector('[data-lesson-local-video]').srcObject.active));
    assert.deepEqual(errors, []);
});

for (const desktopTeacher of [false, true]) {
    it(`shows a newly approved learner screen with the teacher tab hidden and real ${desktopTeacher ? 'Document' : 'video'} PiP open`, async t => {
        const { teacher, learner, screenFrames, errors } = await fixture(t, { nativeTabs: true, complexScreen: true, desktopTeacher });
        const until = { polling: 80, timeout: 7000 };
        await teacher.bringToFront();
        const inPip = () => !!(window.documentPictureInPicture?.window || document.pictureInPictureElement);
        if (!await teacher.evaluate(inPip)) await teacher.locator('[data-lesson-desktop]').click();
        await teacher.waitForFunction(inPip, null, until);
        await teacher.evaluate(() => {
            const view = window.documentPictureInPicture?.window;
            const cameraDoc = view?.document || document;
            window.screenImageOwners = [];
            for (const host of [window, ...(view ? [view] : [])]) {
                const proto = host.HTMLImageElement.prototype;
                const src = Object.getOwnPropertyDescriptor(proto, 'src');
                Object.defineProperty(proto, 'src', { ...src, set(url) {
                    if (this.hasAttribute('data-lesson-remote-screen')) screenImageOwners.push(this.ownerDocument === cameraDoc);
                    src.set.call(this, url);
                } });
                if (!view) {
                    const decode = proto.decode;
                    proto.decode = function(...args) {
                        // A hidden Chromium renderer can defer decoding until a foreground paint.
                        if (document.hidden && this.hasAttribute('data-lesson-remote-screen')) return new Promise(() => {});
                        return decode.apply(this, args);
                    };
                }
            }
            cameraDoc.querySelector('[data-lesson-screen-toggle]').click();
        });
        await learner.bringToFront();
        await teacher.waitForFunction(() => document.hidden, null, until);
        await learner.locator('[data-lesson-screen-share]').click();
        await learner.locator('[data-permission-continue]').click();
        try {
            await teacher.waitForFunction(desktop => {
                const view = window.documentPictureInPicture?.window;
                const img = (view?.document || document).querySelector('[data-lesson-remote-screen]');
                if (!document.hidden || img?.hidden || !img.complete || !img.naturalWidth) return false;
                if (desktop) return view && !view.document.hidden;
                const video = document.pictureInPictureElement;
                if (!video || video.videoHeight < 360) return false;
                const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 360;
                const context = canvas.getContext('2d');
                context.drawImage(video, 0, 0, 320, 360);
                return context.getImageData(300, 350, 1, 1).data.slice(0, 3).every(channel => channel > 180);
            }, desktopTeacher, until);
        } catch (error) {
            t.diagnostic(JSON.stringify({ transmitted: screenFrames.length, teacher: await teacher.evaluate(() => {
                const view = window.documentPictureInPicture?.window;
                const doc = view?.document || document; const image = doc.querySelector('[data-lesson-remote-screen]');
                return { hidden: document.hidden, pip: !!view, pipVideo: !!document.pictureInPictureElement,
                    surface: doc.visibilityState, imageHidden: image?.hidden, pixels: image?.naturalWidth,
                    status: doc.querySelector('[data-lesson-screen-status]')?.textContent };
            }) })); throw error;
        }
        assert(screenFrames.some(frame => Number.isSafeInteger(frame.ticket)));
        assert(await teacher.evaluate(() => screenImageOwners.length > 0 && screenImageOwners.every(Boolean)),
            'screen frames load in the document presenting the classroom');
        assert.deepEqual(errors, []);
    });
}

it('renews the camera of a silent hidden participant after stalled requests and returning to the foreground', async t => {
    const { teacher, learner, link, frames, errors } = await fixture(t, { nativeTabs: true, throttleHidden: true });
    for (const page of [teacher, learner]) {
        await page.bringToFront();
        await page.locator('[data-lesson-microphone]').click();
        await page.waitForFunction(() => document.querySelector('[data-lesson-microphone]').dataset.state === 'off');
        await page.evaluate(() => { window.holdHiddenClock = true; });
    }
    await teacher.bringToFront();
    await learner.waitForFunction(() => document.hidden && skippedCameraTicks >= 2, null, { polling: 100 });
    await wait(400);
    const speech = { ...link.audioSent };
    const sampleMs = 6000;
    const begin = Date.now();
    await wait(sampleMs);
    const delivered = await teacher.evaluate(t0 => displayed.filter(frame => frame.at >= t0), begin);
    assert(delivered.length >= 8 && delivered.at(-1).at >= begin + sampleMs - 1200,
        'new peer requests drive new camera captures after the hidden sender lost its clock and microphone');
    // Neither participant sends audio, and the hidden sender has no running
    // capture interval. A gap in viewer requests now stops delivery entirely.
    link.holdCameraWindows = true;
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-video]').hidden, null, { timeout: 6500, polling: 80 });
    const resumed = Date.now();
    link.holdCameraWindows = false;
    await teacher.waitForFunction(at => displayed.some(frame => frame.at > at), resumed, { timeout: 6000, polling: 40 });
    const fresh = await teacher.evaluate(at => displayed.filter(frame => frame.at > at), resumed);
    assert(fresh.some(frame => frames.get(frame.seq) >= resumed), 'the restored image was captured after the next request');
    await learner.bringToFront();
    const foreground = Date.now();
    await learner.waitForFunction(at => !document.hidden && displayed.some(frame => frame.at > at), foreground, { timeout: 6000, polling: 40 });
    const returned = await learner.evaluate(at => displayed.find(frame => frame.at > at), foreground);
    assert(await learner.evaluate(() => lifecycle.includes('visibilitychange/hidden') && lifecycle.includes('visibilitychange/visible')));
    assert.deepEqual(link.audioSent, speech, 'neither camera depended on sending speech');
    t.diagnostic(`muted, hidden source delivered ${delivered.length} images in ${sampleMs} ms with its camera clock withheld; recovered after new request in ${fresh[0].at - resumed} ms; fresh peer picture on returning to the tab in ${returned.at - foreground} ms`);
    assert.deepEqual(errors, []);
});

it('keeps a detailed moving camera visible at the starting budget, through congestion and after recovery', async t => {
    const { teacher, learner, link, frames, errors } = await fixture(t, { texturedCamera: true });
    const summarize = async (label, since, duration) => {
        const displays = await teacher.evaluate(start => displayed.filter(frame => frame.at >= start), since);
        const ages = displays.filter(frame => frames.has(frame.seq)).map(frame => frame.at - frames.get(frame.seq)).sort((a, b) => a - b);
        const widths = displays.map(frame => frame.width).sort((a, b) => a - b);
        const result = { frames: displays.length, fps: displays.length * 1000 / duration, medianWidth: widths[Math.floor(widths.length / 2)] || 0,
            p95: ages.length ? ages[Math.floor(ages.length * .95)] : null };
        t.diagnostic(label + ' ' + JSON.stringify(result)); return result;
    };
    const start = Date.now(); await wait(2400);
    const low = await summarize('forced low level', start, 2400);
    link.forcedCameraLevel = undefined;
    await wait(14000);
    const fast = await summarize('healthy link', Date.now() - 4000, 4000);
    for (const page of [teacher, learner]) {
        await page.waitForFunction(() => {
            const img = document.querySelector('[data-lesson-remote-video]');
            if (img.hidden || !img.complete || !img.naturalWidth) return false;
            const c = document.createElement('canvas'); c.width = 40; c.height = 24;
            const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 40, 24);
            const pixels = ctx.getImageData(0, 0, 40, 24).data; let dark = 255; let bright = 0;
            for (let i = 0; i < pixels.length; i += 4) {
                const value = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3; dark = Math.min(dark, value); bright = Math.max(bright, value);
            }
            return bright - dark > 45;
        }, null, { timeout: 3500, polling: 40 });
    }
    link.bytesPerMs = 96; const startSlowAudio = await teacher.evaluate(() => audioPlayed);
    await wait(14000);
    const slow = await summarize('768 kbps downlink', Date.now() - 6000, 6000);
    const played = await teacher.evaluate(() => audioPlayed); assert(played - startSlowAudio > 210, 'voice continues in congestion');
    link.bytesPerMs = 0;
    await wait(14000);
    const recovered = await summarize('restored link', Date.now() - 4000, 4000);
    await learner.evaluate(() => { window.stillCamera = true; });
    await wait(2600);
    assert(await teacher.evaluate(() => {
        const img = document.querySelector('[data-lesson-remote-video]');
        return !img.hidden && img.complete && img.naturalWidth > 0;
    }), 'successive identical JPEGs keep a static camera visible beyond the stale-frame timeout');
    assert(low.frames >= 5 && low.medianWidth > 0, 'fine texture has a usable opening frame at the lowest budget');
    assert(fast.fps >= 9 && fast.medianWidth >= 480, 'healthy acknowledgements support a detailed camera');
    assert(slow.frames >= 8 && slow.p95 < 900, 'fresh camera frames keep arriving on a constrained link');
    assert(recovered.fps >= 9 && recovered.medianWidth >= 480, 'healthier bandwidth restores image detail and cadence');
    assert.deepEqual(errors, []);
});

const screenPairs = process.env.LESSON_MAC_BROWSERS === '1'
    ? [[undefined, 'Chromium'], [2, 'Mac WebKit teacher'], [5, 'Mac WebKit learner'], [5, 'Mac WebKit learner with image texture', true]]
    : [[undefined, 'Chromium']];
for (const [webkitUid, label, texturedDesktop] of screenPairs) it(`two live browsers decode the learner desktop at preview and detail rates as the teacher drags it out and back (${label})`, async t => {
    const { teacher, learner, link, errors, screenFrames, audioTimes } = await fixture(t, { complexScreen: true, screenModes: true, webkitUid, texturedDesktop });
    const mediaStyle = path.join(__dirname, '../packages/ui-default/components/lesson/media.styl');
    await teacher.addStyleTag({ content: require('stylus').render(fs.readFileSync(mediaStyle, 'utf8'), { filename: mediaStyle }) });
    await teacher.evaluate(() => {
        window.visibleScreenFrames = [];
        const picture = document.querySelector('.lesson-screen-view__picture');
        let previous = '';
        new MutationObserver(() => {
            const image = picture.querySelector('[data-lesson-remote-screen]');
            if (!image || image.hidden || !image.complete || !image.naturalWidth || !image.getClientRects().length) return;
            const camera = document.querySelector('[data-lesson-remote-video]');
            const source = image.currentSrc || image.src;
            visibleScreenFrames.push({ t: Date.now(), w: image.naturalWidth, h: image.naturalHeight, changed: source !== previous,
                camera: !camera.hidden && !!camera.getClientRects().length, cameraWidth: camera.naturalWidth });
            previous = source;
        }).observe(picture, { childList: true });
    });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click();
    await learner.locator('[data-permission-continue]').click();
    async function waitForWidth(width) {
        try { await teacher.waitForFunction(w => visibleScreenFrames.some(f => f.w >= w), width, { timeout: 25000 }); }
        catch (error) {
            t.diagnostic(JSON.stringify({ expected: width, sent: screenFrames.length, level: link.screenLevel, view: link.lastScreenView,
                captured: await learner.evaluate(() => screenCaptureTracks.map(track => ({ state: track.readyState, settings: track.getSettings() }))),
                teacher: await teacher.evaluate(() => ({ dimensions: [...new Set(visibleScreenFrames.map(f => f.w + 'x' + f.h))],
                    displayed: visibleScreenFrames.length, status: document.querySelector('[data-lesson-screen-status]').textContent })) }));
            throw error;
        }
    }
    await waitForWidth(480);
    async function sample(label, ms) {
        const start = await teacher.evaluate(() => ({ t: Date.now(), audio: audioPlayed, video: displayed.length }));
        await wait(ms);
        const result = await teacher.evaluate(({ t, audio, video }) => ({ elapsed: Date.now() - t,
            frames: visibleScreenFrames.filter(f => f.t >= t), audio: audioPlayed - audio, video: displayed.length - video }), start);
        const widths = [...new Set(result.frames.map(f => f.w + 'x' + f.h))];
        const distinct = result.frames.filter(f => f.changed).length;
        const rate = distinct * 1000 / result.elapsed;
        const transmitted = screenFrames.filter(frame => frame.at >= start.t && frame.at < start.t + result.elapsed).length;
        t.diagnostic(`${label}: ${distinct}/${result.frames.length}/${transmitted} fresh/displayed/sent screen frames in ${result.elapsed} ms, ${rate.toFixed(2)} fps, ${widths.join(', ')}, adaptation level ${link.screenLevel}; ${result.video} student camera frames and ${result.audio} audio frames`);
        assert(result.frames.length && result.frames.every(f => f.camera) && result.frames.some(f => f.cameraWidth > 0) && result.video > 5 && result.audio > 20,
            `camera missing beside ${result.frames.filter(f => !f.camera).length} screens; camera ${result.video}, audio ${result.audio}`);
        return { rate, widths };
    }
    async function drag(from, to) {
        await teacher.locator(from).scrollIntoViewIfNeeded();
        const box = await teacher.locator(from).boundingBox();
        await teacher.mouse.move(box.x + box.width * .45, box.y + box.height * .5);
        await teacher.mouse.down(); await teacher.mouse.move(to.x, to.y, { steps: 12 }); await teacher.mouse.up();
    }
    const preview = await sample('docked preview', 5000);
    assert.equal(link.lastScreenView.mode, 'preview');
    assert(preview.widths.includes('480x270') && preview.widths.every(size => ['320x180', '480x270'].includes(size)), JSON.stringify(preview));
    assert(preview.rate >= 1 && preview.rate <= 2.6, JSON.stringify(preview));
    // Individual JPEG nodes are replaced while the pointer is approaching.
    // Hit the same visible pixels using the stable viewport's coordinates.
    await drag('.lesson-screen-view__picture', { x: 400, y: 320 });
    await teacher.locator('[data-lesson-screen-view=expanded]').waitFor({ timeout: 6000 });
    assert.equal(link.lastScreenView.mode, 'detail');
    await waitForWidth(texturedDesktop ? 640 : 1280);
    // Detail can reach 720p one profile before it reaches its highest frame-rate target.
    const reachTop = Date.now() + 9000;
    while (link.screenLevel !== 3 && Date.now() < reachTop) await wait(150);
    assert.equal(link.screenLevel, 3, 'a healthy classroom connection reaches the 30 fps target profile');
    const detail = await sample('detached detail', 6000);
    const clearDetail = texturedDesktop ? detail.widths.some(size => parseInt(size, 10) >= 640) : detail.widths.includes('1280x720');
    assert(detail.rate >= (texturedDesktop ? 12 : 17) && detail.rate <= 31 && clearDetail, JSON.stringify(detail));
    await teacher.locator('[data-lesson-screen-dock]').scrollIntoViewIfNeeded();
    const dock = await teacher.locator('[data-lesson-screen-dock]').boundingBox();
    await drag('[data-lesson-screen-grip]', { x: dock.x + dock.width / 2, y: dock.y + dock.height / 2 });
    await teacher.locator('[data-lesson-screen-view=docked]').waitFor({ timeout: 6000 });
    assert.equal(link.lastScreenView.mode, 'preview');
    await teacher.waitForFunction(() => visibleScreenFrames.at(-1)?.w <= 480);
    const restored = await sample('restored preview', 5000);
    assert(restored.rate >= 1 && restored.rate <= 2.6 && restored.widths.every(size => ['320x180', '480x270'].includes(size)), JSON.stringify(restored));
    if (!webkitUid) {
        await teacher.locator('[data-lesson-screen-float]').click();
        await teacher.waitForFunction(() => visibleScreenFrames.at(-1)?.w >= 960);
        link.bytesPerMs = 96; const slowStart = Date.now();
        await wait(14000);
        const since = slowStart + 6500;
        const audio = await teacher.evaluate(since => playedAudio.filter(f => f.at >= since), since);
        const ages = audio.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)).sort((a, b) => a - b);
        const sent = [...audioTimes.values()].filter(at => at >= since && at < Date.now() - 500).length;
        const p95 = ages[Math.floor(ages.length * .95)];
        t.diagnostic(`detached detail at 768 kbps: ${ages.length} microphone frames played, p95 ${p95} ms`);
        assert(sent > 90 && ages.length >= sent * .85 && p95 < 850, 'a detached screen leaves sufficient capacity for live speech');
    }
    assert(await learner.evaluate(() => screenCaptureTracks.length === 1 && screenCaptureTracks[0].readyState === 'live'));
    assert.deepEqual(errors, []);
});

it('shows near-30-fps detached motion at 1080p, recovers dropped screen deltas, and stops the video stream when docked', async t => {
    const { teacher, learner, link, screenFrames, audioTimes, errors } = await fixture(t, {
        complexScreen: true, screenModes: true, screenTiles: true, screenVp8: true, nativeCamera: true,
    });
    await teacher.evaluate(() => {
        window.screenPaints = [];
        const strip = document.createElement('canvas'); strip.width = 1920; strip.height = 1;
        const probe = strip.getContext('2d', { willReadFrequently: true });
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
            const result = draw.call(this, source, ...args);
            if (this.canvas.hasAttribute('data-lesson-screen-detail') && this.canvas.isConnected && (source instanceof VideoFrame || source instanceof HTMLImageElement)) {
                const width = this.canvas.width, height = this.canvas.height;
                draw.call(probe, this.canvas, 0, Math.round(875 * height / 1080), width, 1, 0, 0, 1920, 1);
                const pixels = probe.getImageData(0, 0, 1920, 1).data;
                let marker = -1;
                for (let x = 30; x < 1550; x += 2) {
                    const i = x * 4;
                    if (pixels[i] < 65 && pixels[i+1] > 79 && pixels[i+2] > 125 && pixels[i+2] - pixels[i] > 85) { marker = x; break; }
                }
                screenPaints.push({ at: Date.now(), width, height, marker, native: source instanceof VideoFrame });
            }
            return result;
        };
    });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click(); await learner.locator('[data-permission-continue]').click();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]')?.naturalWidth);
    assert(!screenFrames.some(f => f.codec));
    await teacher.locator('[data-lesson-screen-float]').click();
    await teacher.waitForFunction(() => screenPaints.some(f => f.width === 1920 && f.height === 1080),
        undefined, { timeout: 25000 });
    const topDeadline = Date.now() + 18000;
    while (link.screenLevel !== 3 && Date.now() < topDeadline) await wait(100);
    assert.equal(link.screenLevel, 3);
    const since = Date.now(); await wait(5000);
    const paints = await teacher.evaluate(since => screenPaints.filter(f => f.at >= since && f.width === 1920), since);
    const distinct = paints.filter((frame, i) => frame.marker >= 0 && frame.marker !== paints[i-1]?.marker);
    const fps = 1000 * distinct.length / (Date.now() - since);
    const sourceFrames = await learner.evaluate(since => sourcePaints.filter(at => at >= since).length, since);
    const packets = screenFrames.filter(f => f.at >= since);
    t.diagnostic('1080p pixel changes ' + fps.toFixed(1) + ' fps; ' + sourceFrames + ' source frames, '
        + packets.length + ' sent, ' + paints.length + ' displayed, ' + distinct.length + ' distinct positions');
    assert(fps >= 25 && fps <= 31, 'actual full-HD moving frames: ' + fps + ' in ' + paints.length + ' paints, ' + distinct.length + ' different marker positions');
    const patchLost = Date.now(); link.dropScreenPatch = true;
    await teacher.waitForFunction(t => screenPaints.some(f => !f.native && f.at >= t + 1000), patchLost, { timeout: 10000 });
    assert(link.screenRepairAt >= patchLost, 'missing relative update requests a fresh screen baseline');
    await learner.evaluate(() => { window.broadMotion = true; });
    await teacher.waitForFunction(() => screenPaints.filter(f => f.native && f.width >= 1280).length >= 30, undefined, { timeout: 20000 });
    const broadStart = Date.now(); await wait(4000);
    const broad = await teacher.evaluate(t => screenPaints.filter(f => f.at >= t && f.native && f.width >= 1280), broadStart);
    const broadFps = broad.filter((f,i) => f.marker >= 0 && f.marker !== broad[i-1]?.marker).length * 1000 / (Date.now()-broadStart);
    assert(broadFps >= 25, 'actual 720p broad-screen motion: ' + broadFps.toFixed(1) + ' in ' + broad.length + ' rendered frames');
    const lostAt = Date.now(); link.dropScreenDeltas = 3;
    await teacher.waitForFunction(since => screenPaints.some(frame => frame.native && frame.at > since + 650), lostAt, { timeout: 4500 });
    assert.equal(link.dropScreenDeltas, 0);
    const firstFresh = await teacher.evaluate(dropped => screenPaints.find(f => f.native && f.at > dropped + 60)?.at, link.lastScreenDrop);
    assert(firstFresh && firstFresh - link.lastScreenDrop < 1800, 'damaged screen sequence recovered with a fresh key');
    const lowStart = Date.now(); link.bytesPerMs = 96;
    await wait(9000);
    const played = await teacher.evaluate(since => playedAudio.filter(f => f.at >= since), lowStart + 4000);
    const ages = played.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)).sort((a,b) => a-b);
    const p95 = ages[Math.floor(ages.length * .95)];
    assert(ages.length > 50 && p95 < 850, 'actual voice on shared 768 kbps path p95=' + p95);
    const last = await teacher.evaluate(() => screenPaints.at(-1));
    assert(Date.now() - last.at < 1600, 'constrained screen keeps showing recent images');
    link.bytesPerMs = 0;
    await learner.evaluate(() => { window.holdScreenStill = true; window.broadMotion = false; window.detailMark = '#159624'; });
    await teacher.waitForFunction(() => {
        const canvas = document.querySelector('[data-lesson-screen-detail]');
        if (canvas?.width !== 1920 || canvas.height !== 1080) return false;
        const pixel = canvas.getContext('2d').getImageData(615,555,1,1).data;
        return pixel[1] > 100 && pixel[0] < 65 && pixel[2] < 65;
    }, undefined, { timeout: 20000 });
    await teacher.locator('[data-lesson-screen-float]').click();
    const dockAt = Date.now();
    await wait(2200);
    assert(!screenFrames.some(f => f.at > dockAt + 350 && f.codec));
    assert(screenFrames.some(f => f.at > dockAt + 350 && !f.codec));
    assert.deepEqual(errors, []);
    t.diagnostic('720p broad motion ' + broadFps.toFixed(1) + ' fps; 3 missing deltas recovered in '
        + (firstFresh - link.lastScreenDrop) + ' ms. At 768 kbps, screen ' + last.width + '×' + last.height
        + ', speech p95 ' + p95 + ' ms. Recovered sharp 1080p code, then docked to preview.');
});

async function waitForSharpScreen(teacher, link, frames, errors) {
    try {
        await teacher.waitForFunction(() => document.querySelector('[data-lesson-screen-detail]')?.width === 1920, undefined, { timeout: 22000 });
    } catch (error) {
        const display = await teacher.evaluate(() => [...document.querySelectorAll('.lesson-screen-view__picture :is(canvas,img)')]
            .map(c => ({ size: c.naturalWidth || c.width, show: !c.hidden })));
        throw new Error('Initial full-resolution frame did not appear: ' + JSON.stringify({
            view: link.lastScreenView, level: link.screenLevel, errors: errors.slice(0, 3), display, first: frames.slice(0, 2),
            last: frames.slice(-2), packets: frames.length, sharp: frames.filter(f => f.sharp).length,
        }), { cause: error });
    }
}

const sharpScreenPairs = process.env.LESSON_MAC_BROWSERS === '1' ? [undefined, 2, 5] : [undefined];
for (const webkitUid of sharpScreenPairs) it(`keeps fine print and live motion visible across repeated scrolls, short reading pauses and file switches (WebKit: ${webkitUid || 'none'})`, async t => {
    const { teacher, learner, link, screenFrames, errors } = await fixture(t, {
        complexScreen: true, screenModes: true, screenTiles: true, screenVp8: true, screenSharp: true, nativeCamera: true, webkitUid,
    });
    await learner.evaluate(() => { window.holdScreenStill = true; });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click(); await learner.locator('[data-permission-continue]').click();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]')?.naturalWidth > 0);
    await teacher.locator('[data-lesson-screen-float]').click();
    await waitForSharpScreen(teacher, link, screenFrames, errors);
    // Read source pixels from the captured editor itself. Its pinned title and
    // the scrolled body must both agree with what the teacher can actually see.
    const reference = await learner.evaluate(() => codeReference.toDataURL());
    const start = Date.now() + 550;
    await learner.evaluate(start => { setTimeout(() => { window.scrollLesson = { start }; }, Math.max(0, start - Date.now())); }, start);
    const sample = await teacher.evaluate(async ({ reference, start }) => {
        // Recognize the code visible in the top-left of the editor directly.
        // The measurement adds no synthetic moving pixels to the scroll.
        const row = document.createElement('canvas'); row.width = 330; row.height = 92;
        const scan = row.getContext('2d', { willReadFrequently: true });
        const signature = (image, x, y, w, h) => {
            scan.drawImage(image, x, y, w, h, 0, 0, 330, 92);
            const pixels = scan.getImageData(0, 0, 330, 92).data;
            const signature = [];
            // Preserve the edge contrast of glyphs. Shrinking the entire area
            // to a tiny thumbnail can alias two different lines to the same row.
            for (let y = 0; y < 92; y += 3) for (let x = (y % 7); x < 330; x += 9) signature.push(pixels[4 * (y * 330 + x) + 1]);
            return signature;
        };
        const title = document.createElement('canvas'); title.width = 370; title.height = 32;
        const text = title.getContext('2d', { willReadFrequently: true });
        const source = new Image(); source.src = reference; await source.decode();
        const sheet = document.createElement('canvas'); sheet.width = 1920; sheet.height = 1080;
        const ink = sheet.getContext('2d', { willReadFrequently: true }); ink.drawImage(source, 0, 0);
        const rate = (image, w, h, x, y, width, height, sourceX, sourceY) => {
            text.drawImage(image, x * w / 1920, y * h / 1080, width * w / 1920, height * h / 1080, 0, 0, width, height);
            const received = text.getImageData(0, 0, width, height).data;
            const expected = ink.getImageData(sourceX, sourceY, width, height).data;
            let count = 0, retained = 0;
            for (let i = 1; i < expected.length; i += 4) if (expected[i] < 130) {
                count++; if (Math.abs(expected[i] - received[i]) < 42) retained++;
            }
            return count >= 40 ? retained / count : 0;
        };
        const visible = () => Array.from(document.querySelectorAll('.lesson-screen-view__picture :is(canvas,img)'))
            .filter(el => !el.hidden && el.getClientRects().length).at(-1);
        await new Promise(r => setTimeout(r, 200));
        const still = visible();
        const steadyTitle = rate(still, still.naturalWidth || still.width, still.naturalHeight || still.height, 23, 16, 370, 15, 23, 16);
        const offsets = Array.from({ length: 91 }, (_, i) => signature(source, 24, 140 + i * 7, 330, 92));
        function scrollOffset(image, w, h, cycle) {
            const probe = signature(image, (24 + (cycle % 2 ? 28 : 0)) * w / 1920, 140 * h / 1080, 330 * w / 1920, 92 * h / 1080);
            let best = Infinity, step = 0;
            for (let i = 0; i < offsets.length; i++) {
                let error = 0; const expected = offsets[i];
                for (let c = 0; c < probe.length; c++) error += Math.abs(probe[c] - expected[c]);
                if (error < best) { best = error; step = i; }
            }
            return { step, correctFile: best / probe.length < 9 };
        }
        const scores = Array.from({ length: 3 }, () => ({ title: [], body: [] }));
        const frames = [];
        const motion = [[], [], []];
        let sharpness = 0, nextTitleCheck = 0;
        while (Date.now() < start + 3 * 4800) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            const now = Date.now(), at = now - start;
            if (at < 0 || at >= 3 * 4800) continue;
            const image = visible();
            const w = image?.naturalWidth || image?.width, h = image?.naturalHeight || image?.height;
            if (!w || !h) { frames.push({ at, w: 0, sharpness: 0 }); continue; }
            const cycle = Math.floor(at / 4800);
            const measure = now >= nextTitleCheck || frames.at(-1)?.w !== w;
            if (measure) {
                sharpness = rate(image, w, h, 23, 16, 370, 15, 23, 16);
                scores[cycle].title.push(sharpness);
                nextTitleCheck = now + 120;
            }
            frames.push({ at, w, sharpness });
            if (at % 4800 < 400 || at % 4800 >= 3000) continue;
            const { step, correctFile } = scrollOffset(image, w, h, cycle);
            if (measure) scores[cycle].body.push(rate(image, w, h, 55 + (cycle % 2 ? 28 : 0), 140, 280, 32, 55, 140 + step * 7));
            const group = motion[cycle];
            if (correctFile && step <= Math.ceil((at % 4800) / (1000 / 30)) + 1 && group.at(-1)?.step !== step) group.push({ at, step });
        }
        const sizes = {};
        let softMs = 0;
        frames.forEach((f, i) => {
            const ms = (frames[i + 1]?.at ?? 14400) - f.at;
            sizes[f.w] = (sizes[f.w] || 0) + ms;
            if (f.sharpness < .80) softMs += ms;
        });
        const fps = motion.map(g => +(g.length / 2.6).toFixed(1));
        const scrolling = motion.map((g, i) => {
            const first = g[0]?.at, last = g.at(-1)?.at;
            return { firstSeenMs: first == null ? null : first - i * 4800,
                subsequentFps: last > first ? +((g.length - 1) * 1000 / (last - first)).toFixed(1) : 0 };
        });
        const gaps = motion.flatMap((g, i) => {
            const times = [4800 * i + 400, ...g.map(f => f.at), 4800 * i + 3000];
            return times.slice(1).map((t, j) => t - times[j]);
        }).sort((a, b) => a - b);
        const quality = scores.map(pair => Object.fromEntries(Object.entries(pair).map(([k, v]) => {
            v.sort((a, b) => a - b); const percentile = p => Math.round(100 * (v[Math.floor(v.length * p)] || 0));
            return [k, { samples: v.length, p10: percentile(.1), median: percentile(.5) }];
        })));
        return {
            sizes, softMs, fps, scrolling, quality, steadyTitle: Math.round(100 * steadyTitle),
            longest: gaps.at(-1), p95: gaps[Math.floor(gaps.length * .95)],
            lowTransitions: frames.filter((f, i) => f.w < 960 && i && frames[i - 1].w >= 960).length,
        };
    }, { reference, start });
    const sourceFps = await learner.evaluate(start => Array.from({ length: 3 }, (_, i) =>
        +(sourcePaints.filter(t => t >= start + i * 4800 + 400 && t < start + i * 4800 + 3000).length / 2.6).toFixed(1)), start);
    t.diagnostic(JSON.stringify({ scrollAndPause: sample, sourceFps }));
    await learner.evaluate(() => { window.scrollLesson = null; window.detailMark = '#159624'; });
    await teacher.waitForFunction(() => {
        const c = document.querySelector('[data-lesson-screen-detail]');
        if (c?.width !== 1920 || c.height !== 1080) return false;
        const [r, g] = c.getContext('2d').getImageData(615, 555, 1, 1).data;
        return g > r + 70;
    });
    const traffic = screenFrames.filter(f => f.at >= start && f.at < start + 14400);
    t.diagnostic(JSON.stringify({
        screenPackets: traffic.length, totalBytes: traffic.reduce((n, f) => n + f.bytes, 0),
        sentScrollFps: [0, 1, 2].map(i => +(traffic.filter(f => f.tile?.scroll
            && f.at >= start + i * 4800 + 400 && f.at < start + i * 4800 + 3000).length / 2.6).toFixed(1)),
        keys: traffic.filter(f => f.key).length, scrolls: traffic.filter(f => f.tile?.scroll).length,
        patches: traffic.filter(f => f.tile?.base !== undefined).length,
        baselines: traffic.filter(f => f.tile && f.tile.base === undefined && f.tile.x === 0 && f.tile.y === 0).length,
        audio: await teacher.evaluate(() => Date.now() - lastPlayableAt), level: link.screenLevel,
    }));
    assert(sample.steadyTitle >= 85, 'sampling starts from previously sharp static text');
    assert(Object.entries(sample.sizes).every(([width, ms]) => Number(width) === 1920 || !ms),
        'a sharp screen retains its native raster on every transition: ' + JSON.stringify(sample.sizes));
    assert(sample.fps.every(f => f >= 18) && sample.longest < 550, 'actual scrolling stays in motion through each file switch: ' + JSON.stringify(sample));
    assert(sample.quality.every(q => q.body.samples >= 8 && q.body.median >= 80), 'moving code should retain its strokes throughout each scroll');
    assert(sample.softMs < 2000, 'the pinned 14px text should retain its strokes while the code beneath it moves: ' + sample.softMs);
    assert.deepEqual(errors, []);
});

it('keeps complete full-resolution files on the teacher screen while alternating bandwidth and docking', async t => {
    const { teacher, learner, link, screenFrames, audioTimes, errors } = await fixture(t, {
        complexScreen: true, screenModes: true, screenTiles: true, screenVp8: true, screenSharp: true, nativeCamera: true,
    });
    await learner.evaluate(() => { window.holdScreenStill = true; });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click();
    await learner.locator('[data-permission-continue]').click();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]')?.naturalWidth);
    await teacher.locator('[data-lesson-screen-float]').click();
    await waitForSharpScreen(teacher, link, screenFrames, errors);
    // Sample the actual top layer. An atomic switch may keep the prior file
    // up while the next one travels, but its four corners must agree and its
    // 14px glyphs must never be replaced by an upscaled miniature.
    await teacher.evaluate(() => {
        const points = [[480, 53], [1170, 166], [1680, 768], [550, 1055]];
        const stamp = document.createElement('canvas'); stamp.width = 4; stamp.height = 1;
        const g = stamp.getContext('2d', { willReadFrequently: true });
        window.fileSamples = [];
        window.sampleFiles = setInterval(() => {
            const c = Array.from(document.querySelectorAll('.lesson-screen-view__picture :is(canvas,img)'))
                .filter(e => !e.hidden && e.getClientRects().length).at(-1);
            const w = c?.naturalWidth || c?.width, h = c?.naturalHeight || c?.height;
            if (!w || !h) { fileSamples.push({ at: Date.now(), w: 0, colors: [] }); return; }
            points.forEach(([x, y], i) => g.drawImage(c, x * w / 1920, y * h / 1080, 1, 1, i, 0, 1, 1));
            const p = g.getImageData(0, 0, 4, 1).data;
            fileSamples.push({ at: Date.now(), w, colors: points.map((_, i) => p[i * 4 + 1] > 128) });
        }, 33);
    });
    const fileTimings = [];
    let since = Date.now();
    for (const [kbps, dark] of [[768, true], [4000, false], [768, true], [8000, false]]) {
        link.bytesPerMs = kbps / 8;
        since = Date.now();
        await learner.evaluate(value => { window.darkEditor = value; }, dark);
        try {
            await teacher.waitForFunction(({ since, dark }) => {
                const s = window.fileSamples.at(-1);
                return s?.at > since && s.w === 1920 && s.colors.every(light => light !== dark);
            }, { since, dark }, { timeout: 25000, polling: 40 });
        } catch (err) {
            const wire = screenFrames.filter(f => f.at >= since);
            const received = await teacher.evaluate(() => ({
                visible: fileSamples.at(-1), audioAge: Date.now() - lastPlayableAt,
                audiblePackets: playedAudio.length, status: document.querySelector('[data-lesson-screen-status]')?.textContent,
            }));
            const session = await teacher.evaluate(since => ({ audio: playedAudio.filter(f => f.at >= since), images: sharpArrivals.filter(f => f.at >= since) }), since);
            const quantiles = values => { values.sort((a, b) => a - b); return [values.length, values[Math.floor(values.length * .50)], values[Math.floor(values.length * .95)], values.at(-1)]; };
            const speech = quantiles(session.audio.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)));
            const tickets = quantiles(session.images.filter(f => link.screenTickets.has(f.ticket)).map(f => f.at - link.screenTickets.get(f.ticket).at));
            const repairs = [...link.screenTickets.values()].filter(f => f.repair && f.at >= since).map(f => f.at - since);
            const windows = Array.from({ length: 5 }, (_, j) => wire.filter(f => f.at >= since + j * 5000 && f.at < since + (j + 1) * 5000));
            t.diagnostic(JSON.stringify({
                kbps, dark, received, errors: errors.slice(0, 3), lastRepair: link.screenRepairAt - since, level: link.screenLevel,
                speech, tickets, repairs, lastReceived: session.images.at(-1), count: windows.map(w => w.length),
                bytes: windows.map(w => w.reduce((n, f) => n + f.bytes, 0)),
                starts: wire.filter(f => f.tile && !f.tile.base && f.tile.x === 0 && f.tile.y === 0).map(f => f.at - since),
                last: wire.slice(-3),
            }));
            throw err;
        }
        const shown = Date.now() - since;
        await wait(300);
        t.diagnostic(kbps + ' kbps completed the whole new 1080p file in ' + shown + ' ms');
        const wire = screenFrames.filter(f => f.at >= since);
        const mimes = wire.reduce((counts, f) => { const kind = f.mime || 'other'; counts[kind] = (counts[kind] || 0) + f.bytes; return counts; }, {});
        const audio = await teacher.evaluate(since => playedAudio.filter(f => f.at >= since), since);
        const ages = audio.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)).sort((a, b) => a - b);
        t.diagnostic(JSON.stringify({ kbps, mimeBytes: mimes, packets: wire.length,
            bases: wire.filter(f => f.tile && !f.tile.base && !f.tile.x && !f.tile.y).length,
            speech: { packets: ages.length, median: ages[Math.floor(ages.length * .5)], p95: ages[Math.floor(ages.length * .95)], max: ages.at(-1) } }));
        fileTimings.push(shown);
    }
    const samples = await teacher.evaluate(() => { clearInterval(sampleFiles); return fileSamples; });
    const mixed = samples.filter(s => s.w !== 1920 || s.colors.some(x => x !== s.colors[0]));
    assert.equal(mixed.length, 0, 'lower resolution or mixed file pixels: ' + JSON.stringify(mixed.slice(0, 5)));
    const audio = await teacher.evaluate(at => ({ play: playedAudio.filter(x => x.at >= at), video: nativePaints.filter(x => x.at >= at).length }), samples[0].at);
    const ages = audio.play.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)).sort((a, b) => a - b);
    const p95 = ages[Math.floor(ages.length * .95)];
    t.diagnostic(samples.length + ' complete frames sampled; ' + ages.length + ' speech packets, p95 ' + p95 + 'ms, ' + audio.video + ' camera frames');
    assert(ages.length >= 25 && p95 < 850 && audio.video > 8);
    const dropped = Date.now();
    link.dropScreenPatch = true;
    await learner.evaluate(() => { window.detailMark = '#159624'; });
    await teacher.waitForFunction(() => {
        const c = document.querySelector('[data-lesson-screen-detail]');
        if (c?.width !== 1920 || c.height !== 1080) return false;
        const [r, g] = c.getContext('2d').getImageData(615, 555, 1, 1).data;
        return g > r + 70;
    }, undefined, { timeout: 20000 });
    assert.equal(link.dropScreenPatch, false, 'the simulated link discarded the incremental update');
    assert(link.screenRepairAt >= dropped, 'a missing high-resolution update requests a new complete revision');
    t.diagnostic('A missing code patch recovered at 1080p in ' + (Date.now() - dropped) + ' ms');
    const originalSize = teacher.locator('[data-lesson-screen-original]');
    await originalSize.click();
    const viewport = teacher.locator('[data-lesson-screen-view=expanded] .lesson-screen-view__picture');
    const full = await viewport.evaluate(picture => {
        const image = picture.querySelector('[data-lesson-screen-detail]');
        picture.scrollLeft = 420; picture.scrollTop = 200;
        const rect = image.getBoundingClientRect();
        return [rect.width, rect.height, picture.scrollLeft, picture.scrollTop];
    });
    assert.deepEqual(full, [1920, 1080, 420, 200], 'the original-size viewer scrolls through the captured desktop at 1:1');
    await originalSize.click();
    assert(await viewport.evaluate(picture => picture.scrollLeft === 0 && picture.scrollTop === 0
        && picture.querySelector('[data-lesson-screen-detail]').getBoundingClientRect().width < 1920));
    const dockAt = Date.now();
    await teacher.locator('[data-lesson-screen-float]').click();
    await teacher.waitForFunction(() => {
        const i = document.querySelector('[data-lesson-screen-view="docked"] [data-lesson-remote-screen]');
        return i && !i.hidden && i.complete && i.naturalWidth > 0 && i.naturalWidth <= 480;
    });
    await wait(2000);
    const docked = screenFrames.filter(f => f.at > dockAt + 400);
    assert(docked.length > 0 && docked.length <= 6 && docked.every(f => !f.sharp && !f.codec && !f.tile), 'docking stops all high-detail traffic');
    assert(fileTimings.every(ms => ms < 14500), 'a full file replacement must progress on a constrained link: ' + fileTimings);
    assert.deepEqual(errors, []);
});

const detailPairs = [[undefined, false], [undefined, true], ...(process.env.LESSON_MAC_BROWSERS === '1' ? [[2, false], [5, false]] : [])];
for (const [webkitUid, nativeCamera] of detailPairs) it(`reads 14 px code in the detached screen and updates it on a constrained shared link (WebKit: ${webkitUid || 'none'}, VP8: ${nativeCamera})`, async t => {
    const { teacher, learner, link, screenFrames, audioTimes, errors } = await fixture(t, { screenModes: true, screenTiles: true, complexScreen: true, webkitUid, nativeCamera });
    await teacher.locator('[data-lesson-screen-toggle]').click();
    await learner.locator('[data-lesson-screen-share]').click(); await learner.locator('[data-permission-continue]').click();
    await teacher.waitForFunction(() => document.querySelector('[data-lesson-remote-screen]')?.naturalWidth > 0);
    await teacher.locator('[data-lesson-screen-float]').click();
    const detail = teacher.locator('.lesson-screen-view__picture canvas');
    async function waitForColor(green, timeout, minWidth = 1280) {
        try {
            await teacher.waitForFunction(({ green, minWidth }) => {
                const c = document.querySelector('.lesson-screen-view__picture canvas');
                if (!c || !c.getClientRects().length || c.width < minWidth) return false;
                const [r,g] = c.getContext('2d').getImageData(Math.floor(615 * c.width / 1920), Math.floor(555 * c.height / 1080), 1, 1).data;
                return green ? g > r + 50 : r > g + 50;
            }, { green, minWidth }, { timeout });
        } catch (e) {
            t.diagnostic(JSON.stringify({ last: link.lastScreenView, level: link.screenLevel, frames: screenFrames.length,
                tiles: screenFrames.filter(f => f.tile).length, lastTile: screenFrames.filter(f => f.tile).at(-1),
                starts: screenFrames.filter(f => f.tile?.x === 0 && f.tile.y === 0).map(f => [f.at - screenFrames[0].at, f.tile.width]),
                lastStrips: screenFrames.slice(-20).map(f => f.tile ? [f.tile.x, f.tile.y] : null),
                maxQueue: link.maxBacklogMs, lastSentMsAgo: Date.now() - screenFrames.at(-1)?.at,
                studentAudioSend: link.audioSent[5], lastAudioMsAgo: await teacher.evaluate(() => Date.now() - lastPlayableAt),
                camera: await teacher.evaluate(() => displayed.length), canvases: await detail.count(), errors }));
            throw e;
        }
    }
    await waitForColor(false, 22000, 1920);
    const sizes = await detail.evaluate(c => [c.width, c.height]); assert.deepEqual(sizes, [1920, 1080]);
    // Compare original glyph strokes to the pixels the teacher actually sees,
    // independently of canvas dimensions or an advertised profile.
    const strip = async (page, selector, region = [23, 16, 370, 15]) => page.evaluate(({ selector, region }) => {
        const canvas = selector ? document.querySelector(selector) : window.detailSource;
        const rgb = canvas.getContext('2d').getImageData(...region).data;
        return Array.from({ length: rgb.length / 4 }, (_, i) => rgb[i * 4 + 1]);
    }, { selector, region });
    const source = await strip(learner, null); const decoded = await strip(teacher, '.lesson-screen-view__picture canvas');
    let ink = 0, missed = 0; source.forEach((pixel, i) => { if (pixel < 130) { ink++; if (Math.abs(pixel - decoded[i]) > 42) missed++; } });
    assert(ink > 80 && missed / ink < .15, 'native-size text strokes survive the transport');
    assert(screenFrames.filter(f => f.tile).every(f => f.bytes < 23000));
    const slow = Date.now(); link.bytesPerMs = 96;
    await learner.evaluate(() => { window.detailMark = '#159624'; });
    await waitForColor(true, 30000);
    const editMs = Date.now() - slow;
    assert(editMs < 3500 && screenFrames.some(f => f.at >= slow && f.tile?.base !== undefined), 'a small edit stays sharp without resending the entire screen');
    const changedSource = await strip(learner, null, [634, 545, 92, 16]);
    const changedView = await strip(teacher, '.lesson-screen-view__picture canvas', [634, 545, 92, 16]);
    const changedInk = changedSource.map((pixel, i) => pixel < 130 ? Math.abs(pixel - changedView[i]) : null).filter(value => value !== null);
    assert(changedInk.length > 30 && changedInk.filter(delta => delta < 42).length / changedInk.length > .85, 'the new assignment is readable in the same committed patch as its marker');
    await wait(3500);
    const played = await teacher.evaluate(at => ({ audio: playedAudio.filter(f => f.at >= at), camera: [...displayed, ...nativePaints].filter(f => f.at >= at).length }), slow + 1000);
    const ages = played.audio.filter(f => audioTimes.has(f.seq)).map(f => f.at - audioTimes.get(f.seq)).sort((a,b) => a-b);
    const p95 = ages[Math.floor(ages.length * .95)];
    const traffic = list => list.filter(f => f.at >= slow && f.at <= slow + 3500).reduce((sum, f) => sum + f.bytes, 0);
    t.diagnostic('First 3.5 s of the bandwidth change (screen / camera bytes): ' + traffic(screenFrames) + ' / ' + traffic(link.screenCameraTraffic || []));
    if (!nativeCamera) assert(traffic(link.screenCameraTraffic) <= 168000, 'JPEG camera packets fit the shared wire budget, including burst and message headers');
    t.diagnostic('Native screen ' + sizes.join('x') + ', retained ' + (ink - missed) + '/' + ink + ' ink pixels; constrained edit ' + editMs + ' ms, p95 speech ' + p95 + ' ms, camera frames ' + played.camera);
    assert(ages.length > 45 && played.camera > 7 && p95 < 850);
    if (nativeCamera) {
        for (const p of [teacher, learner]) assert(await p.evaluate(at =>
            nativePaints.filter(f => f.at >= at).length > 7 && lastPlayableAt > at, slow + 1000));
        assert.deepEqual([...new Set(link.nativeSamples.filter(f => f.codec === 'vp8' && f.type === 'video' && f.at >= slow).map(f => f.uid))].sort(), [2, 5]);
    }
    await teacher.locator('[data-lesson-screen-float]').click();
    await detail.waitFor({ state: 'hidden' }); assert.equal(link.lastScreenView.mode, 'preview');
    if (!nativeCamera) {
        // A newly opened view cannot borrow a previous canvas or patch base.
        link.bytesPerMs = 192;
        await learner.evaluate(() => { window.detailMark = '#cc2020'; });
        const reopen = Date.now(); await teacher.locator('[data-lesson-screen-float]').click();
        await waitForColor(false, 25000);
        t.diagnostic('Completed a cold detailed desktop at 1.54 Mbps in ' + (Date.now() - reopen) + ' ms, width ' + await detail.evaluate(c => c.width));
    }
    assert.deepEqual(errors, []);
});


it('displays both native classroom cameras with screens closed on independent 768 kbps links and recovers the live pictures', async t => {
    const { teacher, learner, peers, link, errors } = await fixture(t, { nativeCamera: true, texturedCamera: true });
    link.forcedCameraLevel = undefined; link.bytesPerMs = 96;
    const pages = [teacher, learner];
    await Promise.all(pages.map(p => p.waitForFunction(() => nativePaints.length > 30 && audioPlayed > 0, null, { timeout: 20000 })));
    await wait(10000);
    const since = Date.now();
    const sampleMs = Math.max(8000, Number(process.env.LESSON_NATIVE_SOAK_MS) || 0);
    await wait(sampleMs);
    const snapshots = await Promise.all(pages.map(page => page.evaluate(({ at, duration }) => ({
            frames: nativePaints.filter(f => f.at > at && f.at <= at + duration), audioAge: Date.now() - lastPlayableAt,
            screens: screenCaptureTracks.length,
        }), { at: since, duration: sampleMs })));
    for (const [i, stats] of snapshots.entries()) {
        const gaps = stats.frames.slice(1).map((frame, j) => frame.at - stats.frames[j].at).sort((a,b) => a-b);
        const widths = stats.frames.map(f => f.width).sort((a,b) => a-b);
        const sent = link.nativeSamples.filter(f => f.at >= since && f.uid === (i ? 2 : 5) && f.type === 'video');
        const ctl = link.nativeSamples.filter(f => f.at >= since && f.uid === (i ? 5 : 2) && f.type === 'camera-window');
        t.diagnostic(JSON.stringify({ native: sent.filter(f => f.codec).length, jpeg: sent.filter(f => !f.codec).length, keys: sent.filter(f => f.key).length,
            keyRequests: ctl.filter(f=>f.key).length, keyBytes: sent.filter(f=>f.key).map(f=>f.bytes), levels: [...new Set(ctl.map(f=>f.level))], cameraKbps: Math.round(sent.reduce((n,f)=>n+f.bytes,0)*8/sampleMs) }));
        const fps = stats.frames.length * 1000 / sampleMs; const p95 = gaps[Math.floor(gaps.length * .95)];
        t.diagnostic((i ? 'Learner' : 'Teacher') + ' displayed ' + fps + ' fps, p95 frame interval ' + p95 + 'ms, max gap ' + gaps.at(-1) +
            'ms, gaps over 500ms ' + gaps.filter(g => g > 500).length + ', median width ' + widths[Math.floor(widths.length/2)]);
        assert(fps >= 17 && p95 < 180, 'camera stays visibly fluid while speech shares the capped connection');
        if (sampleMs >= 60000) {
            assert(gaps.at(-1) < 900 && gaps.filter(gap => gap > 500).length <= Math.floor(sampleMs / 60000),
                'occasional latency spikes must not trigger repeated visible freezes over a minute-long call');
        }
        t.diagnostic(`Last audio playback at camera sample end: ${stats.audioAge} ms ago, open screens: ${stats.screens}`);
        assert(stats.audioAge < 1200, 'fresh classroom speech is still playing when the receiver is sampled');
        assert.equal(stats.screens, 0);
    }
    link.jitterSince = Date.now();
    await wait(4200);
    for (const page of pages) {
        const samples = await page.evaluate(at => nativePaints.filter(f => f.at >= at), link.jitterSince);
        const gaps = samples.slice(1).map((frame, index) => frame.at - samples[index].at);
        t.diagnostic(`115 ms periodic jitter: ${samples.length} decoded paints, longest interval ${Math.max(...gaps)} ms`);
        assert(samples.length > 50 && Math.max(...gaps) < 650, 'both camera feeds keep advancing across ordered bursts');
    }
    link.cameraDrops = 3;
    const dropBy = Date.now() + 2000;
    while (link.cameraDrops && Date.now() < dropBy) await wait(15);
    assert.equal(link.cameraDrops, 0);
    const lastDropped = link.droppedCamera;
    await teacher.waitForFunction(frame => nativePaints.some(f => f.frame > frame), lastDropped.frame, { timeout: 1800, polling: 25 });
    const recovery = await teacher.evaluate(frame => {
        const index = nativePaints.findIndex(f => f.frame > frame);
        return { at: nativePaints[index].at, previous: nativePaints[index - 1].at };
    }, lastDropped.frame);
    t.diagnostic(`After three consecutive lost VP8 frames: first new paint ${recovery.at - lastDropped.at} ms after last drop, visible gap ${recovery.at - recovery.previous} ms`);
    assert(recovery.at - lastDropped.at < 1300);
    link.jitterSince = 0;
    link.bytesPerMs = 1000;
    await wait(9000);
    const clearStart = Date.now();
    await wait(4000);
    for (const page of pages) {
        const frames = await page.evaluate(at => nativePaints.filter(f => f.at >= at && f.at < at + 4000), clearStart);
        const rate = frames.length / 4;
        t.diagnostic(`8 Mbps ordinary link: ${rate.toFixed(1)} decoded fps, longest interval ${Math.max(...frames.slice(1).map((f, i) => f.at - frames[i].at))} ms`);
        assert(rate >= 26, 'a healthy path approaches the requested 30 fps');
    }
    // Interrupt both the native reference chain and the transport; a protected
    // old delta cannot revive the picture before its new peer sends a keyframe.
    const previous = peers.get(5); previous.ws.terminate();
    await Promise.all(pages.map(p => p.waitForFunction(at => nativePaints.filter(f => f.at > at).length >= 12 && lastPlayableAt > at, Date.now()+1200, { timeout: 15000 })));
    assert.notEqual(peers.get(5), previous);
    assert.deepEqual(errors, []);
});

if (process.env.LESSON_MAC_BROWSERS === '1') {
    for (const webkitUid of [2, 5]) it(`keeps macOS WebKit in the normal negotiated camera call in role ${webkitUid}, including recovery`, async t => {
        const { teacher, learner, peers, errors } = await fixture(t, { nativeCamera: true, webkitUid });
        const pages = [teacher, learner];
        const verify = after => Promise.all(pages.map(page => page.waitForFunction(at =>
            nativePaints.concat(displayed).filter(f => f.at > at).length >= 10 && lastPlayableAt > at,
        after, { timeout: 20000 })));
        await verify(Date.now());
        peers.get(webkitUid).ws.terminate();
        await verify(Date.now() + 1600);
        for (const page of pages) {
            const counts = await page.evaluate(() => [nativePaints.length, displayed.length]);
            t.diagnostic(`decoded native/JPEG frames: ${counts.join('/')}`);
        }
        assert.deepEqual(errors, []);
    });
}
