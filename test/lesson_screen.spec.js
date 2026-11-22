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
    assert.equal(f.screen.snapshot().watching, false);
    f.block(false); f.screen.toggleView();
    assert.deepEqual(f.sent.slice(-2).map(message => message.watching), [false, true]);
    assert.equal(f.screen.snapshot().watching, true);
});

function fixture(t, options = {}) {
    const dom = new JSDOM('<main>课堂</main>', { url: 'https://onebyone.test/', pretendToBeVisual: true });
    const { window } = dom;
    const sent = []; const captures = []; const streams = []; const encodes = []; const draws = [];
    const resolvers = []; const previews = [];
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
        HTMLVideoElement: window.HTMLVideoElement, Image: window.Image, console,
        Date: fixtureDate,
        setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
        setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),
    });
    const screen = module.exports.mountLessonScreen({ uid: options.teacher ? lesson.teacherUid : lesson.studentUid }, {
        send(message) { if (blocked) return false; sent.push(message); return true; },
        openGuide(settings) {
            const preview = { ...settings, closed: false, close() { this.closed = true; } };
            previews.push(preview);
            if (!options.manualPreview) settings.onConfirm();
            return preview;
        },
        canSendPicture: options.canSendPicture,
        preparePicture: options.preparePicture,
        displayDetail: options.displayDetail,
        onChange() { changes++; },
    });
    screen.start(lesson); screen.setConnected(true); screen.setPeerOnline(true);
    t.after(() => { screen.dispose(); window.close(); });
    return { screen, window, sent, captures, streams, encodes, draws, previews, resolve: () => resolvers.shift()?.(),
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

it('a teacher request keeps devices idle until a learner reviews the steps and confirms in a fresh click', async t => {
    const f = fixture(t, { manualPreview: true });
    await f.screen.startSharing(); assert.equal(f.captures.length, 0, 'cannot share without teacher request');
    f.screen.receive(request());
    assert.equal(f.captures.length, 0); assert.equal(f.screen.snapshot().requested, true);
    const pending = f.screen.startSharing();
    assert.equal(f.captures.length, 0); assert.equal(f.previews[0].previewLessonDevices, false);
    f.previews[0].onConfirm();
    assert.equal(f.captures.length, 1, 'picker call must retain transient click activation');
    await pending;
    assert.equal(f.captures[0].audio, false);
    assert.equal(f.captures[0].video.displaySurface, 'monitor');
    assert.equal(f.screen.snapshot().sharing, true);
    assert(f.sent.some(message => message.type === 'screen-state' && message.state === 'sharing'));
    assert.equal(f.userMediaCalls, 0);
});

it('skipping the entry walkthrough opens no device, and withdrawn or expired requests cannot open a picker', async t => {
    const f = fixture(t, { manualPreview: true }); f.screen.stop();
    const entry = f.screen.prepareEntryScreen(lesson);
    assert.equal(f.previews[0].previewLessonDevices, true);
    const admitted = f.screen.start(lesson, entry); f.previews[0].onSkip(); await admitted;
    assert.equal(f.screen.snapshot().starting, false); assert.equal(f.screen.snapshot().sharing, false);
    f.screen.setConnected(true); f.screen.setPeerOnline(true); f.screen.receive(request());
    const pending = f.screen.startSharing(); const guide = f.previews.at(-1);
    f.screen.receive(request(false)); await pending;
    assert.equal(guide.closed, true); guide.onConfirm(); assert.equal(f.captures.length, 0);
    f.screen.stop(); f.screen.prepareEntryScreen(lesson); f.screen.stop();
    assert.equal(f.previews.at(-1).closed, true);
    f.previews.at(-1).onConfirm(); assert.equal(f.captures.length, 0);
});

it('a join picker resolving after cancellation or for different participants releases its desktop track', async t => {
    const f = fixture(t, { delayed: true });
    f.screen.stop();
    const failedJoin = f.screen.prepareEntryScreen(lesson);
    failedJoin.cancel(); f.resolve(); await tick();
    assert(f.streams[0].track.stopped);
    const differentTeacher = f.screen.prepareEntryScreen(lesson);
    f.screen.start({ ...lesson, teacherUid: lesson.teacherUid + 1 }, differentTeacher);
    f.resolve(); await tick();
    assert(f.streams[1].track.stopped);
    assert.equal(f.screen.snapshot().sharing, false);
    assert.equal(f.sent.filter(message => message.type === 'screen').length, 0);
});

it('a learner can retry a cancelled join picker before the teacher arrives and revoke it on leaving', async t => {
    const options = { denied: true }; const f = fixture(t, options);
    f.screen.stop();
    await f.screen.start(lesson, f.screen.prepareEntryScreen(lesson));
    assert.equal(f.screen.snapshot().entryRetry, true);
    assert.equal(f.screen.snapshot().sharing, false);
    options.denied = false;
    await f.screen.startSharing();
    assert.equal(f.screen.snapshot().sharing, true);
    assert.equal(f.screen.snapshot().entryRetry, false);
    f.screen.capture(); assert.equal(f.sent.filter(message => message.type === 'screen').length, 0);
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

it('explicit learner stop and disposal close tracks and prevent late messages from resuming capture', async t => {
    const f = fixture(t); f.screen.receive(request()); await f.screen.startSharing(); f.screen.stopSharing();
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
