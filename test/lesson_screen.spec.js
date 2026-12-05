const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');

const source = path.join(__dirname, '../packages/ui-default/components/lesson/screen.ts');
const screenCode = buildSync({ entryPoints: [source], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
const lesson = { _id: 'lesson-screen-123', teacherUid: 2, studentUid: 10 };
const jpeg = 'data:image/jpeg;base64,/9j/2Q==';
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = (watching = true, extra = {}) => ({ type: 'screen-view', lessonId: lesson._id,
    uid: lesson.teacherUid, streamId: 'teacher-tab-A', watching, ...extra });
const state = (value = 'sharing', extra = {}) => ({ type: 'screen-state', lessonId: lesson._id,
    uid: lesson.studentUid, streamId: 'student-tab-A', state: value, ...extra });
const frame = (seq = 1, extra = {}) => ({ type: 'screen', lessonId: lesson._id,
    uid: lesson.studentUid, streamId: 'student-tab-A', seq, data: jpeg, ...extra });

it('a new view request cannot overwrite a failed camera-return reset', t => {
    const f = fixture(t, { teacher: true });
    f.screen.toggleView();
    f.block(true); f.screen.toggleView();
    const before = f.sent.length;
    f.screen.toggleView();
    assert.equal(f.sent.length, before);
    assert.equal(f.screen.snapshot().watching, true);
    f.block(false); f.advance(2100); f.screen.capture();
    assert.deepEqual(f.sent.slice(-2).map(message => message.watching), [false, true]);
    assert.equal(f.screen.snapshot().watching, true);
});

function fixture(t, options = {}) {
    const dom = new JSDOM('<main>课堂</main>', { url: 'https://onebyone.test/', pretendToBeVisual: true });
    const { window } = dom;
    const sent = []; const captures = []; const streams = []; const encodes = []; const draws = [];
    const resolvers = [];
    let changes = 0; let now = 1000000; let blocked = false; let userMediaCalls = 0;
    function stream() {
        const surface = Object.hasOwn(options, 'surface') ? options.surface : 'monitor';
        const listeners = new Map();
        const track = {
            stopped: 0, readyState: 'live', enabled: true,
            getSettings() {
                if (options.noSettings === 'throws') throw new TypeError('unavailable settings');
                return { displaySurface: surface, width: options.width || 1920, height: options.height || 1080 };
            },
            stop() { this.stopped++; this.readyState = 'ended'; },
            addEventListener(name, callback) { listeners.set(name, callback); },
            removeEventListener(name) { listeners.delete(name); },
            end() { this.readyState = 'ended'; listeners.get('ended')?.(); },
        };
        if (options.applyConstraints) track.applyConstraints = (constraints) => options.applyConstraints(constraints, track);
        if (options.noSettings === 'absent') delete track.getSettings;
        const audioTrack = { stopped: 0, stop() { this.stopped++; } };
        const value = { track, audioTrack, getTracks: () => [track, audioTrack],
            getVideoTracks: () => [track], getAudioTracks: () => [audioTrack] };
        streams.push(value); return value;
    }
    Object.defineProperty(window, 'isSecureContext', { value: true });
    Object.defineProperty(window.navigator, 'mediaDevices', { value: {
        getUserMedia() { userMediaCalls++; throw new Error('Screen capture must not restart camera or microphone'); },
        getDisplayMedia(constraints) {
            captures.push(constraints);
            if (options.errorName) return Promise.reject(Object.assign(new Error('capture unavailable'), { name: options.errorName }));
            if (options.denied) return Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
            const value = stream();
            if (options.delayed) return new Promise(resolve => resolvers.push(() => resolve(value)));
            return Promise.resolve(value);
        },
    } });
    window.HTMLMediaElement.prototype.play = async () => {};
    window.HTMLMediaElement.prototype.pause = () => {};
    Object.defineProperty(window.HTMLMediaElement.prototype, 'readyState', { get: () => 4 });
    Object.defineProperties(window.HTMLVideoElement.prototype, {
        videoWidth: { get: () => options.width || 1920 }, videoHeight: { get: () => options.height || 1080 },
    });
    window.HTMLCanvasElement.prototype.getContext = () => ({ fillStyle: '', fillRect() {}, clearRect() {},
        getImageData(_x, _y, width, height) { return { width, height, data: new Uint8ClampedArray(width * height * 4) }; },
        drawImage(...args) { draws.push(args); } });
    window.HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
        encodes.push({ width: this.width, height: this.height, type, quality });
        return options.encode ? options.encode(this.width, this.height, quality) : jpeg;
    };
    const module = { exports: {} };
    const fixtureDate = class extends Date { static now() { return now; } };
    Object.defineProperty(window.performance, 'now', { value: () => now });
    vm.runInNewContext(screenCode, {
        module, exports: module.exports, window, document: window.document, navigator: window.navigator,
        HTMLVideoElement: window.HTMLVideoElement, Image: window.Image, DOMException: window.DOMException, console,
        Date: fixtureDate,
        setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
        setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),
    });
    const screen = module.exports.mountLessonScreen({ uid: options.teacher ? lesson.teacherUid : lesson.studentUid }, {
        send(message) { if (blocked) return false; sent.push(message); return true; },
        canSendPicture: options.canSendPicture,
        preparePicture: options.preparePicture,
        remoteVideoHost: options.remoteVideoHost,
        directPreview: options.directPreview,
        wantsDirectDetail: options.wantsDirectDetail,
        displayDetail: options.displayDetail,
        onChange() { changes++; },
    });
    screen.start(lesson); screen.setConnected(true); screen.setPeerOnline(true);
    t.after(() => { screen.dispose(); window.close(); });
    return { screen, window, sent, captures, streams, encodes, draws, resolve: () => resolvers.shift()?.(),
        advance(ms) { now += ms; }, block(value) { blocked = value; },
        get changes() { return changes; }, get userMediaCalls() { return userMediaCalls; } };
}

it('a teacher requests the learner screen without touching either capture API and toggles back to camera', async t => {
    const f = fixture(t, { teacher: true });
    assert.equal(f.captures.length, 0);
    f.screen.toggleView();
    assert.equal(f.screen.snapshot().watching, true);
    assert.equal(f.sent.at(-1).type, 'screen-view'); assert.equal(f.sent.at(-1).watching, true);
    await f.screen.startSharing();
    assert.equal(f.captures.length, 0); assert.equal(f.userMediaCalls, 0);
    f.screen.toggleView();
    assert.equal(f.screen.snapshot().watching, false);
    assert.equal(f.sent.at(-1).watching, false);
});

it('a new screen view needs its own fresh window even when both devices and the socket are unchanged', t => {
    const f = fixture(t, { teacher: true });
    f.screen.setPeerOnline(true, 'student-tab-A', true);
    const open = () => {
        f.screen.toggleView();
        assert.equal(f.sent.at(-1).flow, true);
        f.screen.receive(state('sharing', { flow: true }));
        const window = f.sent.findLast(m => m.type === 'screen-window');
        assert(window, 'the consent event requests the first screen immediately, even with background timers paused');
        return window.seq;
    };
    const first = open();
    f.screen.receive(frame(1)); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(frame(2, { ticket: first })); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.toggleView(); assert.equal(f.screen.snapshot().remoteSource, null);
    const second = open(); assert(second > first);
    f.screen.receive(frame(3, { ticket: first })); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(frame(4, { ticket: second })); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.advance(2500); f.screen.capture();
    assert.equal(f.screen.snapshot().remoteSource, null); assert.equal(f.screen.snapshot().watching, true);
    const fresh = f.sent.findLast(m => m.type === 'screen-window');
    assert.equal(fresh.seen, 4);
    f.screen.receive(frame(5, { ticket: second })); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(frame(6, { ticket: fresh.seq })); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.setConnected(false); f.screen.setConnected(true);
    f.screen.setPeerOnline(true, 'student-tab-B', true);
    f.screen.receive(state('sharing', { streamId: 'student-tab-B', flow: true }));
    f.screen.receive(frame(7, { streamId: 'student-tab-B', ticket: fresh.seq }));
    assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(state('stopped', { streamId: 'student-tab-B' }));
    f.screen.capture(); assert.equal(f.screen.snapshot().watching, false);
});

it('avoids encoding a complex screen while the microphone and camera occupy the upload, and still serves an older teacher', async t => {
    let writable = false;
    const f = fixture(t, { canSendPicture: () => writable });
    f.screen.setPeerOnline(true, 'teacher-tab-A', true);
    f.screen.receive(request(true, { flow: true })); await f.screen.startSharing();
    const window = { type: 'screen-window', uid: 2, lessonId: lesson._id, streamId: 'teacher-tab-A', seq: 1, level: 3 };
    f.screen.receive(window); f.screen.capture();
    assert.equal(f.encodes.length, 0);
    writable = true; f.screen.capture();
    assert.equal(f.sent.at(-1).ticket, 1);
    f.screen.receive(request(false)); f.advance(1500); f.screen.receive({ ...window, seq: 2 }); f.screen.capture();
    assert.equal(f.sent.filter(m => m.type === 'screen').length, 1);
    f.screen.receive(request()); f.screen.capture();
    assert.equal(f.sent.at(-1).type, 'screen'); assert.equal(f.sent.at(-1).ticket, undefined);
});

it('publishes only fresh decoded desktop images and cancels pending decodes on a camera switch', async t => {
    const jobs = []; const displayed = [];
    const f = fixture(t, { teacher: true, preparePicture: data => new Promise(resolve => {
        jobs.push({ data, complete: () => resolve(() => displayed.push(data)) });
    }) });
    f.screen.setPeerOnline(true, 'student-tab-A', true); f.screen.toggleView();
    f.screen.receive(state('sharing', { flow: true })); f.screen.capture();
    const picture = seq => {
        const ticket = f.sent.findLast(m => m.type === 'screen-window').seq;
        const data = 'data:image/jpeg;base64,' + Buffer.from('desktop picture ' + seq).toString('base64');
        f.screen.receive(frame(seq, { ticket, data })); return data;
    };
    picture(1); picture(2); f.advance(1050); f.screen.capture();
    const latest = picture(3); assert.equal(jobs.length, 1);
    jobs[0].complete(); await tick();
    assert.equal(displayed.length, 0); assert.equal(jobs[1].data, latest, 'only the newest waiting picture is decoded');
    jobs[1].complete(); await tick(); assert.deepEqual(displayed, [latest]);
    picture(4); f.screen.toggleView(); jobs[2].complete(); await tick();
    assert.deepEqual(displayed, [latest]); assert.equal(f.screen.snapshot().remoteSource, null);
});

it('only a fresh learner click after a teacher request opens the native screen picker', async t => {
    const f = fixture(t);
    await f.screen.startSharing(); assert.equal(f.captures.length, 0);
    f.screen.receive(request());
    assert.equal(f.captures.length, 0); assert.equal(f.screen.snapshot().requested, true);
    const pending = f.screen.startSharing();
    assert.equal(f.captures.length, 1, 'picker opens in the approving click');
    await pending;
    assert.equal(f.captures[0].audio, false); assert.equal(f.captures[0].video.displaySurface, 'monitor');
    assert.equal(f.screen.snapshot().sharing, true);
    assert(f.sent.some(message => message.type === 'screen-state' && message.state === 'sharing'));
    assert.equal(f.userMediaCalls, 0);
});

it('entering, reconnecting and withdrawing a request never open the display picker', async t => {
    const f = fixture(t);
    assert.equal(f.screen.snapshot().requested, false);
    f.screen.receive(request()); f.screen.receive(request(false)); await f.screen.startSharing();
    f.screen.setConnected(false); f.screen.setConnected(true); f.screen.setPeerOnline(true);
    await f.screen.startSharing();
    assert.equal(f.captures.length, 0);
    assert.equal(f.screen.snapshot().requested, false);
});

it('a cancelled native chooser needs a new teacher request and learner click before retry', async t => {
    const options = { denied: true }; const f = fixture(t, options);
    f.screen.receive(request()); await f.screen.startSharing();
    assert.equal(f.screen.snapshot().requested, false); assert.equal(f.captures.length, 1);
    options.denied = false;
    f.screen.receive(request()); await f.screen.startSharing(); assert.equal(f.captures.length, 1);
    f.screen.receive(request(false)); f.screen.receive(request());
    assert.equal(f.captures.length, 1);
    await f.screen.startSharing(); assert.equal(f.screen.snapshot().sharing, true);
    f.screen.stop(); assert(f.streams[0].track.stopped);
});

it('refusing screen permission reports the refusal without affecting camera or microphone', async t => {
    const f = fixture(t, { denied: true }); f.screen.receive(request());
    await f.screen.startSharing();
    assert.equal(f.screen.snapshot().sharing, false);
    assert(f.screen.snapshot().error); assert.equal(f.userMediaCalls, 0);
    assert(f.sent.some(message => message.type === 'screen-state' && message.state === 'declined'));
});

it('a focus error keeps the page-authorization action visible across teacher heartbeats and retries only on a new click', async t => {
    const configuration = { errorName: 'InvalidStateError' };
    const f = fixture(t, configuration); f.screen.receive(request()); await f.screen.startSharing();
    assert.equal(f.screen.snapshot().needsPageAuthorization, true);
    assert.equal(f.screen.snapshot().requested, true);
    f.advance(2100); f.screen.receive(request()); f.screen.capture();
    assert.equal(f.captures.length, 1);
    assert.equal(f.screen.snapshot().needsPageAuthorization, true, 'the repeated viewing request must not hide focus-error recovery');
    configuration.errorName = '';
    await f.screen.startSharing();
    assert.equal(f.captures.length, 2); assert.equal(f.screen.snapshot().sharing, true);
    assert.equal(f.screen.snapshot().needsPageAuthorization, false);
});

it('a floating window without its own picker retains the request for the main page', async t => {
    const f = fixture(t); f.screen.receive(request());
    await f.screen.startSharing({ isSecureContext: true, navigator: {} });
    assert.equal(f.screen.snapshot().needsPageAuthorization, true);
    assert.equal(f.screen.snapshot().requested, true);
    assert.equal(f.captures.length, 0);
    await f.screen.startSharing();
    assert.equal(f.screen.snapshot().sharing, true);
});

it('retries a congested first request and cancels it if the teacher withdraws before delivery', t => {
    const f = fixture(t, { teacher: true });
    f.block(true); f.screen.toggleView(); f.advance(2100); f.screen.capture();
    assert(f.screen.snapshot().watching); assert.equal(f.sent.length, 0);
    f.block(false); f.advance(2100); f.screen.capture(); assert.equal(f.sent.at(-1).watching, true);
    f.screen.receive(state('requested', { requestId: 21 })); assert.match(f.screen.snapshot().statusText, /已收到/);
    f.block(true); f.screen.toggleView(); f.screen.toggleView(); f.screen.toggleView();
    f.block(false); f.advance(2100); f.screen.capture(); assert.equal(f.sent.at(-1).watching, false);
    assert.equal(f.sent.filter(message => message.watching).length, 1);
});

it('acknowledges only numbered requests and distinguishes a new click even if the intervening withdrawal was dropped', async t => {
    const f = fixture(t);
    f.screen.receive(request()); assert.equal(f.sent.filter(m => m.state === 'requested').length, 0, 'compatible with older servers');
    f.screen.receive(request(true, { requestId: 1 })); assert.equal(f.sent.at(-1).state, 'requested');
    assert.equal(f.sent.at(-1).requestId, 1); assert.equal(f.captures.length, 0);
    f.screen.declineSharing();
    f.screen.receive(request(true, { requestId: 1 })); assert.equal(f.sent.at(-1).state, 'declined');
    assert.equal(f.screen.snapshot().requested, false);
    f.screen.receive(request(true, { requestId: 3 })); assert.equal(f.screen.snapshot().requested, true);
    assert.equal(f.sent.at(-1).requestId, 3); assert.equal(f.captures.length, 0);
    await f.screen.startSharing(); assert.equal(f.sent.at(-1).state, 'sharing'); assert.equal(f.sent.at(-1).requestId, 3);
});

it('keeps a PiP policy denial available for a learner click in the main classroom page', async t => {
    for (const name of ['NotAllowedError', 'SecurityError']) {
        const f = fixture(t); f.screen.receive(request());
        const popout = { isSecureContext: true, navigator: { mediaDevices: { getDisplayMedia: async () => {
            throw new DOMException('PiP capture is restricted', name);
        } } } };
        await f.screen.startSharing(popout);
        assert(f.screen.snapshot().needsPageAuthorization); assert(f.screen.snapshot().requested);
        assert.equal(f.sent.filter(m => m.state === 'declined').length, 0);
        await f.screen.startSharing(); assert(f.screen.snapshot().sharing);
    }
});

it('a refused learner is not prompted again by repeated teacher viewing heartbeats', async t => {
    const f = fixture(t, { denied: true }); f.screen.receive(request()); await f.screen.startSharing();
    assert.equal(f.screen.snapshot().requested, false);
    for (let n = 0; n < 4; n++) { f.advance(2100); f.screen.receive(request()); f.screen.capture(); }
    assert.equal(f.screen.snapshot().requested, false); assert.equal(f.captures.length, 1);
    f.screen.receive(request(false)); f.screen.receive(request(true));
    assert.equal(f.screen.snapshot().requested, true, 'a separate teacher click may request fresh consent');
    assert.equal(f.captures.length, 1);
});

for (const surface of ['window', 'browser', undefined]) {
    it(`rejects a ${surface || 'missing'} display-surface setting and immediately stops every returned track`, async t => {
        const f = fixture(t, { surface }); f.screen.receive(request());
        await f.screen.startSharing();
        assert.equal(f.screen.snapshot().sharing, false);
        assert.equal(f.streams.length, 1);
        assert(f.streams[0].track.stopped > 0); assert(f.streams[0].audioTrack.stopped > 0);
        assert.match(f.screen.snapshot().error, surface ? /请选择「整个屏幕」/ : /浏览器没有报告共享类型/);
        f.screen.capture(); assert.equal(f.sent.filter(item => item.type === 'screen').length, 0);
    });
}
for (const noSettings of ['throws', 'absent']) it(`a browser whose track settings are ${noSettings} releases both tracks without blaming the learner`, async t => {
    const f = fixture(t, { noSettings });
    f.screen.receive(request()); await f.screen.startSharing();
    assert.match(f.screen.snapshot().error, /浏览器没有报告共享类型/);
    assert.equal(f.screen.snapshot().permissionHelp, false, 'this is not a permission denial');
    assert.equal(f.screen.snapshot().sharing, false);
    assert.equal(f.streams[0].track.stopped, 1); assert.equal(f.streams[0].audioTrack.stopped, 1);
    f.screen.capture();
    assert.equal(f.sent.filter(item => item.type === 'screen' || item.state === 'sharing').length, 0);
});

it('leaving while permission is pending closes a late stream and cannot revive the old lesson', async t => {
    const f = fixture(t, { delayed: true }); f.screen.receive(request());
    const pending = f.screen.startSharing(); assert.equal(f.captures.length, 1);
    f.screen.stop(); f.screen.start({ ...lesson, _id: 'lesson-new-456' });
    f.screen.setConnected(true); f.screen.setPeerOnline(true); f.resolve(); await pending;
    assert.equal(f.screen.snapshot().sharing, false);
    assert(f.streams[0].track.stopped > 0);
    assert.equal(f.sent.filter(message => message.type === 'screen-state' && message.state === 'sharing').length, 0);
});

it('a chooser opened before disconnect cannot revive after reconnect or complete a newer authorization attempt', async t => {
    const f = fixture(t, { delayed: true }); f.screen.receive(request());
    const oldSelection = f.screen.startSharing();
    f.screen.setConnected(false); f.screen.setConnected(true); f.screen.setPeerOnline(true); f.screen.receive(request());
    const newSelection = f.screen.startSharing();
    assert.equal(f.captures.length, 2, 'reconnect requires a new learner click for a previously pending chooser');
    f.resolve(); await oldSelection;
    assert(f.streams[0].track.stopped > 0); assert.equal(f.screen.snapshot().sharing, false);
    assert.equal(f.screen.snapshot().starting, true, 'old completion cannot clear the newer chooser status');
    f.resolve(); await newSelection;
    assert.equal(f.screen.snapshot().sharing, true); assert.equal(f.streams[1].track.stopped, 0);
});

it('a screen track that already ended while the browser picker was pending is never announced or sent', async t => {
    const f = fixture(t, { delayed: true }); f.screen.receive(request());
    const pending = f.screen.startSharing(); f.streams[0].track.readyState = 'ended'; f.resolve(); await pending;
    assert.equal(f.screen.snapshot().sharing, false); assert(f.streams[0].track.stopped > 0);
    assert.equal(f.sent.filter(message => message.type === 'screen-state' && message.state === 'sharing').length, 0);
});

it('returning to the camera pauses screen encoding and reuses the existing explicitly authorised stream', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing();
    f.screen.capture(); const count = f.sent.filter(message => message.type === 'screen').length;
    assert.equal(count, 1);
    f.screen.receive(request(false)); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count);
    assert.equal(f.streams[0].track.stopped, 0); assert.equal(f.screen.snapshot().sharing, true);
    f.screen.receive(request(true)); f.advance(200); f.screen.capture();
    assert.equal(f.captures.length, 1);
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count + 1);
    assert.equal(f.userMediaCalls, 0);
});

it('disconnect pauses screen frames, reconnect reports existing consent, and frames wait for a fresh teacher request', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.screen.capture();
    const count = f.sent.filter(message => message.type === 'screen').length;
    f.screen.setConnected(false); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count);
    f.screen.setConnected(true); f.screen.setPeerOnline(true); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count);
    assert.equal(f.sent.filter(message => message.type === 'screen-state' && message.state === 'sharing').length, 2);
    f.screen.receive(request()); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count + 1);
    assert.equal(f.captures.length, 1);
});

it('capture stays within eight frames per second, bounds dimensions, and preserves an ultrawide full desktop', async t => {
    const f = fixture(t, { width: 3440, height: 1440 }); f.screen.receive(request()); await f.screen.startSharing();
    for (let n = 0; n < 25; n++) { f.screen.capture(); f.advance(40); }
    const frames = f.sent.filter(message => message.type === 'screen');
    assert(frames.length > 0 && frames.length <= 8);
    assert(f.encodes.every(entry => entry.width <= 1280 && entry.height <= 720 && entry.type === 'image/jpeg'));
    assert(frames.every(entry => entry.data.length <= 262144));
    for (const args of f.draws) {
        assert([5, 9].includes(args.length));
        if (args.length === 9) assert.deepEqual(args.slice(1, 5), [0, 0, 3440, 1440]);
        else assert(Math.abs(args[3] / args[4] - 3440 / 1440) < .01, 'draw the full source without stretching/cropping');
    }
});

it('browser stop-sharing stops the capture, reports stopped, and never restarts a device', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.streams[0].track.end();
    assert.equal(f.screen.snapshot().sharing, false);
    assert(f.sent.some(message => message.type === 'screen-state' && message.state === 'stopped'));
    f.advance(1000); f.screen.capture(); assert.equal(f.captures.length, 1);
    assert.equal(f.userMediaCalls, 0);
});

it('leaving the lesson and disposing close tracks and prevent late messages from resuming capture', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.screen.stop();
    assert(f.streams[0].track.stopped > 0); assert.equal(f.screen.snapshot().sharing, false);
    f.screen.dispose(); f.screen.receive(request()); await f.screen.startSharing();
    assert.equal(f.captures.length, 1); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, 0);
});

it('teacher accepts only its current learner screen after sharing state, rejects stale sequence and clears it on stop', async t => {
    const f = fixture(t, { teacher: true }); f.screen.toggleView();
    f.screen.receive(frame(1)); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(state());
    for (const invalid of [frame(1, { uid: 999 }), frame(1, { lessonId: 'another-lesson' }), frame(-1),
        frame(1, { data: 'data:text/html;base64,WA==' }), frame(1, { data: 'data:image/jpeg;base64,' + 'A'.repeat(262145) })]) {
        f.screen.receive(invalid); assert.equal(f.screen.snapshot().remoteSource, null);
    }
    f.screen.receive(frame(5)); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    const at = f.screen.snapshot().remoteAt;
    f.advance(20); f.screen.receive(frame(4)); assert.equal(f.screen.snapshot().remoteAt, at);
    f.screen.receive(state('stopped')); assert.equal(f.screen.snapshot().remoteSource, null);
    assert.equal(f.screen.snapshot().watching, false);
});

it('expired teacher frames restore the camera instead of freezing an old desktop picture', async t => {
    const f = fixture(t, { teacher: true }); f.screen.toggleView(); f.screen.receive(state()); f.screen.receive(frame());
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.advance(1900); f.screen.capture();
    assert.equal(f.screen.snapshot().remoteSource, null);
});

it('teacher camera toggle rejects late desktop frames and a different learner tab requires a fresh sharing state', async t => {
    const f = fixture(t, { teacher: true }); f.screen.toggleView(); f.screen.receive(state()); f.screen.receive(frame(5));
    f.screen.toggleView(); f.screen.receive(frame(6)); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.toggleView(); f.screen.receive(frame(1, { streamId: 'student-tab-B' }));
    assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.receive(state('sharing', { streamId: 'student-tab-B' }));
    assert.equal(f.screen.snapshot().remoteSource, null, 'a frame or state alone cannot replace the authenticated peer tab');
    f.screen.setPeerOnline(true, 'student-tab-B');
    f.screen.receive(state('sharing', { streamId: 'student-tab-B' })); f.screen.receive(frame(1, { streamId: 'student-tab-B' }));
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.receive(state('stopped')); f.screen.receive(frame(7));
    assert.equal(f.screen.snapshot().remoteSource, jpeg, 'messages from the retired screen tab cannot clear its replacement');
});

it('a foreign lesson request or student-side forged screen frame cannot start capture or alter the screen state', async t => {
    const f = fixture(t);
    f.screen.receive(request(true, { uid: lesson.studentUid }));
    f.screen.receive(request(true, { lessonId: 'other-lesson' })); f.screen.receive(frame());
    assert.equal(f.screen.snapshot().requested, false); assert.equal(f.screen.snapshot().remoteSource, null);
    await f.screen.startSharing(); assert.equal(f.captures.length, 0);
});

it('a blocked transport does not accumulate a queue of old screen frames', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.block(true);
    for (let n = 0; n < 20; n++) { f.screen.capture(); f.advance(140); }
    assert.equal(f.sent.filter(message => message.type === 'screen').length, 0);
    f.block(false); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, 1);
});

it('an oversize desktop cannot bypass the per-frame bound even when all JPEG quality attempts are too large', async t => {
    const f = fixture(t, { encode: () => 'data:image/jpeg;base64,' + 'A'.repeat(262145) });
    f.screen.receive(request()); await f.screen.startSharing();
    f.screen.capture(); f.advance(160); f.screen.capture();
    assert(f.encodes.length > 0);
    assert.equal(f.sent.filter(message => message.type === 'screen').length, 0);
});

it('the teacher leaving pauses the learner encoder while retaining visible, explicitly authorised capture until stopped', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.screen.capture();
    const count = f.sent.filter(message => message.type === 'screen').length;
    f.screen.setPeerOnline(false); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count);
    assert.equal(f.screen.snapshot().sharing, true);
    assert.equal(f.streams[0].track.stopped, 0);
    f.screen.setPeerOnline(true); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count);
    f.screen.receive(request()); f.advance(200); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen').length, count + 1);
});

it('an idle teacher never emits screen-view controls merely because the lesson connects or heartbeat runs', t => {
    const f = fixture(t, { teacher: true });
    for (let n = 0; n < 3; n++) { f.advance(2100); f.screen.capture(); }
    f.screen.setPeerOnline(true, 'student-tab-A'); f.advance(2100); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen-view').length, 0);
    assert.equal(f.captures.length, 0); assert.equal(f.userMediaCalls, 0);
    f.screen.toggleView();
    assert.equal(f.sent.filter(message => message.type === 'screen-view').length, 1);
    assert.equal(f.sent.at(-1).watching, true);
});

it('a teacher reconnects to an authoritative replacement learner tab and ignores media from the old owner', t => {
    const f = fixture(t, { teacher: true }); f.screen.toggleView();
    f.screen.receive(state()); f.screen.receive(frame(5));
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.setConnected(false); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.setConnected(true); f.screen.setPeerOnline(true, 'student-tab-B');
    assert.equal(f.screen.snapshot().watching, true);
    assert(f.sent.filter(message => message.type === 'screen-view' && message.watching).length >= 2);
    f.screen.receive(state('sharing', { streamId: 'student-tab-B' }));
    f.screen.receive(frame(1, { streamId: 'student-tab-B' }));
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.receive(state('stopped')); f.screen.receive(frame(99));
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.setPeerOnline(true, 'student-tab-A');
    f.screen.receive(state()); f.screen.receive(frame(100));
    assert.equal(f.screen.snapshot().remoteSource, jpeg, 'server-authoritative binding may restore a previously retired owner');
    f.screen.receive(state('stopped', { streamId: 'student-tab-B' }));
    assert.equal(f.screen.snapshot().remoteSource, jpeg);
});

it('a temporarily blocked return-to-camera control is retried once after recovery and does not become a periodic false heartbeat', t => {
    const f = fixture(t, { teacher: true }); f.screen.toggleView(); f.screen.receive(state()); f.screen.receive(frame());
    f.block(true); f.screen.toggleView();
    assert.equal(f.screen.snapshot().watching, false); assert.equal(f.screen.snapshot().remoteSource, null);
    assert.equal(f.sent.filter(message => message.type === 'screen-view' && !message.watching).length, 0);
    f.advance(2100); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen-view' && !message.watching).length, 0);
    f.block(false); f.advance(2100); f.screen.capture();
    assert.equal(f.sent.filter(message => message.type === 'screen-view' && !message.watching).length, 1);
    for (let n = 0; n < 3; n++) { f.advance(2100); f.screen.capture(); }
    assert.equal(f.sent.filter(message => message.type === 'screen-view' && !message.watching).length, 1);
});

it('follows newly presented desktop frames only while a sharp view is authorized', async t => {
    const f = fixture(t);
    let scheduled = 0;
    const callbacks = new Map(), cancelled = [];
    const video = f.window.HTMLVideoElement.prototype;
    video.requestVideoFrameCallback = fn => { callbacks.set(++scheduled, fn); return scheduled; };
    video.cancelVideoFrameCallback = id => { cancelled.push(id); };
    f.screen.setPeerOnline(true, 'teacher-tab-A', true, true, true, true, true);
    const detail = () => f.screen.receive(request(true, { mode: 'detail', flow: true, tiles: true, sharp: true }));
    detail();
    await f.screen.startSharing();
    f.screen.capture(); f.screen.capture();
    assert.equal(scheduled, 1, 'timer ticks do not duplicate the video callback');
    callbacks.get(1)();
    assert.equal(scheduled, 2, 'the delivered frame arms the next one');
    f.screen.receive(request(true, { mode: 'preview', flow: true }));
    assert.deepEqual(cancelled, [2]);
    detail(); f.screen.capture();
    callbacks.get(2)();
    assert.equal(scheduled, 3, 'a late callback cannot replace the new view');
    f.screen.receive(request(false));
    callbacks.get(3)();
    assert.equal(scheduled, 3, 'an ended viewing session stays stopped');
});

it('sends a low-rate preview only after a teacher request and changes to 30 fps without asking the learner to share again', async t => {
    const teacher = fixture(t, { teacher: true }); const learner = fixture(t);
    teacher.screen.setPeerOnline(true, 'student-tab-A', true, true);
    learner.screen.setPeerOnline(true, 'teacher-tab-A', true, true);
    teacher.screen.toggleView();
    function latestView() {
        return teacher.sent.filter(message => message.type === 'screen-view').at(-1);
    }
    assert.equal(latestView().mode, 'preview');
    learner.screen.receive(request(true, { mode: latestView().mode, flow: true }));
    await learner.screen.startSharing();
    let serial = 0;
    function countFrames() {
        const before = learner.sent.filter(msg => msg.type === 'screen').length;
        const pictures = [];
        for (let i = 0; i < 30; i++) {
            const last = learner.sent.filter(msg => msg.type === 'screen').at(-1);
            if (i % 4 === 0) learner.screen.receive({ type: 'screen-window', lessonId: lesson._id, uid: lesson.teacherUid,
                streamId: 'teacher-tab-A', seq: ++serial, level: 3, seen: last?.seq });
            learner.screen.capture(); pictures.push(learner.encodes.at(-1)?.width || 0); learner.advance(1000 / 30);
        }
        return { frames: learner.sent.filter(msg => msg.type === 'screen').length - before, width: Math.max(...pictures) };
    }
    const preview = countFrames(); assert.equal(preview.frames, 2); assert.equal(preview.width, 480);
    assert.equal(learner.screen.isSendingDetail(), false);
    teacher.screen.setExpanded(true); assert.equal(latestView().mode, 'detail');
    learner.screen.receive(request(true, { mode: 'detail', flow: true }));
    assert.equal(learner.screen.isSendingDetail(), true);
    const detail = countFrames(); assert.equal(detail.frames, 30); assert.equal(detail.width, 1280);
    teacher.screen.setExpanded(false); assert.equal(latestView().mode, 'preview');
    learner.screen.receive(request(true, { mode: 'preview', flow: true }));
    assert.equal(learner.screen.isSendingDetail(), false);
    assert(countFrames().frames <= 2);
    learner.screen.receive(request(false)); assert.equal(countFrames().frames, 0);
    assert.equal(learner.captures.length, 1);
});

it('reuses a fitting screen size between full-resolution probes and recovers detail when the picture simplifies', async t => {
    let textured = true;
    const f = fixture(t, { encode(width) { return textured && width > 960 ? 'x'.repeat(150000) : jpeg; } });
    f.screen.receive(request(true, { mode: 'detail' })); await f.screen.startSharing();
    f.screen.capture();
    assert(f.encodes.some(x => x.width === 1280));
    assert.equal(f.encodes.at(-1).width, 960);
    textured = false; f.encodes.length = 0;
    for (let n = 0; n < 20; n++) { f.advance(40); f.screen.capture(); }
    assert(f.encodes.length && f.encodes.every(x => x.width === 960));
    f.advance(300); f.screen.capture();
    assert.equal(f.encodes.at(-1).width, 1280);
});

it('keeps native resolution across a large local edit and replaces a changed desktop atomically', t => {
    const { window } = fixture(t);
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document, Date });
    const video = window.document.createElement('video');
    const sample = new Uint8ClampedArray(192 * 108 * 4);
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: sample.slice() }) });
    window.HTMLCanvasElement.prototype.toDataURL = function () {
        return 'data:image/jpeg;base64,' + 'A'.repeat(Math.ceil(this.width * this.height / 70));
    };
    const encoder = new module.exports.ScreenDetailEncoder(true);
    let seq = 0, now = 10000;
    function next() {
        const frame = encoder.capture(video, now, 20000, 3);
        if (frame) encoder.sent(++seq, now);
        now += 34;
        return frame;
    }
    function finishDesktop() {
        const strips = [];
        for (let n = 0; n < 90; n++) {
            const frame = next();
            if (!frame?.tile) continue;
            const tile = frame.tile;
            assert.equal(tile.width, 1920);
            assert.equal(tile.base, undefined);
            strips.push(tile);
            if (tile.x === 0 && tile.y === 1008) return strips;
        }
        assert.fail('the entire native desktop should arrive');
    }
    assert(!next().tile);
    finishDesktop();
    for (let y = 0; y < 24; y++) for (let x = 0; x < 40; x++) sample[(y * 192 + x) * 4] = 255;
    const previousSeq = seq;
    const edit = next();
    assert.equal(edit.tile?.base, previousSeq, 'a solid selection covering 4.6% uses one full-detail edit');
    assert.equal(edit.tile.width, 1920);
    sample.fill(200);
    const first = next();
    assert.deepEqual([first?.tile?.x, first?.tile?.y, first?.tile?.width], [0, 0, 1920],
        'a one-time window change starts a native replacement while the previous full-quality frame remains visible');
    finishDesktop();
});

it('publishes complete detail frames atomically and discards missing, expired and cancelled strips', async t => {
    const { document, HTMLImageElement } = fixture(t).window;
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document, Date });
    let delay; let hold = false;
    HTMLImageElement.prototype.decode = function () { return hold ? new Promise(resolve => { delay = resolve; }) : Promise.resolve(); };
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { get: () => 160 });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { get: () => 144 });
    const shown = []; const r = new module.exports.ScreenDetailReceiver(c => shown.push(c));
    const add = (x, y, fresh = true, seq = 0) => r.receive({ x, y, width: 320, height: 288 }, jpeg, () => fresh, () => {}, seq);
    add(0, 0); add(160, 0); add(160, 144); await tick();
    assert.equal(r.needsBaseline, true);
    assert.equal(shown.length, 0, 'a missing strip never leaves two versions of code on the screen');
    add(0, 0); add(160, 0); add(0, 144); await tick(); assert.equal(shown.length, 0);
    add(160, 144, true, 40); await tick(); assert.equal(shown.length, 1); assert.equal(shown[0].width, 320);
    const updates = [];
    const patch = (base, seq) => r.receive({ x: 70, y: 12, width: 320, height: 288, base }, jpeg,
        () => true, () => updates.push(seq), seq);
    patch(39, 41); patch(40, 42); patch(41, 43); patch(42, 44); await tick();
    assert.deepEqual(updates, [42, 44], 'only edits based on the displayed, complete desktop can change its text');
    add(0, 0); add(160, 0, false); add(0, 144); add(160, 144); await tick(); assert.equal(shown.length, 1);
    add(0, 0); add(160, 0); add(0, 144); await tick(); hold = true; add(160, 144); await tick();
    r.clear(); delay(); await tick(); assert.deepEqual(shown.slice(1), [null], 'late image decode after disconnect cannot restore a closed desktop');
    hold = false;
    const full = seq => { add(0, 0); add(160, 0); add(0, 144); add(160, 144, true, seq); };
    full(60); await tick(); hold = true; patch(60, 61); await tick(); const latePatch = delay;
    r.clear(); hold = false; full(70); await tick(); patch(70, 71); await tick();
    assert.equal(updates.at(-1), 71, 'the reconnected desktop accepts edits while the abandoned patch decoder is still frozen');
    latePatch(); await tick(); assert(!updates.includes(61));
});

it('applies both scroll directions and the exposed code and cursor atomically, using only the matching desktop revision', async t => {
    const { window, draws } = fixture(t);
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document, Date });
    const dims = { w: 180, h: 144 };
    window.HTMLImageElement.prototype.decode = async () => {};
    Object.defineProperty(window.HTMLImageElement.prototype, 'naturalWidth', { get: () => dims.w });
    Object.defineProperty(window.HTMLImageElement.prototype, 'naturalHeight', { get: () => dims.h });
    const views = [], confirmed = []; const rx = new module.exports.ScreenDetailReceiver(c => views.push(c));
    const receive = (seq, spec) => rx.receive({ width: 180, height: 200, ...spec }, jpeg, () => true, presented => confirmed.push([seq, presented]), seq, true);
    receive(10, { x: 0, y: 0 }); await tick(); assert.deepEqual(confirmed, [[10,false]]);
    dims.h = 56; receive(11, { x: 0, y: 144 }); await tick(); assert.deepEqual(confirmed.at(-1), [11,true]);
    const canvas = views.at(-1); assert.equal(canvas.width, 180);
    dims.w = 100; dims.h = 15;
    const scroll = { x: 10, y: 30, w: 100, h: 80, dy: -9 };
    const extra = { x: 140, y: 3, w: 5, h: 6 };
    receive(12, { base: 11, x: 10, y: 101, scroll, extras: [extra] }); await tick();
    assert.deepEqual(draws.at(-3), [canvas,10,39,100,71,10,30,100,71]);
    assert.deepEqual(draws.at(-2).slice(1), [0,0,100,9,10,101,100,9]);
    assert.deepEqual(draws.at(-1).slice(1), [0,9,5,6,140,3,5,6]);
    assert.deepEqual(confirmed.at(-1), [12,true]);
    dims.h = 9;
    receive(13, { base: 12, x: 10, y: 30, scroll: { ...scroll, dy: 9 } }); await tick();
    assert.deepEqual(draws.at(-2), [canvas,10,30,100,71,10,39,100,71]);
    const n = draws.length;
    receive(14, { base: 12, x: 10, y: 30, scroll: { ...scroll, dy: 9 } });
    receive(15, { base: 13, x: 10, y: 101, scroll, extras: [extra] });
    await tick(); assert.equal(draws.length, n, 'missing revision or invalid atlas cannot even copy stale pixels');
    assert(rx.needsBaseline);
    rx.clear(true); assert.equal(views.at(-1), canvas); rx.clear(); assert.equal(views.at(-1), null);
    dims.w = 180; dims.h = 200; receive(16, { x: 0, y: 0 }); await tick();
    assert.deepEqual(confirmed.at(-1), [16,true], 'a fitting full JPEG is one immediately visible revision');
    assert.equal(views.at(-1).height, 200);
    const piece = (seq, y, base = 16) => receive(seq, { x: 4, y: 17, base, piece: { w: 20, h: 18, y } });
    dims.w = 20; dims.h = 6;
    piece(17,0); piece(18,12); piece(19,6); await tick();
    assert.deepEqual(confirmed.at(-1), [17,false], 'a missing middle or out-of-order fragment never writes an incomplete patch');
    piece(20,0); piece(21,6); piece(22,6); piece(23,12); await tick();
    assert.deepEqual(confirmed.at(-1), [21,false], 'duplicate non-initial fragments invalidate the staged update');
    piece(24,0); piece(25,6); piece(26,12); await tick();
    assert.deepEqual(confirmed.at(-1), [26,true]); assert.deepEqual(draws.at(-1).slice(1), [4,17]);
    piece(27,0,26); await tick(); rx.clear(); piece(28,6,26); await tick();
    assert.deepEqual(confirmed.at(-1), [27,false]); assert.equal(views.at(-1), null);
});

it('keeps the source size in sharp mode on a narrow budget and sends only the newly uncovered rows when code scrolls', t => {
    const { window } = fixture(t, { width: 1920, height: 1080 });
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    let now = 100;
    const Clock = class extends Date { static now() { return now; } };
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document, Date: Clock });
    const w = 1920, h = 1080;
    const raw = new Uint32Array(w*h);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 431 + 0xff000000) >>> 0;
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: raw.slice() }) });
    let encodedWidth = 0, encodedHeight = 0, wholeProbes = 0;
    window.HTMLCanvasElement.prototype.toDataURL = function () {
        encodedWidth = this.width; encodedHeight = this.height;
        if (encodedWidth === w && encodedHeight === h) wholeProbes++;
        return 'data:image/jpeg;base64,' + 'A'.repeat(Math.ceil(this.width * this.height / 25));
    };
    const encoder = new module.exports.ScreenDetailEncoder(true, true);
    const video = window.document.createElement('video');
    let seq = 0;
    function send() {
        const p = encoder.capture(video, now, 7000, 0); assert(p);
        assert.deepEqual([p.tile?.width,p.tile?.height], [w,h]);
        assert(p.data.length <= 7000);
        encoder.sent(++seq, now); encoder.acknowledged(seq); now += 40;
        return p.tile;
    }
    let packet;
    do { packet = send(); assert(seq < 100); } while (packet.y + encodedHeight !== h || packet.x + encodedWidth !== w);
    assert.equal(wholeProbes, 0, 'a detailed full-HD page starts transmitting strips without compressing a whole image first');
    raw.copyWithin(0, 8 * w); raw.fill(0xff003322, (h-8) * w);
    packet = send(); assert(packet.scroll);
    assert.deepEqual([packet.x,packet.y,packet.scroll.dy,packet.scroll.w,packet.scroll.h], [0,h-8,-8,w,h]);
    const old = seq;
    raw.copyWithin(0, 120 * w); raw.fill(0xff449911, (h-120) * w);
    let rows = 0, pieces = 0;
    do {
        packet = send();
        assert.equal(packet.base, old); assert.equal(packet.scroll.dy, -120);
        assert.equal(packet.piece.y, rows); rows += encodedHeight; pieces++;
    } while (rows < packet.piece.h);
    assert(pieces >= 2);
    raw.fill(0xffabcdef);
    packet = send();
    assert.deepEqual([packet.x,packet.y,packet.base], [0,0,undefined], 'a different file starts an atomic original-size baseline');
    const slide = new module.exports.ScreenDetailEncoder(true, true);
    window.HTMLCanvasElement.prototype.toDataURL = () => jpeg;
    const first = slide.capture(video, now, 7000, 0); assert.equal(first.tile.width, w);
    slide.sent(99, now); raw[0] = 0xffffff;
    const correction = slide.capture(video, now+40, 7000, 0);
    assert.equal(correction.tile.base, 99, 'a slide that fits one packet immediately supports further edits');
});

it('decodes a burst of twelve small sharp strips and patches while bounding oversized or excessive queues', async t => {
    const { window } = fixture(t);
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document, Date });
    window.HTMLImageElement.prototype.decode = async () => {};
    Object.defineProperty(window.HTMLImageElement.prototype, 'naturalWidth', { get: () => 64 });
    Object.defineProperty(window.HTMLImageElement.prototype, 'naturalHeight', { get: () => 2 });
    const visible = [];
    const r = new module.exports.ScreenDetailReceiver(() => {});
    function strips(n, bytes = jpeg) {
        for (let i = 0; i < n; i++) {
            r.receive({ x: 0, y: i*2, width: 64, height: n*2 }, bytes, () => true,
                shown => { if (shown) visible.push(i+1); }, i+1, true);
        }
    }
    strips(12); await tick(); assert.deepEqual(visible, [12]); assert(!r.needsBaseline);
    for (let i = 12; i < 24; i++) {
        r.receive({ x: 0, y: 0, width: 64, height: 24, base: i }, jpeg, () => true,
            shown => { if (shown) visible.push(i+1); }, i+1, true);
    }
    await tick(); assert.deepEqual(visible, Array.from({length:13}, (_,i) => i+12)); assert(!r.needsBaseline);
    visible.length = 0;
    strips(9, 'x'.repeat(48*1024)); assert(r.needsBaseline, 'large buffers hit the byte limit before the count limit');
    await tick(); assert(!visible.length);
    r.clear(); strips(25); assert(r.needsBaseline, 'even tiny packets have a bounded count');
    r.clear(); strips(12); await tick(); assert.deepEqual(visible,[12], 'abandoned work cannot consume slots for the next share');
    r.clear();
    for (let i = 0; i < 9; i++) r.receive({x: i*10, y:0, width:90, height:144}, jpeg, () => true, () => {}, i+1);
    assert(r.needsBaseline, 'legacy streams keep the eight-packet ceiling');
});

it('uses the native lossless WebP codec for large text frames and falls back to PNG when a browser emits lossy WebP', t => {
    const { window } = fixture(t, { width: 640, height: 360 });
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document, Date });
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint32Array(640*360) }) });
    const packet = Buffer.alloc(26); packet.write('RIFF'); packet.writeUInt32LE(18,4); packet.write('WEBPVP8L',8);
    packet.writeUInt32LE(5,16); packet[20]=0x2f; packet.writeUInt32LE(639+(359<<14),21);
    const png = 'data:image/png;base64,iVBORw0K';
    window.HTMLCanvasElement.prototype.toDataURL = mime => mime === 'image/webp'
        ? 'data:image/webp;base64,'+packet.toString('base64') : png;
    const video = window.document.createElement('video');
    const first = () => new module.exports.ScreenDetailEncoder(true,true).capture(video,1000,7000,1).data;
    assert(first().startsWith('data:image/webp;'));
    packet.write('VP8 ',12); assert.equal(first(), png);
    packet.write('VP8L',12); packet.writeUInt32LE(420+(359<<14),21); assert.equal(first(), png);
    const requests = [];
    window.HTMLCanvasElement.prototype.toDataURL = mime => { requests.push(mime); return png; };
    assert.equal(first(), png); assert.deepEqual(requests, ['image/webp'], 'reuse the valid PNG an engine already encoded for an unsupported MIME');
});

it('requests high-resolution strips only from the expanded, flow-aware viewer and drops capability on disconnect or redock', t => {
    const f = fixture(t, { teacher: true, displayDetail() {} });
    const lastView = () => f.sent.filter(m => m.type === 'screen-view').at(-1);
    f.screen.setPeerOnline(true, 'student-tab-A', true, true, true);
    f.screen.toggleView(); assert.equal(lastView().tiles, undefined);
    f.screen.setExpanded(true); assert.equal(lastView().tiles, true);
    f.screen.setExpanded(false); assert.equal(lastView().tiles, undefined);
    f.screen.setConnected(false); f.screen.setConnected(true);
    f.screen.setPeerOnline(true, 'student-tab-B', true, true, false);
    f.screen.setExpanded(true); assert.equal(lastView().tiles, undefined);
});

it('does not discard the first complete refinement when an earlier baseline finishes decoding later', async t => {
    let release; const shown = [];
    const f = fixture(t, { teacher: true, preparePicture: () => new Promise(r => { release = () => r(() => {}); }), displayDetail(c) { shown.push(c); } });
    f.window.HTMLImageElement.prototype.decode = async () => {};
    Object.defineProperty(f.window.HTMLImageElement.prototype, 'naturalWidth', { get: () => 160 });
    Object.defineProperty(f.window.HTMLImageElement.prototype, 'naturalHeight', { get: () => 144 });
    f.screen.setPeerOnline(true, 'student-tab-A', true, true, true);
    f.screen.toggleView(); f.screen.setExpanded(true); f.screen.receive(state('sharing', { flow: true }));
    const ticket = f.sent.findLast(m => m.type === 'screen-window').seq;
    f.screen.receive(frame(1, { ticket }));
    f.screen.receive(frame(2, { ticket, tile: { x: 0, y: 0, width: 160, height: 144 } }));
    await tick(); const high = shown.at(-1); assert.equal(high.width, 160);
    release(); await tick(); assert.equal(shown.at(-1), high);
});

it('keeps the sharp desktop visible through a new baseline decode, bounds the handoff, and clears it on stop', async t => {
    const jobs = []; const shown = [];
    const f = fixture(t, { teacher: true, preparePicture: () => new Promise(resolve => jobs.push(() => resolve(() => {}))),
        displayDetail(canvas) { shown.push(canvas); } });
    f.window.HTMLImageElement.prototype.decode = async () => {};
    Object.defineProperty(f.window.HTMLImageElement.prototype, 'naturalWidth', { get: () => 160 });
    Object.defineProperty(f.window.HTMLImageElement.prototype, 'naturalHeight', { get: () => 144 });
    f.screen.setPeerOnline(true, 'student-tab-A', true, true, true);
    f.screen.toggleView(); f.screen.setExpanded(true); f.screen.receive(state('sharing', { flow: true }));
    const ticket = () => f.sent.findLast(m => m.type === 'screen-window').seq;
    const sendBase = (seq, name) => f.screen.receive(frame(seq, { ticket: ticket(),
        data: 'data:image/jpeg;base64,' + Buffer.from(name).toString('base64') }));
    const finishSharp = seq => f.screen.receive(frame(seq, { ticket: ticket(), tile: { x: 0, y: 0, width: 160, height: 144 } }));
    sendBase(1, 'first'); jobs.shift()(); await tick(); finishSharp(2); await tick();
    const first = shown.at(-1); assert.equal(first.width, 160);
    shown.length = 0;
    sendBase(3, 'second'); jobs.shift()(); await tick(); finishSharp(4); await tick();
    assert.equal(shown.length, 1); assert(shown[0] && shown[0] !== first, 'swap directly between complete detail surfaces');
    f.advance(500); f.screen.capture(); assert(shown.at(-1), 'a completed refinement supersedes its fallback');
    sendBase(5, 'third'); assert(shown.at(-1), 'an unread JPEG cannot expose the old preview');
    jobs.shift()(); await tick(); f.advance(500); f.screen.capture();
    assert.equal(shown.at(-1), null, 'a delayed refinement cannot hide new content indefinitely');
    finishSharp(6); await tick(); assert(shown.at(-1));
    sendBase(7, 'fourth'); f.screen.receive(state('stopped')); jobs.shift()(); await tick();
    assert.equal(shown.at(-1), null); assert.equal(f.screen.snapshot().remoteSource, null);
});

it('distinguishes a late screen ACK and a reading pause from sustained congestion', t => {
    const { window } = fixture(t);
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document });
    const pacer = new module.exports.ScreenVideoPacer();
    pacer.sent(1, 4000, 100); pacer.acknowledged(1, 155);
    pacer.sent(2, 4000, 180); pacer.acknowledged(2, 470);
    assert.equal(pacer.quality(470), 2, 'one feedback batch arriving late keeps the encoder stable');
    pacer.sent(3, 5000, 500); pacer.idle();
    assert.equal(pacer.quality(12500), 2, 'pausing to read must not leave a missing ACK from a previous video burst');
    pacer.sent(4, 18000, 12600); pacer.sent(5, 6500, 12650);
    assert.equal(pacer.quality(13300), 0, 'an outstanding video queue still cuts bitrate immediately');
    pacer.acknowledged(5, 13400);
    pacer.sent(6, 1400, 18450); pacer.acknowledged(6, 18510);
    assert.equal(pacer.quality(18520), 1, 'recovery first probes an intermediate rate');
    pacer.sent(7, 2100, 23300); pacer.acknowledged(7, 23360);
    assert.equal(pacer.quality(23380), 2, 'a sustained healthy path returns to full quality');

    const tiles = new module.exports.ScreenVideoPacer();
    tiles.sent(1, 4000, 100, true); tiles.acknowledged(1, 150, true);
    tiles.sent(2, 7000, 200, true);
    assert.equal(tiles.quality(1000, true), 0);
    tiles.acknowledged(2, 1050, true);
    for (let i = 0; i < 3; i++) {
        const t = 1700 + 220 * i;
        tiles.sent(3+i, 3600, t, true); tiles.acknowledged(3+i, t+60, true);
    }
    assert.equal(tiles.quality(2350, true), 1, 'fresh sharp tile ACKs permit a bounded intermediate probe');
    for (let i = 0; i < 6; i++) {
        const t = 2430 + 210 * i;
        tiles.sent(6+i, 6100, t, true); tiles.acknowledged(6+i, t+60, true);
    }
    assert.equal(tiles.quality(3580, true), 2, 'a recovered route can carry larger sharp tiles within seconds');
    for (let i = 0; i < 3; i++) {
        const t = 4000 + i * 360;
        tiles.sent(12 + i, 320, t, true); tiles.acknowledged(12 + i, t + 237, true);
    }
    assert.equal(tiles.quality(5000, true), 2, 'a quiet desktop waiting for normal ACK ticks keeps its reading-to-scroll capacity');
    tiles.sent(15, 320, 5100, true);
    assert.equal(tiles.quality(6500, true), 0, 'a genuinely unacknowledged keepalive still detects a blackout');

    const fast = new module.exports.ScreenVideoPacer();
    assert.equal(fast.sharpLimit(100), 18000, 'an unmeasured connection starts with ordinary screen strips');
    fast.sent(1, 400, 100, true); fast.acknowledged(1, 125, true);
    assert.equal(fast.sharpLimit(125), 18000, 'a fast tiny ACK is not evidence for large strips');
    fast.sent(2, 11000, 200, true); fast.sent(3, 13000, 233, true); fast.acknowledged(3, 290, true);
    assert.equal(fast.sharpLimit(300), 24000, 'a promptly delivered large batch qualifies one larger file strip');
    fast.sent(4, 18000, 320, true); fast.sent(5, 15000, 353, true); fast.acknowledged(5, 440, true);
    assert.equal(fast.sharpLimit(2300), 32000, 'brief reading pauses preserve the measured transfer budget');
    fast.sent(6, 31800, 2300, true); fast.sent(7, 21300, 2333, true);
    const available = fast.sharpLimit(2366);
    assert(available > 7000 && available + 1536 + 53100 <= 64000, 'the last strip still fits the outstanding budget including its envelope');
    fast.acknowledged(7, 2400, true);
    assert.equal(fast.sharpLimit(8000), 18000, 'an idle or untested route must prove its capacity again');
    fast.sent(8, 17000, 8050, true); fast.sent(9, 13000, 8090, true); fast.acknowledged(9, 8450, true);
    assert.equal(fast.sharpLimit(8450), 18000, 'a large but slow batch cannot promote file transfers');
});

it('keeps small moving controls sharp and holds scrolling text across short reading pauses', t => {
    const { window } = fixture(t);
    const code = buildSync({ entryPoints: [path.join(path.dirname(source), 'screen_detail.ts')], bundle: true, write: false, format: 'cjs' }).outputFiles[0].text;
    const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, document: window.document });
    const motion = new module.exports.ScreenMotion(160, 90);
    function sample(color) {
        const rgba = new Uint8ClampedArray(160 * 90 * 4);
        for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) {
            const i = (y * 160 + x) * 4;
            rgba[i] = rgba[i + 1] = rgba[i + 2] = color(x, y);
            rgba[i + 3] = 255;
        }
        return rgba;
    }
    const blank = sample(() => 240);
    const popup = sample((x, y) => x < 32 && y < 18 ? 50 : 240);
    motion.observe(blank, 0); motion.observe(popup, 100); motion.observe(blank, 200);
    assert(!motion.active(210), 'a flashing local patch covering 4% does not re-encode the whole desktop');
    for (let n = 0; n < 5; n++)
        motion.observe(sample((x, y) => (y + n) % 5 === 1 && x % 20 < 14 ? 50 : 240), 300 + n * 100);
    assert(motion.active(1820), 'a brief reading pause does not reset a moving desktop');
    assert(!motion.active(2900), 'a longer pause returns to the still screen');
    for (let n = 0; n < 7; n++) motion.observe(sample(() => n % 2 ? 10 : 230), 3000 + n * 100);
    assert(motion.active(3650), 'changes distributed across the screen enter motion mode');
});

function cloudPeer(f, teacher = false, snapshots = true) {
    f.screen.setPeerOnline(true, teacher ? 'student-tab-A' : 'teacher-tab-A', false, true, false, false, false, snapshots);
}

it('reports snapshot payload throughput at both endpoints only for a current authorized preview', async t => {
    const image = 'data:image/jpeg;base64,' + 'A'.repeat(5000);
    const source = fixture(t, { encode: () => image }), viewer = fixture(t, { teacher: true });
    for (const [f, teacher] of [[source, false], [viewer, true]]) {
        f.screen.setTrtc({ async setScreen() {}, async setRemoteView() {} }); cloudPeer(f, teacher);
        assert.equal(f.screen.snapshotBandwidth(), null);
    }
    source.screen.receive(request(true, { mode: 'preview', snapshots: true })); await source.screen.startSharing(); await tick();
    viewer.screen.toggleView(); viewer.screen.receive(state('sharing', { snapshots: true }));
    const frameAt = () => {
        source.screen.capture();
        const sent = source.sent.filter(msg => msg.type === 'screen-snapshot').at(-1);
        viewer.screen.receive(frame(sent.seq, { type: 'screen-snapshot', data: sent.data }));
    };
    frameAt();
    assert.equal(source.screen.snapshotBandwidth(), undefined); assert.equal(viewer.screen.snapshotBandwidth(), undefined);
    for (const f of [source, viewer]) f.advance(5000);
    frameAt();
    assert.equal(source.screen.snapshotBandwidth(), 8); assert.equal(viewer.screen.snapshotBandwidth(), 8);
    for (const f of [source, viewer]) { f.advance(11000); assert.equal(f.screen.snapshotBandwidth(), undefined); }
    source.screen.receive(request(false)); viewer.screen.toggleView();
    assert.equal(source.screen.snapshotBandwidth(), null); assert.equal(viewer.screen.snapshotBandwidth(), null);
});

it('a docked preview sends bounded screenshots at most every five seconds, and only a detached view publishes to TRTC', async t => {
    const f = fixture(t); const updates = [];
    f.screen.setTrtc({ async setScreen(track) { updates.push(track); }, async setRemoteView() {} });
    cloudPeer(f);
    // Consent must still go through the learner's own gesture, independently of the preview request.
    f.screen.receive(request(true, { mode: 'preview', snapshots: true }));
    assert.equal(f.captures.length, 0);
    await f.screen.startSharing(); await tick();
    const track = f.streams[0].track;
    const preview = () => f.screen.receive(request(true, { mode: 'preview', snapshots: true }));
    const detail = () => f.screen.receive(request(true, { mode: 'detail' }));
    const frames = () => f.sent.filter(m => m.type === 'screen-snapshot');
    f.screen.capture();
    assert.equal(frames().length, 1); assert.equal(frames()[0].data, jpeg);
    assert.deepEqual(updates, []);
    assert(f.encodes.every(e => e.width <= 640 && e.height <= 400 && e.type === 'image/jpeg'));
    for (let i = 0; i < 49; i++) { f.advance(100); preview(); f.screen.capture(); }
    assert.equal(frames().length, 1, 'heartbeats cannot accelerate pictures');
    f.advance(100); f.screen.capture(); assert.equal(frames().length, 2);
    assert(frames()[1].seq > frames()[0].seq);
    detail(); await tick(); assert.equal(updates.at(-1), track);
    f.advance(10000); f.screen.capture(); assert.equal(frames().length, 2, 'no JPEG in detail');
    preview(); await tick(); assert.equal(updates.at(-1), null);
    f.advance(5000); f.screen.capture(); assert.equal(frames().length, 3);
    assert.equal(track.stopped, 0); assert.equal(f.captures.length, 1);
    f.screen.receive(request(false)); f.advance(10000); f.screen.capture(); assert.equal(frames().length, 3);
    detail(); await tick();
    f.screen.setConnected(false); await tick(); assert.equal(updates.at(-1), null);
    f.screen.setConnected(true); cloudPeer(f); f.advance(10000); f.screen.capture();
    assert.equal(frames().length, 3); assert.equal(updates.at(-1), null, 'reconnect needs an authenticated viewing request');
    detail(); await tick(); assert.equal(updates.at(-1), track); assert.equal(f.captures.length, 1);
    track.end(); await tick(); assert.equal(updates.at(-1), null);
    assert.equal(f.screen.snapshot().sharing, false);
});

it('an older viewer cannot trigger a cloud screen publication or receive unnegotiated snapshots from a docked preview', async t => {
    const f = fixture(t); const publications = [];
    f.screen.setTrtc({ async setScreen(track) { if (track) publications.push(track); }, async setRemoteView() {} });
    cloudPeer(f, false, false);
    f.screen.receive(request(true, { mode: 'preview' }));
    await f.screen.startSharing(); f.screen.capture(); f.advance(6000); f.screen.capture();
    assert.equal(publications.length, 0); assert(!f.sent.some(m => m.type === 'screen-snapshot'));
    f.screen.receive(request(true, { mode: 'detail' })); await tick();
    assert.equal(publications.length, 1);
});

it('publishes a bounded 15 fps peer preview only while requested, restores native HD and falls back to snapshots without a second picker', async t => {
    let direct = true;
    const publications = [], constraints = [], detail = [], cloud = [];
    const f = fixture(t, {
        width: 3440, height: 1440,
        directPreview: { wanted: () => direct, ready: () => true, start: track => publications.push(track), unpublish() {} },
        wantsDirectDetail: () => true, applyConstraints: async limits => { constraints.push(limits); },
    });
    f.screen.setTrtc({ async setScreen(track) { detail.push(track); }, async setRemoteView(...args) { cloud.push(args); } });
    cloudPeer(f);
    const watch = mode => f.screen.receive(request(true, { mode, requestId: 1, snapshots: true }));
    const snapshots = () => f.sent.filter(m => m.type === 'screen-snapshot');
    watch('preview'); f.screen.capture(); await tick();
    assert.equal(f.captures.length, 0); assert.equal(publications.length, 0);
    await f.screen.startSharing(); await tick();
    const track = f.streams[0].track;
    assert.equal(f.captures[0].video.frameRate.ideal, 15);
    assert.equal(constraints.at(-1).width.max, 640); assert.equal(constraints.at(-1).height.max, 400);
    assert.equal(constraints.at(-1).frameRate.max, 15); assert.equal(publications.at(-1), track);
    for (let i = 0; i < 15; i++) { f.advance(1000); f.screen.capture(); }
    assert.equal(snapshots().length, 0); assert.deepEqual(detail, []); assert.deepEqual(cloud, []);
    watch('detail'); await tick();
    assert.equal(constraints.at(-1).width, undefined); assert.equal(constraints.at(-1).height, undefined);
    assert.equal(constraints.at(-1).frameRate.max, 30); assert.equal(detail.at(-1), track);
    watch('preview'); await tick(); assert.equal(constraints.at(-1).frameRate.max, 15); assert.equal(detail.at(-1), null);
    direct = false; f.screen.refreshPreviewRoute(); await tick(); f.screen.capture();
    assert.equal(constraints.at(-1).frameRate.max, 2); assert.equal(snapshots().length, 1);
    f.advance(4900); f.screen.capture(); assert.equal(snapshots().length, 1);
    assert.equal(f.captures.length, 1); assert.equal(track.stopped, 0);
    f.screen.receive(request(false)); f.advance(6000); f.screen.capture(); assert.equal(snapshots().length, 1);
});

it('shows the authorized live docked video, rejects delayed screenshots and never subscribes a cloud stream for the preview', async t => {
    let negotiated = true, ready = false;
    const starts = [], subscriptions = [];
    const f = fixture(t, { teacher: true, remoteVideoHost: { hidden: true },
        directPreview: { wanted: () => negotiated, ready: () => ready, start: track => starts.push(track), unpublish() {} } });
    f.screen.setTrtc({ async setScreen() {}, async setRemoteView(...args) { subscriptions.push(args); } });
    cloudPeer(f, true); f.screen.setTrtcRemote(true);
    f.screen.toggleView(); assert.equal(starts.length, 0);
    f.screen.receive(state('sharing', { snapshots: true })); assert.equal(starts.at(-1), null);
    ready = true; f.screen.refreshPreviewRoute(); await tick(); assert.equal(f.screen.snapshot().previewVisible, true);
    assert.match(f.screen.snapshot().statusText, /实时预览/); assert.doesNotMatch(f.screen.snapshot().statusText, /截图|5 秒/);
    f.screen.receive(frame(1, { type: 'screen-snapshot' })); assert.equal(f.screen.snapshot().remoteSource, null);
    assert.deepEqual(subscriptions, []);
    negotiated = false; f.screen.refreshPreviewRoute();
    f.screen.receive(frame(2, { type: 'screen-snapshot' })); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    assert.match(f.screen.snapshot().statusText, /5 秒/);
    assert.equal(f.screen.snapshot().previewVisible, false); assert.deepEqual(subscriptions, []);
    f.screen.toggleView(); assert.equal(f.screen.snapshot().previewVisible, false);
});

it('requests native portrait detail and fits oversized 9:16 captures inside the rotated 4K limits', async t => {
    const applied = [];
    const f = fixture(t, { width: 2880, height: 5120, wantsDirectDetail: () => true,
        applyConstraints: async limits => { applied.push(limits); } });
    f.screen.setTrtc({ async setScreen() {}, async setRemoteView() {} });
    cloudPeer(f);
    f.screen.receive(request(true, { mode: 'detail', requestId: 1 })); await f.screen.startSharing(); await tick();
    const capture = f.captures[0].video;
    assert.equal(capture.width, undefined); assert.equal(capture.height, undefined);
    assert.equal(applied[0].resizeMode.ideal, 'none');
    assert.equal(applied.at(-1).width.max, 2160); assert.equal(applied.at(-1).height.max, 3840);
    assert.equal(applied.at(-1).frameRate.max, 30);
});

it('docked screenshots are scoped to consent and the current peer, and a late detail subscription cannot revive after redocking', async t => {
    const host = { hidden: true }; const views = [];
    const f = fixture(t, { teacher: true, remoteVideoHost: host });
    let resolveLate; let attempt = 0;
    f.screen.setTrtc({ async setScreen() {}, async setRemoteView(kind, view) {
        views.push([kind, view]);
        if (!view) return;
        if (++attempt === 1) throw new Error('temporarily offline');
        if (attempt === 2) await new Promise(resolve => { resolveLate = resolve; });
    } });
    cloudPeer(f, true); f.screen.setTrtcRemote(true);
    const share = () => f.screen.receive(state('sharing', { snapshots: true }));
    const snapshot = (seq, extra = {}) => f.screen.receive(frame(seq, { type: 'screen-snapshot', ...extra }));
    share(); snapshot(1); assert.equal(f.screen.snapshot().remoteSource, null);
    f.screen.toggleView(); assert.equal(f.sent.at(-1).snapshots, true);
    share(); snapshot(2, { streamId: 'stale-tab' }); assert.equal(f.screen.snapshot().remoteSource, null);
    snapshot(3); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    assert.equal(views.length, 0, 'an advertised screen track never causes a paid subscription in the dock');
    f.screen.setExpanded(true); assert.equal(f.sent.at(-1).mode, 'detail'); await tick();
    assert.equal(f.screen.snapshot().trtcVisible, false);
    f.advance(2100); f.screen.capture(); await tick(); assert.equal(attempt, 2);
    f.screen.setExpanded(false); resolveLate(); await tick();
    assert.equal(host.hidden, true); assert.equal(f.screen.snapshot().trtcVisible, false);
    assert.deepEqual(views.at(-1), ['screen', null]);
    f.screen.setExpanded(true); await tick(); assert.equal(f.screen.snapshot().trtcVisible, true);
    f.screen.setExpanded(false); assert.equal(f.sent.at(-1).mode, 'preview'); await tick();
    share(); snapshot(4); assert.equal(f.screen.snapshot().remoteSource, jpeg);
    f.screen.toggleView(); snapshot(5); assert.equal(f.screen.snapshot().remoteSource, null);
    assert.equal(f.screen.snapshot().trtcVisible, false);
});

it('cloud detail marks use the existing authorized local screen and retire when the view or socket changes', async t => {
    const f = fixture(t);
    f.screen.setTrtc({ async setScreen() {}, async setRemoteView() {} });
    f.screen.setPeerOnline(true, 'teacher-tab-A', false, true, false, false, false, true, true);
    const detail = request(true, { requestId: 4, detailVersion: 6, mode: 'detail' });
    const point = { width: 1280, height: 720, packet: { strokeId: 'teacher-stroke-1', sequence: 0, phase: 'start', points: [[640, 360]] } };
    const mark = { ...detail, type: 'screen-mark', mark: point };
    f.screen.receive(detail); f.screen.receive(mark); await tick();
    assert.equal(f.screen.hasMarks(), false); assert.equal(f.captures.length, 0);
    await f.screen.startSharing();
    f.screen.receive({ ...mark, detailVersion: 5 }); f.screen.receive({ ...mark, streamId: 'other-teacher' }); await tick();
    assert.equal(f.screen.hasMarks(), false);
    f.screen.receive(mark); await tick();
    assert(f.screen.hasMarks());
    // The protocol accepted this stroke, but a geometry-free DOM cannot
    // establish where on the captured monitor its viewport is located.
    assert(!f.window.document.querySelector('[data-share-drawing-stroke]'));
    assert(!f.window.document.querySelector('aside canvas'));
    assert.equal(f.captures.length, 1); assert.equal(f.userMediaCalls, 0);
    f.screen.receive(request(true, { requestId: 4, mode: 'preview' }));
    f.screen.receive(mark); await tick();
    assert.equal(f.screen.hasMarks(), false); assert(!f.window.document.querySelector('[data-lesson-student-marks]'));
    f.screen.receive({ ...detail, detailVersion: 9 }); f.screen.receive(mark); await tick();
    assert.equal(f.screen.hasMarks(), false);
    f.screen.receive({ ...mark, detailVersion: 9 }); await tick(); assert(f.screen.hasMarks());
    f.screen.setConnected(false); assert.equal(f.screen.hasMarks(), false);
    assert(!f.window.document.querySelector('[data-lesson-student-marks]'));
    assert.equal(f.sent.filter(item => item.type === 'screen-mark').length, 0);
});
