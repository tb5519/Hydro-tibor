const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const esbuild = require('esbuild');

const dir = path.join(__dirname, '../packages/ui-default/components/lesson');
const { code } = esbuild.transformSync(fs.readFileSync(path.join(dir, 'trtc.ts'), 'utf8'), { loader: 'ts', format: 'cjs' });
const moduleBox = { exports: {} };
vm.runInNewContext(code, { module: moduleBox, exports: moduleBox.exports, setTimeout, clearTimeout, Date });
const { createLessonTrtc } = moduleBox.exports;
const ticket = { sdkAppId: 1, userId: 'teacher', peerUserId: 'student', userSig: 'signature',
    strRoomId: 'class-1', privateMapKey: 'private', expiresAt: Date.now() + 600000 };

function fakeSdk() {
    const clients = [];
    const sdk = { EVENT: new Proxy({}, { get: (_t, k) => k }), TYPE: {
        SCENE_RTC: 'rtc', STREAM_TYPE_MAIN: 'main', STREAM_TYPE_SUB: 'sub', QOS_PREFERENCE_CLEAR: 'clear', QOS_PREFERENCE_SMOOTH: 'smooth',
    }, create() {
        const listeners = new Map();
        const calls = [];
        const client = { calls, on: (key, handler) => listeners.set(key, handler), off: () => listeners.clear(),
            emit: (key, event) => listeners.get(key)?.(event), count: (key) => calls.filter(([action]) => key === action).length };
        for (const action of ['enterRoom', 'exitRoom', 'destroy', 'startLocalAudio', 'stopLocalAudio', 'updateLocalAudio',
            'startLocalVideo', 'updateLocalVideo', 'stopLocalVideo', 'startScreenShare', 'updateScreenShare', 'stopScreenShare',
            'startRemoteVideo', 'stopRemoteVideo', 'updateRemoteVideo', 'muteRemoteAudio']) {
            client[action] = async (...args) => { calls.push([action, ...args]); };
        }
        clients.push(client); return client;
    } };
    return { clients, sdk };
}
function track() {
    return { readyState: 'live', contentHint: '', getSettings: () => ({ width: 480, height: 270 }),
        async applyConstraints(constraints) { this.constraints = constraints; },
        clone() { this.copy = track(); return this.copy; }, stop() { this.readyState = 'ended'; } };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('Tencent desktop diagnostics select only this peer’s substream and discard old stats across reconnects', async () => {
    const { clients, sdk } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    const cxt = direction => rtc.screenBandwidth(direction);
    assert.equal(cxt('send'), null);
    await rtc.join(ticket); await rtc.setScreen(track()); await rtc.setRemoteView('screen', {});
    const [c] = clients; c.emit('REMOTE_VIDEO_AVAILABLE', { userId: 'student', streamType: 'sub' }); await tick();
    assert.equal(cxt('send'), undefined); assert.equal(cxt('receive'), undefined);
    const stats = { localStatistics: { video: [{ videoType: 'big', bitrate: 100 }, { videoType: 'sub', bitrate: 301.5 }] },
        remoteStatistics: [{ userId: 'other', video: [{ videoType: 'sub', bitrate: 989 }] },
            { userId: 'student', video: [{ videoType: 'sub', bitrate: 0 }] }] };
    c.emit('STATISTICS', stats); assert.equal(cxt('send'), 302); assert.equal(cxt('receive'), 0);
    c.emit('CONNECTION_STATE_CHANGED', { state: 'RECONNECTING' });
    assert.equal(cxt('send'), null);
    c.emit('CONNECTION_STATE_CHANGED', { state: 'CONNECTED' }); await tick();
    assert.equal(cxt('send'), undefined);
    c.emit('STATISTICS', { localStatistics: { video: [{ videoType: 'small', bitrate: 130 }] }, remoteStatistics: [] });
    assert.equal(cxt('send'), undefined); assert.equal(cxt('receive'), undefined);
    c.emit('STATISTICS', stats);
    await rtc.setScreen(null); await rtc.setRemoteView('screen', null);
    assert.equal(cxt('send'), null); assert.equal(cxt('receive'), null);
    await rtc.dispose();
});

test('vendored SDK matches the fixed official standalone release', () => {
    const js = fs.readFileSync(path.join(dir, 'vendor/trtc-sdk-v5.21.2.js'));
    assert.equal(crypto.createHash('sha256').update(js).digest('hex'),
        'ea70df9a87bcbb9a0659f16878974416c8d06a5d3ba02acf8a321608518cc921');
});

test('camera and high-detail screen publish independently, and stopping a screen releases only its clone', async () => {
    const { clients, sdk } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    const [audio, camera, screen] = [track(), track(), track()];
    await rtc.setAudio(audio); await rtc.setCamera(camera); await rtc.setScreen(screen); await rtc.join(ticket);
    const [c] = clients;
    const config = (key) => c.calls.find(([action]) => action === key)[1];
    assert.equal(config('enterRoom').privateMapKey, ticket.privateMapKey);
    assert.equal(config('enterRoom').autoReceiveAudio, false);
    assert.equal(config('startLocalAudio').option.audioTrack, audio.copy);
    assert.equal(config('startLocalVideo').option.profile.frameRate, 30);
    assert.equal(config('startScreenShare').streamType, 'sub');
    const detail = config('startScreenShare').option;
    await rtc.setScreen(screen); assert.equal(c.count('updateScreenShare'), 0);
    assert.equal(detail.profile.width, 1920); assert.equal(detail.profile.frameRate, 30);
    assert.equal(screen.copy.constraints.width.ideal, 1920); assert.equal(screen.copy.constraints.frameRate.ideal, 30);
    assert.equal(detail.qosPreference, 'clear'); assert.equal(c.count('startScreenShare'), 1);
    await rtc.setScreen(null);
    assert.equal(screen.copy.readyState, 'ended'); assert.equal(screen.readyState, 'live');
    assert.equal(camera.copy.readyState, 'live'); assert.equal(c.count('stopLocalVideo'), 0);
    await rtc.join({ ...ticket, userSig: 'refreshed' });
    assert.equal(c.count('enterRoom'), 1);
    await rtc.dispose(); assert.equal(c.count('exitRoom'), 1); assert.equal(c.count('destroy'), 1);
    assert.equal(camera.copy.readyState, 'ended'); assert.equal(audio.copy.readyState, 'ended');
    assert.equal(camera.readyState, 'live'); assert.equal(audio.readyState, 'live');
});

test('only specified peer is subscribed, audio can suspend separately, and Safari playback resumes in a user gesture', async () => {
    const { clients, sdk } = fakeSdk();
    const blocked = []; const videos = []; const connection = [];
    const rtc = createLessonTrtc({ onConnection: (v) => connection.push(v), onAutoplayBlocked: (v) => blocked.push(v),
        onRemoteVideo: (k, v) => videos.push([k, v]) }, async () => sdk);
    await rtc.join(ticket); const [c] = clients;
    const camera = {}; const dock = {}; const floating = {};
    await rtc.setRemoteView('camera', camera); await rtc.setRemoteView('screen', dock);
    for (const id of ['stranger', 'student']) {
        c.emit('REMOTE_AUDIO_AVAILABLE', { userId: id });
        for (const streamType of ['main', 'sub']) c.emit('REMOTE_VIDEO_AVAILABLE', { userId: id, streamType });
    }
    await tick();
    assert.equal(c.count('startRemoteVideo'), 2);
    for (const [, playback] of c.calls.filter(([action]) => action === 'startRemoteVideo')) {
        assert.equal(playback.option.fillMode, 'contain', 'the entire remote camera and desktop stay visible');
    }
    assert.equal(c.count('muteRemoteAudio'), 1);
    assert.deepEqual(c.calls.find(([action]) => action === 'muteRemoteAudio').slice(1), ['student', false]);
    assert.deepEqual(videos, [['camera', true], ['screen', true]]);
    await rtc.setRemoteAudioMuted(true); await rtc.setRemoteAudioMuted(false);
    assert.deepEqual(c.calls.filter(([action]) => action === 'muteRemoteAudio').map((v) => v[2]), [false, true, false]);
    await rtc.setRemoteView('screen', floating);
    assert.equal(c.calls.find(([action]) => action === 'updateRemoteVideo')[1].view, floating);
    let resumes = 0; c.emit('AUTOPLAY_FAILED', { userId: 'student', mediaType: 'audio', resume: () => { resumes++; return Promise.resolve(); } });
    const unlock = rtc.resumePlayback(); assert.equal(resumes, 1); await unlock;
    assert.deepEqual(blocked, [true], 'SDK resume can resolve before audio actually plays');
    c.emit('AUDIO_PLAY_STATE_CHANGED', { userId: 'student', state: 'PLAYING' });
    assert.deepEqual(blocked, [true, false]);
    c.emit('CONNECTION_STATE_CHANGED', { state: 'CONNECTING', isReconnecting: true });
    c.emit('CONNECTION_STATE_CHANGED', { state: 'CONNECTED' });
    assert.equal(connection.at(-1), 'connected'); assert.equal(clients.length, 1);
    c.emit('REMOTE_USER_EXIT', { userId: 'student' }); await tick();
    assert.deepEqual(videos.slice(-2), [['camera', false], ['screen', false]]);
    await rtc.dispose();
});

test('screen, camera and speech policy refusals are independent and withdrawn publications cannot leave sound alerts', async () => {
    const { clients, sdk } = fakeSdk();
    const events = []; const resumed = [];
    const rtc = createLessonTrtc({ onAutoplayBlocked: (blocked, kind) => events.push([kind, blocked]) }, async () => sdk);
    await rtc.join(ticket); const [c] = clients;
    await rtc.setRemoteView('camera', {}); await rtc.setRemoteView('screen', {});
    const block = (mediaType, userId = 'student') => c.emit('AUTOPLAY_FAILED', { userId, mediaType,
        resume: async () => { resumed.push(mediaType); } });
    block('audio'); block('video', 'teacher');
    c.emit('REMOTE_AUDIO_AVAILABLE', { userId: 'student' });
    block('audio', ''); block('audio', 'stranger'); block('screen'); block('video'); block('audio');
    assert.deepEqual(events, [['screen', true], ['camera', true], ['audio', true]]);
    await rtc.resumePlayback();
    assert.deepEqual(resumed, ['screen', 'video', 'audio']);
    c.emit('VIDEO_PLAY_STATE_CHANGED', { userId: 'student', state: 'PLAYING', streamType: 'sub' });
    c.emit('REMOTE_AUDIO_UNAVAILABLE', { userId: 'student' });
    await rtc.setRemoteView('camera', null);
    assert.deepEqual(events.slice(3), [['screen', false], ['audio', false], ['camera', false]]);
    c.emit('REMOTE_AUDIO_AVAILABLE', { userId: 'student' }); block('audio');
    await rtc.setRemoteAudioMuted(true); block('audio');
    assert.deepEqual(events.slice(6), [['audio', true], ['audio', false]]);
    await rtc.resumePlayback(); assert.equal(resumed.length, 3);
    await rtc.dispose();
});

test('loss reconnects with the newest ticket, while disposal during a pending SDK load prevents entry', async () => {
    const { clients, sdk } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    await rtc.join(ticket);
    await rtc.join({ ...ticket, userSig: 'new-valid' });
    clients[0].emit('CONNECTION_STATE_CHANGED', { state: 'DISCONNECTED' });
    await new Promise((resolve) => setTimeout(resolve, 1120));
    assert.equal(clients.length, 2);
    assert.equal(clients[1].calls.find(([action]) => action === 'enterRoom')[1].userSig, 'new-valid');
    await rtc.dispose();
    let resolve; const load = new Promise((done) => { resolve = done; });
    const slow = createLessonTrtc({}, () => load);
    const joining = slow.join(ticket); await tick();
    const closing = slow.dispose(); resolve(sdk);
    await Promise.all([joining, closing]); assert.equal(clients.length, 2);
    const invalid = createLessonTrtc({}, async () => sdk);
    await assert.rejects(invalid.join({ ...ticket, expiresAt: 0 }));
    assert.equal(clients.length, 2);
});

test('SDK terminal reconnect failure uses refreshed credentials and a kicked device stays out on renewal', async () => {
    const { clients, sdk } = fakeSdk();
    const errors = [];
    const rtc = createLessonTrtc({ onError: (e) => errors.push(e) }, async () => sdk);
    await rtc.join(ticket);
    await rtc.join({ ...ticket, userSig: 'second' });
    clients[0].emit('ERROR', { code: 5500, extraCode: 5502 });
    await new Promise((resolve) => setTimeout(resolve, 1120));
    assert.equal(clients[1].calls.find(([key]) => key === 'enterRoom')[1].userSig, 'second');
    clients[1].emit('KICKED_OUT', { reason: 'duplicate-entry' });
    await rtc.join({ ...ticket, userSig: 'third' });
    assert.equal(clients.length, 2);
    assert.equal(errors.length, 1);
    await rtc.dispose();
});

test('retrying a missed desktop availability event subscribes once and reliably releases the screen', async t => {
    const { sdk, clients } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    t.after(() => rtc.dispose());
    await rtc.join(ticket);
    const view = {};
    await rtc.setRemoteView('screen', view);
    assert.equal(clients[0].count('startRemoteVideo'), 0);
    await rtc.retryRemoteScreen();
    await rtc.setRemoteView('screen', view);
    assert.equal(clients[0].count('startRemoteVideo'), 1);
    await rtc.setRemoteView('screen', null);
    const stopped = clients[0].calls.filter(([call]) => call === 'stopRemoteVideo');
    assert.deepEqual(stopped.map(([, v]) => [v.userId, v.streamType]), [['student', 'sub']]);
});

test('initial network timeout retries, and leaving releases a pending capture before the network responds', async () => {
    const { clients, sdk } = fakeSdk();
    const original = sdk.create;
    sdk.create = () => {
        const client = original();
        if (clients.length === 1) client.enterRoom = async () => { throw Object.assign(Error('private input'), { code: 5400, extraCode: -10016 }); };
        return client;
    };
    const rtc = createLessonTrtc({}, async () => sdk);
    await assert.rejects(rtc.join(ticket), (e) => e.message.includes('-10016') && !e.message.includes('private input'));
    await new Promise((resolve) => setTimeout(resolve, 1120));
    assert.equal(clients.length, 2);
    let unblock;
    clients[1].startLocalAudio = () => new Promise((r) => { unblock = r; });
    const mic = track(); const publishing = rtc.setAudio(mic);
    await tick(); assert.equal(mic.copy.readyState, 'live');
    const closing = rtc.dispose();
    assert.equal(mic.copy.readyState, 'ended'); assert.equal(mic.readyState, 'live');
    unblock(); await Promise.all([publishing, closing]);
});

test('revoking a medium immediately stops its published and pending clones and permits an immediate fresh grant', async () => {
    const { clients, sdk } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    await rtc.join(ticket);
    const [client] = clients;
    const camera = track(); const mic = track(); const screen = track(); const replacement = track();
    await rtc.setCamera(camera); await rtc.setAudio(mic); await rtc.setScreen(screen);
    let finish;
    client.updateScreenShare = () => new Promise(resolve => { finish = resolve; });
    const publishing = rtc.setScreen(replacement);
    await tick();
    const oldCopy = screen.copy; const pendingCopy = replacement.copy;
    assert.equal(pendingCopy.readyState, 'live');
    const withdrawing = rtc.setScreen(null);
    assert.equal(oldCopy.readyState, 'ended'); assert.equal(pendingCopy.readyState, 'ended');
    assert.equal(camera.copy.readyState, 'live'); assert.equal(mic.copy.readyState, 'live');
    assert.equal(replacement.readyState, 'live');
    const muted = rtc.setAudio(null); const cameraOff = rtc.setCamera(null);
    assert.equal(mic.copy.readyState, 'ended'); assert.equal(camera.copy.readyState, 'ended');
    const reopening = rtc.setScreen(replacement);
    finish(); await Promise.all([publishing, withdrawing, muted, cameraOff, reopening]);
    assert.notEqual(replacement.copy, pendingCopy); assert.equal(replacement.copy.readyState, 'live');
    assert.equal(client.count('startScreenShare'), 2); assert.equal(client.count('stopScreenShare'), 1);
    assert.equal(client.count('stopLocalAudio'), 1); assert.equal(client.count('stopLocalVideo'), 1);
    await rtc.dispose();
});

test('teacher and learner see both shared desktops independently, including changes during reconnect', async t => {
    const { sdk, clients } = fakeSdk();
    const members = new Map();
    const create = sdk.create;
    sdk.create = () => {
        const client = create(); let id; let sending = false;
        const notify = (dest, sender, live) => dest.emit(live ? 'REMOTE_VIDEO_AVAILABLE' : 'REMOTE_VIDEO_UNAVAILABLE',
            { userId: sender, streamType: 'sub' });
        const publish = live => {
            sending = live;
            for (const [other, peer] of members) if (other !== id) notify(peer, id, live);
        };
        for (const [name, effect] of Object.entries({
            enterRoom({ userId }) {
                id = userId; members.set(id, client);
                for (const [other, peer] of members) if (other !== id && peer.isSending()) notify(client, other, true);
            },
            startScreenShare: () => publish(true), stopScreenShare: () => publish(false),
            exitRoom() { if (sending) publish(false); members.delete(id); },
        })) {
            const call = client[name];
            client[name] = async (...args) => { await call(...args); effect(...args); };
        }
        client.isSending = () => sending;
        return client;
    };
    const teacher = createLessonTrtc({ screenPublisher: 'teacher' }, async () => sdk);
    const learner = createLessonTrtc({}, async () => sdk);
    t.after(async () => { await teacher.dispose(); await learner.dispose(); });
    const teacherMonitor = track(); const learnerMonitor = track();
    teacherMonitor.getSettings = learnerMonitor.getSettings = () => ({ width: 2880, height: 1800 });
    const teacherHost = {}, learnerHost = {};
    await Promise.all([teacher.join(ticket), learner.join({ ...ticket, userId: 'student', peerUserId: 'teacher' })]);
    await Promise.all([teacher.setRemoteView('screen', teacherHost), learner.setRemoteView('screen', learnerHost)]);
    await Promise.all([teacher.setScreen(teacherMonitor), learner.setScreen(learnerMonitor)]);
    await tick();
    const [a, b] = clients;
    const last = (client, action) => client.calls.filter(c => c[0] === action).at(-1)?.[1];
    assert.equal(last(a, 'startRemoteVideo').view, teacherHost); assert.equal(last(a, 'startRemoteVideo').userId, 'student');
    assert.equal(last(b, 'startRemoteVideo').view, learnerHost); assert.equal(last(b, 'startRemoteVideo').userId, 'teacher');
    const profile = client => ({ ...last(client, 'startScreenShare').option.profile });
    assert.deepEqual(profile(a), { width: 1728, height: 1080, frameRate: 30, bitrate: 5400 });
    assert.deepEqual(profile(b), { width: 1920, height: 1200, frameRate: 30, bitrate: 4608 });
    a.emit('CONNECTION_STATE_CHANGED', { state: 'DISCONNECTED' });
    await teacher.setScreen(null);
    assert.equal(teacherMonitor.copy.readyState, 'ended');
    a.emit('CONNECTION_STATE_CHANGED', { state: 'RECONNECTED' });
    await tick();
    assert.equal(a.isSending(), false); assert.equal(b.isSending(), true);
    assert.equal(learnerMonitor.copy.readyState, 'live'); assert.equal(a.count('stopRemoteVideo'), 0);

    teacherMonitor.getSettings = () => ({ width: 3840, height: 2160 });
    await teacher.setScreen(teacherMonitor); await tick();
    assert.deepEqual(profile(a), { width: 1920, height: 1080, frameRate: 30, bitrate: 6000 });
    b.emit('CONNECTION_STATE_CHANGED', { state: 'DISCONNECTED' });
    await learner.join({ ...ticket, userId: 'student', peerUserId: 'teacher', userSig: 'renewed' });
    await tick();
    const fresh = clients[2]; assert.equal(last(fresh, 'enterRoom').userSig, 'renewed');
    assert.equal(fresh.isSending(), true); assert.equal(last(fresh, 'startRemoteVideo').view, learnerHost);
    assert.equal(last(a, 'startRemoteVideo').view, teacherHost);
    await learner.setRemoteView('screen', null); await learner.setScreen(null);
    assert.equal(fresh.isSending(), false); assert.equal(a.isSending(), true);
    assert.equal(last(fresh, 'stopRemoteVideo').userId, 'teacher'); assert.equal(teacherMonitor.copy.readyState, 'live');
});

test('teacher screen preserves native glyph pixels on a smaller monitor and sharpness policy across replacement', async t => {
    const { clients, sdk } = fakeSdk();
    const teacher = createLessonTrtc({ screenPublisher: 'teacher' }, async () => sdk);
    t.after(() => teacher.dispose());
    await teacher.join(ticket);
    const small = track();
    small.getSettings = () => ({ width: 1366, height: 768 });
    await teacher.setScreen(small);
    const option = clients[0].calls.find(([action]) => action === 'startScreenShare')[1].option;
    assert.deepEqual({ ...option.profile }, { width: 1366, height: 768, frameRate: 30, bitrate: 3036 });
    assert.equal(small.copy.constraints.width.ideal, 1366);
    assert.equal(small.copy.contentHint, 'detail');
    assert.equal(option.qosPreference, 'clear');

    const retina = track();
    retina.getSettings = () => ({ width: 3024, height: 1964 });
    await teacher.setScreen(retina);
    const replacement = clients[0].calls.find(([action]) => action === 'updateScreenShare')[1].option;
    assert.equal(replacement.profile.height, 1080);
    assert.equal(replacement.profile.width, 1662);
    assert.equal(replacement.qosPreference, 'clear');
    assert.equal(retina.copy.constraints.height.ideal, 1080);
});

test('an upgraded screen-only room waits for real microphone publication and paired audio playback', async t => {
    const { sdk, clients } = fakeSdk();
    const primary = [], remote = [];
    const rtc = createLessonTrtc({ onPrimaryReady: b => primary.push(b), onRemoteAudioReady: b => remote.push(b) }, async () => sdk);
    t.after(() => rtc.dispose());
    await rtc.setRemoteAudioMuted(true);
    await rtc.setScreen(track()); await rtc.join(ticket);
    const [client] = clients;
    assert.deepEqual(primary, [true]); // Joined a screen-only room; no primary media requested.
    const microphone = track();
    const capture = rtc.setAudio(microphone);
    assert.deepEqual(primary, [true, false], 'new microphone immediately invalidates earlier readiness');
    await capture;
    client.emit('CONNECTION_STATE_CHANGED', { state: 'CONNECTED' });
    assert.equal(primary.at(-1), false, 'enterRoom and successful startLocalAudio are insufficient');
    client.emit('PUBLISH_STATE_CHANGED', { mediaType: 'screen', state: 'started' });
    assert.equal(primary.at(-1), false);
    client.emit('PUBLISH_STATE_CHANGED', { mediaType: 'audio', state: 'started' });
    assert.equal(primary.at(-1), true);
    client.emit('REMOTE_AUDIO_AVAILABLE', { userId: 'student' }); await tick();
    await rtc.setRemoteAudioMuted(false);
    client.emit('AUDIO_PLAY_STATE_CHANGED', { userId: 'other', state: 'PLAYING' });
    assert.deepEqual(remote, []);
    client.emit('AUDIO_PLAY_STATE_CHANGED', { userId: 'student', state: 'PLAYING' });
    assert.deepEqual(remote, [true]);
    client.emit('AUTOPLAY_FAILED', { userId: 'student', mediaType: 'audio', resume: async () => {} });
    assert.equal(remote.at(-1), false);
    client.emit('AUDIO_PLAY_STATE_CHANGED', { userId: 'student', state: 'PLAYING' });
    assert.equal(remote.at(-1), true);
    client.emit('REMOTE_AUDIO_UNAVAILABLE', { userId: 'student' }); await tick();
    assert.equal(remote.at(-1), false);
    assert.equal(client.count('startScreenShare'), 1);
    assert.equal(client.count('stopScreenShare'), 0);
});

test('transient microphone publication and peer unmute failures recover without a new room or a new grant', async t => {
    const { sdk, clients } = fakeSdk();
    const primary = [], remote = [];
    const rtc = createLessonTrtc({ onPrimaryReady: b => primary.push(b), onRemoteAudioReady: b => remote.push(b) }, async () => sdk);
    t.after(() => rtc.dispose());
    await rtc.join(ticket); const [client] = clients;
    let publications = 0, subscriptions = 0;
    client.startLocalAudio = async () => {
        if (++publications === 1) throw Error('temporary failure');
        client.emit('PUBLISH_STATE_CHANGED', { mediaType: 'audio', state: 'started' });
    };
    client.muteRemoteAudio = async () => {
        if (++subscriptions === 1) throw Error('temporary failure');
        client.emit('AUDIO_PLAY_STATE_CHANGED', { userId: 'student', state: 'PLAYING' });
    };
    const microphone = track();
    await assert.rejects(rtc.setAudio(microphone));
    client.emit('REMOTE_AUDIO_AVAILABLE', { userId: 'student' });
    await tick();
    assert.deepEqual([primary.at(-1), remote.at(-1)], [false, undefined]);
    await new Promise(resolve => setTimeout(resolve, 1250));
    assert.deepEqual([publications, subscriptions], [2, 2]);
    assert.deepEqual([primary.at(-1), remote.at(-1)], [true, true]);
    assert.equal(client.count('enterRoom'), 1); assert.equal(microphone.readyState, 'live');
    client.emit('PUBLISH_STATE_CHANGED', { mediaType: 'audio', state: 'stopped', reason: 'error' });
    assert.equal(primary.at(-1), false);
    await rtc.setAudio(null); await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(publications, 2, 'withdrawing a grant cancels a pending republish');
    assert.equal(microphone.copy.readyState, 'ended');
});

test('a failed screen subscription recovers without a second availability notification', async t => {
    const { sdk, clients } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    t.after(() => rtc.dispose());
    await rtc.join(ticket);
    const [client] = clients;
    const host = {};
    await rtc.setRemoteView('screen', host);
    let attempts = 0;
    let resolveFrame;
    const subscribed = new Promise(resolve => { resolveFrame = resolve; });
    client.startRemoteVideo = async ({ userId, streamType, view }) => {
        if (++attempts === 1) throw new Error('peer is temporarily unavailable');
        resolveFrame({ userId, streamType, view });
    };
    client.emit('REMOTE_VIDEO_AVAILABLE', { userId: 'student', streamType: 'sub' });
    let timer;
    t.after(() => clearTimeout(timer));
    const result = await Promise.race([subscribed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('the screen subscription was never retried')), 5000);
    })]);
    assert.equal(result.view, host); assert.equal(result.userId, 'student'); assert.equal(result.streamType, 'sub');
    assert.equal(client.count('enterRoom'), 1);
});

test('withdrawing a failed teacher publication cancels retries using the old grant', async t => {
    const { sdk, clients } = fakeSdk();
    const rtc = createLessonTrtc({ screenPublisher: 'teacher' }, async () => sdk);
    t.after(() => rtc.dispose());
    await rtc.join(ticket);
    let attempts = 0;
    clients[0].startScreenShare = async () => { attempts++; throw new Error('temporary error'); };
    const monitor = track();
    await rtc.setScreen(monitor).catch(() => {});
    assert.equal(attempts, 1); assert.equal(monitor.copy.readyState, 'ended');
    await rtc.setScreen(null);
    await new Promise(resolve => setTimeout(resolve, 1400));
    assert.equal(attempts, 1);
    assert.equal(monitor.readyState, 'live');
    assert.equal(clients[0].count('enterRoom'), 1);
});

test('usage reports joined-only, actual screen subscriptions, received pixels and disconnects independently', async () => {
    const { clients, sdk } = fakeSdk();
    const rtc = createLessonTrtc({}, async () => sdk);
    const snapshot = () => JSON.parse(JSON.stringify(rtc.usage()));
    const joined = { trtcJoined: true, trtcAv: false, trtcScreen: false, trtcCameraPixels: 0, trtcScreenPixels: 0 };
    assert.equal(snapshot(), null);
    await rtc.join(ticket);
    assert.deepEqual(snapshot(), joined);
    const [client] = clients;
    const video = { videoWidth: 0, videoHeight: 0 };
    const host = { querySelector: (tag) => tag === 'video' ? video : null };
    await rtc.setRemoteView('screen', host);
    assert.deepEqual(snapshot(), joined);
    client.emit('REMOTE_VIDEO_AVAILABLE', { userId: 'student', streamType: 'sub' });
    await tick();
    assert.equal(snapshot().trtcScreenPixels, -1);
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    assert.deepEqual(snapshot(), { ...joined, trtcScreen: true, trtcScreenPixels: 1920 * 1080 });
    await rtc.setCamera(track());
    assert.equal(snapshot().trtcAv, true);
    await rtc.setRemoteView('screen', null);
    assert.equal(snapshot().trtcScreen, false);
    assert.equal(snapshot().trtcScreenPixels, 0);
    await rtc.setCamera(null);
    assert.deepEqual(snapshot(), joined);
    client.emit('CONNECTION_STATE_CHANGED', { state: 'CONNECTING', isReconnecting: true });
    assert.equal(snapshot(), null);
    await rtc.dispose();
    assert.equal(snapshot(), null);
});

test('poor Tencent uplink or downlink gives the independent direct desktop a chance to yield bandwidth', async () => {
    const { clients, sdk } = fakeSdk();
    let pressure = 0;
    const rtc = createLessonTrtc({ onNetworkPressure: () => { pressure++; } }, async () => sdk);
    await rtc.join(ticket);
    for (const [uplinkNetworkQuality, downlinkNetworkQuality] of [[0, 1], [3, 2], [4, 1], [1, 5]]) {
        clients[0].emit('NETWORK_QUALITY', { uplinkNetworkQuality, downlinkNetworkQuality });
    }
    assert.equal(pressure, 2);
    await rtc.dispose();
});

test('slow AV and HD setup share just the SDK import and retry a failed download before real entry', async () => {
    const { code: dynamic } = esbuild.transformSync(fs.readFileSync(path.join(dir, 'trtc.ts'), 'utf8'), {
        loader: 'ts', format: 'cjs', supported: { 'dynamic-import': false },
    });
    const { clients, sdk } = fakeSdk();
    let downloads = 0;
    const mod = { exports: {} };
    vm.runInNewContext(dynamic, {
        module: mod, exports: mod.exports, setTimeout, clearTimeout, Date,
        require(name) {
            assert.match(name, /trtc-sdk-v5/);
            if (++downloads === 1) throw Error('offline');
            return sdk;
        },
    });
    const { prepareLessonTrtc, createLessonTrtc: factory } = mod.exports;
    assert.equal(downloads, 0);
    prepareLessonTrtc(); prepareLessonTrtc(); await tick();
    assert.equal(downloads, 1);
    prepareLessonTrtc(); prepareLessonTrtc(); await tick();
    assert.equal(downloads, 2);
    assert.equal(clients.length, 0);
    const rtc = factory({});
    await rtc.join(ticket);
    assert.equal(downloads, 2);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].count('enterRoom'), 1);
    await rtc.dispose();
});
