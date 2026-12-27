const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const esbuild = require('esbuild');

const source = path.join(__dirname, '../packages/ui-default/components/lesson/direct.ts');
const code = esbuild.buildSync({ entryPoints: [source], write: false, bundle: true, format: 'cjs' }).outputFiles[0].text;
const turn = () => new Promise((resolve) => setImmediate(resolve));
function microphone(kind = 'audio') {
    const listeners = new Map();
    return { kind, readyState: 'live', enabled: true, muted: false,
        addEventListener(event, fn) { listeners.set(event, fn); }, removeEventListener(event) { listeners.delete(event); },
        pause(value) { this.muted = value; listeners.get(value ? 'mute' : 'unmute')?.(); },
        stop() { throw new Error('The caller owns this track'); } };
}
const row = (kind, counters) => ({ id: kind, type: 'inbound-rtp', kind, ...counters });

function endpoint(teacher = true, supported = true, options = {}) {
    const peers = [];
    const messages = [];
    const fallback = [];
    const evidence = [];
    const quality = [];
    const states = [];
    const tracks = [];
    const timers = new Set();
    const document = { visibilityState: 'visible' };
    let now = 0;
    class Peer {
        constructor(config) {
            if (options.rejectPool && config.iceCandidatePoolSize) throw Error('unsupported optional ICE pool');
            this.config = config;
            this.transceivers = [];
            this.ice = [];
            this.connectionState = 'new';
            this.iceConnectionState = 'new';
            this.rows = [];
            peers.push(this);
        }
        close() { this.closed = true; }
        addTransceiver(kind) {
            const sender = { track: null, async replaceTrack(value) { this.track = value; } };
            const transceiver = { sender, receiver: { track: microphone(kind) } };
            if (options.setCodecs) transceiver.setCodecPreferences = list => options.setCodecs(kind, list);
            this.transceivers.push(transceiver);
            return transceiver;
        }
        getTransceivers() { return this.transceivers; }
        async createOffer() { return { type: 'offer', sdp: 'offer-sdp' }; }
        async createAnswer() { return { type: 'answer', sdp: 'answer-sdp' }; }
        async setLocalDescription(description) { this.localDescription = description; }
        async setRemoteDescription(description) {
            this.remoteDescription = description;
            if (description.type === 'offer') ['audio', 'video'].forEach((kind) => this.addTransceiver(kind));
            this.transceivers.forEach(({ receiver }) => this.ontrack({ track: receiver.track }));
        }
        async addIceCandidate(candidate) {
            assert.ok(this.remoteDescription, 'ICE before SDP');
            this.ice.push(candidate);
        }
        async getStats() { return new Map(this.rows.map(item => [item.id, item])); }
        state(value) {
            this.iceConnectionState = value;
            this.connectionState = value;
            this.oniceconnectionstatechange?.();
            this.onconnectionstatechange?.();
        }
    }
    const module = { exports: {} };
    vm.runInNewContext(code, { module, exports: module.exports, performance: { now: () => now },
        RTCPeerConnection: supported ? Peer : undefined, crypto: webcrypto, document,
        RTCRtpSender: options.senderCaps, RTCRtpReceiver: options.receiverCaps,
        setInterval(callback) { timers.add(callback); return callback; }, clearInterval: (callback) => timers.delete(callback) });
    const endpoint = module.exports.createLessonDirect({ ...options, teacher, iceServers: [{ urls: ['stun:direct.test', 'turn:relay.test'],
        username: 'private' }, { urls: 'turns:relay.test' }], send: (message) => {
        messages.push(message); return options.send ? options.send(message) : true;
    },
    onFallback: (why, details) => { fallback.push(why); evidence.push(details); },
    onQuality: sample => quality.push(sample), onConnection: (state) => states.push(state),
    onRemoteTrack: (kind, track) => tracks.push([kind, track]) });
    const receive = (message, streamId = 'p1', attempt = messages[0]?.attempt || 'first') => endpoint.receive({ streamId, attempt, ...message });
    const tick = async (ms) => {
        now += ms;
        for (const callback of timers) callback();
        await turn();
    };
    const connected = async (audio, video) => {
        endpoint.setPeer('p1'); await turn();
        receive({ kind: teacher ? 'answer' : 'offer', sdp: 'sdp' });
        receive({ kind: 'media', audio, video });
        await turn();
        peers[0].state('connected'); await turn();
        return peers[0];
    };
    return { endpoint, peers, tracks, fallback, evidence, quality, states, messages, receive, tick, connected, document, timers };
}

test('only teacher offers; student binds the offer transceivers, filters all relay paths, and handles ICE before SDP', async () => {
    const h = endpoint(false);
    const audio = microphone(); const camera = microphone('video');
    await h.endpoint.setAudio(audio); await h.endpoint.setCamera(camera);
    h.endpoint.setPeer('p1'); await turn();
    const [p] = h.peers;
    assert.deepEqual(JSON.parse(JSON.stringify(p.config.iceServers)), [{ urls: ['stun:direct.test'] }]);
    assert.equal(h.messages.length, 0);
    const cand = { candidate: 'candidate:1 1 UDP 1 127.0.0.1 10 typ host', sdpMid: '0' };
    const relay = { ...cand, candidate: cand.candidate.replace('typ host', 'typ relay') };
    h.receive({ kind: 'ice', candidate: cand }); h.receive({ kind: 'ice', candidate: cand });
    h.receive({ kind: 'ice', candidate: relay });
    h.receive({ kind: 'media', audio: true, video: false });
    h.receive({ kind: 'offer', sdp: 'valid\r\na=' + relay.candidate + '\r\n' });
    await turn();
    assert.equal(p.ice.length, 1); assert.equal(p.ice[0].candidate, cand.candidate);
    assert.equal(p.remoteDescription.sdp, 'valid\r\n');
    assert.deepEqual(h.messages.map((m) => m.kind), ['answer', 'media']);
    assert.ok(h.messages[1].audio && h.messages[1].video);
    assert.equal(p.transceivers[0].sender.track, audio); assert.equal(p.transceivers[1].sender.track, camera);
    assert.deepEqual(h.tracks.map(([kind]) => kind), ['audio']);
    camera.pause(true); assert.equal(h.messages.at(-1).video, false);
    camera.pause(false); assert.equal(h.messages.at(-1).video, true);
    h.receive({ kind: 'media', audio: false, video: true }); await turn();
    assert.equal(h.tracks.at(-2)[1], null); assert.equal(h.tracks.at(-1)[1], p.transceivers[1].receiver.track);
    await h.endpoint.setCamera(null); assert.equal(p.transceivers[1].sender.track, null);
    assert.equal(h.messages.at(-1).video, false);
    h.endpoint.dispose(); assert.equal(h.timers.size, 0);
});

test('missed first offer is retried, stale generations and previous peer leases cannot alter the connection', async () => {
    const h = endpoint();
    h.endpoint.setPeer('p1'); await turn();
    const first = h.messages[0];
    const p = h.peers[0];
    p.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'candidate:2 1 udp 1 host 3000 typ host' }) } });
    await h.tick(2500);
    assert.equal(h.messages.filter((m) => m.kind === 'offer').length, 2);
    assert.equal(h.messages.filter((m) => m.kind === 'ice').length, 2);
    h.receive({ kind: 'answer', sdp: 'wrong room' }, 'p0');
    h.receive({ kind: 'answer', sdp: 'old answer' }, 'p1', 'other-attempt');
    await turn(); assert.equal(p.remoteDescription, undefined);
    h.receive({ kind: 'answer', sdp: 'correct' });
    await turn(); assert.equal(p.remoteDescription.sdp, 'correct');
    h.endpoint.setPeer(null); h.endpoint.setPeer('p2'); await turn();
    assert.equal(p.closed, true); assert.equal(h.peers.length, 2);
    const second = h.messages.filter((m) => m.kind === 'offer').at(-1);
    assert.notEqual(second.attempt, first.attempt); assert.equal(second.targetStreamId, 'p2');
    h.receive({ kind: 'answer', sdp: 'replay' }, 'p1', first.attempt);
    await turn(); assert.equal(h.peers[1].remoteDescription, undefined);
    h.endpoint.setPeer('p2'); assert.equal(h.peers.length, 2);
    h.endpoint.dispose(); assert.equal(h.timers.size, 0);
});

test('recovers lost trickle candidates after SDP, before the original join deadline', async () => {
    const h = endpoint(false);
    h.endpoint.setPeer('p1'); await turn();
    const p = h.peers[0];
    assert.equal(p.config.iceCandidatePoolSize, 1);
    h.receive({ kind: 'offer', sdp: 'offer' }); await turn();
    const addr = { candidate: 'candidate:1 1 UDP 1 192.0.2.1 3001 typ srflx', sdpMid: '0' };
    p.onicecandidate({ candidate: { toJSON: () => addr } });
    let attempts = 0;
    const add = p.addIceCandidate.bind(p);
    p.addIceCandidate = async item => { if (++attempts === 1) throw Error('temporarily unavailable'); await add(item); };
    h.receive({ kind: 'ice', candidate: addr }); await turn();
    h.receive({ kind: 'ice', candidate: addr }); await turn();
    h.receive({ kind: 'ice', candidate: addr }); await turn();
    assert.equal(attempts, 2); assert.equal(p.ice.length, 1);
    await h.tick(3000); await h.tick(3000); await h.tick(3000);
    assert.equal(h.messages.filter(m => m.kind === 'ice').length, 3, 'two retries even after the answer');
    assert.equal(h.messages.filter(m => m.kind === 'answer').length, 1, 'no SDP renegotiation');
    p.state('connected'); await h.tick(60000);
    assert.equal(h.messages.filter(m => m.kind === 'ice').length, 3);
    assert.deepEqual(h.fallback, []); h.endpoint.dispose();
});

for (const teacher of [true, false]) {
    const role = teacher ? 'teacher' : 'learner';
    test(`${role} retries a new mapped path during an interruption without changing the AV deadline`, async () => {
        let writable = false;
        const h = endpoint(teacher, true, { send: m => m.kind !== 'ice' || writable });
        const p = await h.connected(false, false);
        await h.tick(30000);
        const gather = port => p.onicecandidate({ candidate: { toJSON: () => ({
            candidate: `candidate:1 1 udp 1 192.0.2.1 ${port} typ srflx`, sdpMid: '0',
        }) } });
        const attempts = port => h.messages.filter(m => m.candidate?.candidate.includes(` ${port} typ srflx`)).length;
        // Some browsers report only an ICE interruption while the aggregate state is still connected.
        p.iceConnectionState = 'disconnected'; p.oniceconnectionstatechange();
        gather(3101);
        await h.tick(1000); writable = true;
        assert.equal(attempts(3101), 1);
        await h.tick(1000);
        assert.equal(attempts(3101), 2, 'the failed send is retried during the grace period');
        p.state('connected'); await h.tick(6000);
        assert.equal(attempts(3101), 2, 'no background replay once connected');
        assert.deepEqual(h.fallback, []);
        p.state('disconnected'); gather(3102);
        await h.tick(2000); await h.tick(2000); await h.tick(1499);
        assert.equal(attempts(3102), 3);
        assert.deepEqual(h.fallback, []);
        await h.tick(1);
        assert.deepEqual(h.evidence.map(e => e.trigger), ['disconnected'], 'the 5500 ms deadline still applies');
        await h.tick(10000);
        assert.deepEqual(h.evidence.map(e => e.trigger), ['disconnected']);
        assert.equal(h.messages.filter(m => m.kind === 'offer' || m.kind === 'answer').length, 1);
        h.endpoint.dispose();
    });

    test(`${role} announces current media switches once on initial connection and once on recovery`, async () => {
        const delivered = [];
        let writable = false;
        const h = endpoint(teacher, true, { send(message) {
            if (message.kind !== 'media') return true;
            if (writable) delivered.push({ ...message });
            return writable;
        } });
        const audio = microphone();
        await h.endpoint.setAudio(audio);
        h.endpoint.setPeer('p1'); await turn();
        h.receive({ kind: teacher ? 'answer' : 'offer', sdp: 'sdp' }); await turn();
        const p = h.peers[0];
        const status = { kind: 'media', targetStreamId: 'p1', attempt: h.messages[0].attempt, audio: true, video: false };
        assert.equal(h.messages.filter(m => m.kind === 'media').length, 1);
        assert.deepEqual(delivered, []);
        writable = true;
        p.state('connected'); p.state('connected'); await h.tick(4000);
        assert.deepEqual(delivered, [status], 'duplicate connection callbacks and ticks do not repeat the update');
        p.state('disconnected'); writable = false;
        audio.pause(true); await h.endpoint.setCamera(microphone('video')); await h.tick(1000);
        writable = true;
        p.state('connected'); p.state('connected'); await h.tick(4000);
        assert.deepEqual(delivered, [status, { ...status, audio: false, video: true }], 'send fresh switches only');
        assert.deepEqual(h.fallback, []);
        h.endpoint.dispose();
    });
}

test('an ICE disconnect near the initial join timeout cannot open a fresh grace period', async () => {
    const h = endpoint(true); h.endpoint.setPeer('p1'); await turn();
    await h.tick(11000); h.peers[0].state('disconnected');
    await h.tick(1000);
    assert.deepEqual(h.fallback, ['timeout']); assert.equal(h.evidence[0].trigger, 'connect-timeout');
    h.endpoint.dispose();
});

test('late public paths get a retry after early hosts, even with many interfaces and lost offers', async () => {
    const h = endpoint();
    h.endpoint.setPeer('p1'); await turn();
    const p = h.peers[0];
    const candidate = (n, type) => ({ candidate: `candidate:${n} 1 udp 1 192.0.2.1 ${3000 + n} typ ${type}`, sdpMid: '0' });
    const gather = (item) => p.onicecandidate({ candidate: { toJSON: () => item } });
    for (let i = 0; i < 70; i++) { gather(candidate(i, 'host')); gather(candidate(i, 'host')); }
    const initialHosts = h.messages.filter(m => m.kind === 'ice');
    assert.equal(initialHosts.length, 60, 'reserve space for public candidates and ignore duplicate browser callbacks');
    p.localDescription.sdp += '\r\na=' + initialHosts[0].candidate.candidate;
    for (let i = 0; i < 7; i++) await h.tick(1000);
    assert.ok(h.messages.filter(m => m.kind === 'offer').at(-1).sdp.includes(initialHosts[0].candidate.candidate));
    h.receive({ kind: 'answer', sdp: 'answer' }); await turn();
    const mapped = candidate(71, 'srflx');
    gather(mapped); // Its first separate signaling message is lost.
    const count = () => h.messages.filter(m => m.candidate?.candidate === mapped.candidate).length;
    assert.equal(count(), 1);
    await h.tick(1000);
    assert.equal(count(), 2, 'retry a late route promptly to leave time for the handshake');
    await h.tick(1000);
    assert.equal(count(), 2, 'the second repeat still waits the normal interval');
    assert.ok(h.messages.length < 96, 'SDP retries leave space in the ten-second signaling budget');
    p.state('connected');
    await h.tick(20000);
    assert.equal(count(), 2); assert.deepEqual(h.fallback, []); h.endpoint.dispose();
});

test('local ICE waits for an accepted SDP send and recovers from a temporary signaling failure', async () => {
    let writeable = false;
    const h = endpoint(true, true, { send: () => writeable });
    h.endpoint.setPeer('p1'); await turn();
    const p = h.peers[0];
    const addr = { candidate: 'candidate:1 1 udp 1 192.0.2.1 3100 typ srflx', sdpMid: '0' };
    p.onicecandidate({ candidate: { toJSON: () => addr } });
    await h.tick(2000);
    assert.equal(h.messages.filter(m => m.kind === 'ice').length, 0);
    writeable = true; await h.tick(2000);
    assert.equal(h.messages.filter(m => m.kind === 'ice').length, 1);
    h.receive({ kind: 'answer', sdp: 'answer' }); await turn();
    writeable = false; await h.tick(2000); await h.tick(2000);
    writeable = true; await h.tick(2000);
    assert.equal(h.messages.filter(m => m.kind === 'ice').length, 4, 'failed local sends do not consume retransmissions');
    h.endpoint.dispose();
});

test('a new public interface receives a timely retry among older public paths; repeated SDP respects the size limit', async () => {
    const h = endpoint();
    h.endpoint.setPeer('p1'); await turn();
    const p = h.peers[0];
    const first = h.messages[0].sdp;
    p.localDescription.sdp = first + 'x'.repeat(65536);
    const gather = n => {
        const candidate = { candidate: `candidate:${n} 1 udp 1 192.0.2.1 ${3000 + n} typ srflx`, sdpMid: '0' };
        p.onicecandidate({ candidate: { toJSON: () => candidate } });
        return candidate.candidate;
    };
    for (let i = 0; i < 25; i++) gather(i);
    for (let i = 0; i < 7; i++) await h.tick(1000);
    assert.ok(h.messages.filter(m => m.kind === 'offer').every(m => m.sdp === first));
    const last = gather(25);
    await h.tick(1000); await h.tick(1000);
    assert.equal(h.messages.filter(m => m.candidate?.candidate === last).length, 2);
    h.endpoint.dispose();
});

test('a receiver that rejects candidate pooling can still establish ordinary direct media', async () => {
    const h = endpoint(false, true, { rejectPool: true });
    const p = await h.connected(true, true);
    assert.equal(h.peers.length, 1); assert.equal(p.config.iceCandidatePoolSize, undefined);
    assert.equal(h.states.at(-1), 'connected'); assert.deepEqual(h.fallback, []);
    h.endpoint.dispose();
});

test('waiting for peer is free, short interruptions recover and prolonged loss requests cloud once', async () => {
    const h = endpoint(); await h.tick(30000); assert.deepEqual(h.fallback, []);
    const p = await h.connected(false, false);
    p.state('disconnected'); await h.tick(4900); p.state('connected'); await h.tick(4000);
    assert.deepEqual(h.fallback, []); assert.deepEqual(h.states.slice(-2), ['disconnected', 'connected']);
    p.state('disconnected'); await h.tick(5500); p.state('failed'); await h.tick(20000);
    assert.deepEqual(h.fallback, ['timeout']);
    h.endpoint.setPeer('p1'); assert.equal(h.peers.length, 1);
    assert.equal(h.evidence[0].trigger, 'disconnected');
    h.endpoint.setPeer('p2'); await turn(); assert.equal(h.peers.length, 2);
    assert.equal(h.states.at(-1), 'connecting');
    h.endpoint.dispose();
});

test('short outages restart stats immediately even when the old read hangs or completes during a new one', async () => {
    for (const resolveOld of [true, false]) {
        const h = endpoint(false, true, { diagnostics: true });
        const p = await h.connected(true, false);
        const report = (i) => new Map([['audio', row('audio', { timestamp: i * 2000, packetsReceived: i * 67,
            packetsLost: i * 33, totalSamplesReceived: i * 96000, concealedSamples: i * 9600, silentConcealedSamples: 0,
            jitterBufferDelay: i * 39648, jitterBufferEmittedCount: i * 96000 })]]);
        let old, fresh, reads = 0;
        p.getStats = async () => {
            reads++;
            if (reads === 1) return new Promise(resolve => { old = resolve; });
            if (reads === 2) return new Promise(resolve => { fresh = resolve; });
            return report(reads);
        };
        await h.tick(2000);
        p.state('disconnected'); await h.tick(500); p.state('connected'); await turn();
        assert.equal(reads, 2, 'reconnected path samples without waiting for a pre-outage promise');
        if (resolveOld) {
            old(report(1)); await turn();
            await h.tick(2000);
            assert.equal(reads, 2, 'old completion cannot release a different in-flight read');
        }
        fresh(report(2)); await turn();
        assert.equal(h.quality.length, 0, 'new path needs its own baseline');
        await h.tick(2000); await h.tick(2000);
        assert.deepEqual(h.fallback, []);
        await h.tick(2000);
        assert.deepEqual(h.fallback, ['quality']);
        const incident = h.evidence[0];
        assert.equal(incident.trigger, 'audio-continuous');
        assert.equal(incident.badMs, 6000);
        assert.equal(incident.lossPct, 33);
        assert.equal(incident.concealPct, 10);
        assert.equal(incident.bufferMs, 413);
        h.endpoint.dispose();
    }
});

test('duplicate, reversed and suspended RTC windows cannot manufacture loss, silence or a frozen camera', async () => {
    for (const step of [0, -2000, 30000]) {
        const h = endpoint(false, true, { diagnostics: true });
        const p = await h.connected(true, true);
        let timestamp = 60000;
        const sample = async (i, stepMs) => {
            timestamp += stepMs;
            p.rows = [row('video', { timestamp, framesDecoded: 60, packetsReceived: 350, packetsLost: 0 }),
                row('audio', { timestamp, packetsReceived: 100, packetsLost: i * 15 })];
            await h.tick(2000);
        };
        for (let i = 0; i < 8; i++) await sample(step ? i : 0, step);
        assert.deepEqual(h.fallback, []);
        assert.deepEqual(h.quality, []);
        assert.ok(!h.messages.some(m => m.speechCheck));
        // New observations of unchanged packet and frame counters are genuine stalls.
        for (let i = 0; i < 3; i++) await sample(step ? 7 : 0, 2000);
        assert.ok(h.messages.some(m => m.speechCheck));
        assert.equal(h.evidence[0].trigger, 'video-continuous');
        assert.equal(h.evidence[0].badMs, 6000);
        h.endpoint.dispose();
    }
});

test('unsupported WebRTC, initial timeout and terminal ICE/DTLS failure each request fallback', async () => {
    const unsupported = endpoint(true, false);
    unsupported.endpoint.setPeer('p1'); assert.deepEqual(unsupported.fallback, ['unsupported']); unsupported.endpoint.dispose();
    const listen = endpoint(false);
    listen.endpoint.setPeer('p1'); await listen.tick(11999); assert.deepEqual(listen.fallback, []);
    await listen.tick(1); assert.deepEqual(listen.fallback, ['timeout']); listen.endpoint.dispose();
    const connected = endpoint();
    const pc = await connected.connected(false, false);
    pc.state('failed'); assert.deepEqual(connected.fallback, ['failed']); connected.endpoint.dispose();
});

test('only sustained real video impairment switches; muted and background Safari tracks do not', async () => {
    const h = endpoint(); const p = await h.connected(false, true);
    const sample = async (frames) => {
        p.rows = [row('video', { packetsReceived: frames * 2, packetsLost: 0, framesDecoded: frames })];
        await h.tick(2000);
    };
    await sample(10); await sample(10); await sample(10); await sample(68);
    assert.deepEqual(h.fallback, []);
    h.document.visibilityState = 'hidden';
    for (let i = 0; i < 6; i++) await sample(68);
    h.document.visibilityState = 'visible'; await sample(68);
    h.receive({ kind: 'media', audio: false, video: false }); await turn();
    for (let i = 0; i < 6; i++) await sample(68);
    assert.deepEqual(h.fallback, []);
    h.receive({ kind: 'media', audio: false, video: true }); await turn();
    await sample(90); await sample(90); await sample(90);
    assert.deepEqual(h.fallback, []);
    await sample(90); assert.deepEqual(h.fallback, ['quality']); h.endpoint.dispose();
});

test('a long sleep with missing stats does not count as a freeze; a connected peer with no advertised camera packets falls back', async () => {
    const h = endpoint(); await h.connected(false, true);
    await h.tick(180000);
    for (let i = 0; i < 4; i++) await h.tick(2000);
    assert.deepEqual(h.fallback, []);
    await h.tick(2000); assert.deepEqual(h.fallback, ['quality']); h.endpoint.dispose();
});

test('voice-only lesson ignores quiet Opus but switches after sustained concealed speech or packet loss', async () => {
    for (const cause of ['concealment', 'loss']) {
        const h = endpoint(); const p = await h.connected(true, false);
        const sample = async (n, lost = 0, concealed = 0) => {
            p.rows = [row('audio', { totalSamplesReceived: n * 1000, concealedSamples: concealed, packetsLost: lost, packetsReceived: n })];
            await h.tick(2000);
        };
        for (let i = 0; i < 7; i++) await sample(1);
        await sample(100); await sample(200, 0, 0); assert.deepEqual(h.fallback, []);
        for (let i = 1; i <= 3; i++) await sample(200 + i*100, cause === 'loss' ? 30*i : 0, cause === 'concealment' ? 25000*i : 0);
        assert.deepEqual(h.fallback, ['quality']); h.endpoint.dispose();
    }
});

test('a replaced camera SSRC does not switch a healthy call; a sustained 1.5 fps visible camera does', async () => {
    const h = endpoint(); const p = await h.connected(false, true);
    let frames = 0;
    const sample = async (advance) => {
        frames += advance;
        p.rows = [
            row('video', { id: 'retired', packetsReceived: 100, framesDecoded: 50 }),
            row('video', { id: 'current', packetsReceived: 40 + frames * 4, framesDecoded: frames }),
        ];
        await h.tick(2000);
    };
    for (let i = 0; i < 6; i++) await sample(50);
    assert.deepEqual(h.fallback, []);
    for (let i = 0; i < 3; i++) await sample(3);
    assert.deepEqual(h.fallback, ['quality']); h.endpoint.dispose();
});

test('quality is measured when a picture-in-picture camera is visible over a background tab', async () => {
    const h = endpoint(true, true, { isCameraVisible: () => true });
    h.document.visibilityState = 'hidden'; await h.connected(false, true);
    for (let i = 0; i < 6; i++) await h.tick(2000);
    assert.deepEqual(h.fallback, ['quality']); h.endpoint.dispose();
});

test('usage requires an established peer and an active media track', async () => {
    const h = endpoint();
    assert.equal(h.endpoint.activeMedia(), false);
    const peer = await h.connected(false, false);
    assert.equal(h.endpoint.activeMedia(), false);
    const mic = microphone();
    await h.endpoint.setAudio(mic);
    assert.equal(h.endpoint.activeMedia(), true);
    mic.pause(true);
    assert.equal(h.endpoint.activeMedia(), false);
    h.receive({ kind: 'media', audio: false, video: true });
    await turn();
    assert.equal(h.endpoint.activeMedia(), true);
    peer.state('disconnected');
    assert.equal(h.endpoint.activeMedia(), false);
    h.endpoint.dispose();
});

test('teacher-to-student intermittent and moderate losses accumulate while the healthy reverse direction stays direct', async () => {
    for (const losses of [[20, 20, 0], [8]]) {
        const student = endpoint(false, true, { diagnostics: true, redundantAudio: true });
        const teacher = endpoint(true, true, { diagnostics: true });
        const receiver = await student.connected(true, false);
        const reverse = await teacher.connected(true, false);
        let lost = 0;
        let received = 0;
        for (let i = 0; i < 15; i++) {
            const bad = i > 0 ? losses[(i - 1) % losses.length] : 0;
            lost += bad;
            received += 100 - bad;
            receiver.rows = [row('audio', { codecId: 'codec', packetsReceived: received, packetsLost: lost, jitter: 0.04 }),
                { id: 'codec', type: 'codec', mimeType: 'audio/red' }];
            reverse.rows = [row('audio', { packetsReceived: 100 * i, packetsLost: 0, jitter: 0.01 })];
            await student.tick(2000);
            await teacher.tick(2000);
        }
        assert.deepEqual(student.fallback, ['quality']);
        const fault = student.evidence[0];
        assert.equal(fault.trigger, 'audio-intermittent');
        assert.equal(fault.audioCodec, 'red');
        assert.equal(fault.lossPct, Math.max(...losses));
        assert.equal(fault.jitterMs, 40);
        assert.ok(fault.badMs >= 10000 && fault.badMs <= fault.windowMs && fault.windowMs <= 24000);
        assert.ok(student.quality.length >= 1 && student.quality.length <= 2);
        assert.deepEqual(teacher.fallback, []); assert.deepEqual(teacher.quality, []);
        assert.equal(teacher.messages.some(m => m.speaking || m.speechCheck), false);
        student.endpoint.dispose(); teacher.endpoint.dispose();
    }
});

test('a 90-minute healthy class tolerates occasional weak samples, muted speech, and a Safari sleep interval', async () => {
    const h = endpoint(false, true, { diagnostics: true });
    const p = await h.connected(true, false);
    let lost = 0;
    for (let i = 1; i <= 2700; i++) {
        if (i % 30 === 0) lost += 25;
        p.rows = [row('audio', { packetsReceived: i * 80, packetsLost: lost, totalSamplesReceived: i * 96000,
            silentConcealedSamples: i * 40000, concealedSamples: i * 40000 })];
        await h.tick(2000);
    }
    await h.tick(45000);
    h.receive({ kind: 'media', audio: false, video: false }); await turn();
    for (let i = 0; i < 6; i++) await h.tick(2000);
    assert.deepEqual(h.fallback, []);
    assert.ok(h.quality.every(item => item.badMs <= 2000));
    assert.equal(h.messages.some(m => m.speaking || m.speechCheck), false);
    h.endpoint.dispose();
});

test('one-way missing RTP is checked against current sender speech, and a quiet or old peer never triggers a switch', async () => {
    for (const mode of ['speaking', 'silence', 'old-server', 'no-receive-stats']) {
        const diagnostics = mode !== 'old-server';
        const s = endpoint(false, true, { diagnostics });
        const t = endpoint(true, true, { diagnostics });
        await t.endpoint.setAudio(microphone());
        const student = await s.connected(true, false);
        const teacher = await t.connected(false, false);
        let sSent = s.messages.length;
        let tSent = t.messages.length;
        for (let i = 0; i < 28; i++) {
            student.rows = mode === 'no-receive-stats' ? [] : [row('audio', { packetsReceived: 42, packetsLost: 0 })];
            teacher.rows = [
                { type: 'media-source', id: 'mic', kind: 'audio', totalAudioEnergy: mode === 'silence' ? 0 : i * 0.02,
                    totalSamplesDuration: i * 2 },
                { type: 'outbound-rtp', kind: 'audio', id: 'out', mediaSourceId: 'mic', packetsSent: 100 * i },
            ];
            await s.tick(2000);
            for (const signal of s.messages.slice(sSent)) if (signal.speechCheck) t.receive({ ...signal, attempt: t.messages[0].attempt });
            sSent = s.messages.length;
            await turn(); await t.tick(2000);
            for (const signal of t.messages.slice(tSent)) if (signal.speaking) s.receive({ ...signal, attempt: 'first' });
            tSent = t.messages.length;
            await turn();
        }
        if (mode === 'speaking') {
            assert.deepEqual(s.fallback, ['quality']);
            assert.equal(s.evidence[0].trigger, 'audio-stalled');
            assert.ok(teacher.rows.length && !t.fallback.length);
        } else {
            assert.deepEqual(s.fallback, [], mode);
            assert.equal(t.messages.some(m => m.speaking), false);
            if (mode !== 'silence') assert.equal(s.messages.some(m => m.speechCheck), false);
        }
        assert.ok(s.messages.filter(m => m.speechCheck).length < 10);
        s.endpoint.dispose(); t.endpoint.dispose();
    }
});

test('microphone gets browser voice priority, unsupported setters leave publication and negotiation operational', async () => {
    for (const rejects of [true, false]) {
        const h = endpoint();
        const p = await h.connected(false, false);
        const [audio, camera] = p.transceivers.map(t => t.sender);
        const applied = [];
        for (const output of [audio, camera]) {
            output.getParameters = () => ({ encodings: [{ priority: 'medium', networkPriority: 'medium' }] });
            output.setParameters = async value => {
                applied.push(value.encodings[0]);
                if (rejects) throw new Error('Unsupported');
            };
        }
        await h.endpoint.setAudio(microphone()); await h.endpoint.setCamera(microphone('video'));
        assert.deepEqual(applied, [{ priority: 'high', networkPriority: 'high' }]);
        assert.equal(h.messages.at(-1).audio, true);
        assert.deepEqual(h.fallback, []); h.endpoint.dispose();
    }
});

test('an early microphone gets priority when its encoding becomes writable, including after reconnect', async () => {
    const h = endpoint();
    h.endpoint.setPeer('p1'); await turn();
    const p = h.peers[0];
    const audio = p.transceivers[0].sender;
    let writable = false;
    let networkPriority = 'medium';
    const applied = [];
    audio.getParameters = () => ({ encodings: writable ? [{ priority: 'high', networkPriority }] : [] });
    audio.setParameters = async ({ encodings: [encoding] }) => { applied.push(encoding); networkPriority = encoding.networkPriority; };
    await h.endpoint.setAudio(microphone());
    h.receive({ kind: 'answer', sdp: 'answer' }); await turn();
    assert.deepEqual(applied, []);
    writable = true;
    p.state('connected'); await turn();
    await h.tick(1000);
    assert.deepEqual(applied, [{ priority: 'high', networkPriority: 'high' }]);
    p.state('disconnected'); await turn();
    networkPriority = 'medium';
    p.state('connected'); await turn();
    assert.deepEqual(applied, Array(2).fill({ priority: 'high', networkPriority: 'high' }));
    assert.deepEqual(h.fallback, []);
    h.endpoint.dispose();
});

test('captures the endpoint audio payload rate and selected-path RTT from the same sample, dropping missing or stale metrics', async () => {
    const h = endpoint(true, true, { diagnostics: true });
    const pc = await h.connected(true, false);
    const selected = { id: 'selected', type: 'candidate-pair', currentRoundTripTime: .071, localCandidateId: 'local' };
    const inactive = { id: 'old', type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 1.2 };
    const transport = { id: 'path', type: 'transport', selectedCandidatePairId: 'selected' };
    const out = { id: 'out', type: 'outbound-rtp', mediaType: 'audio', ssrc: 51, bytesSent: 185000, timestamp: 5000 };
    const camera = { id: 'cam', type: 'outbound-rtp', kind: 'video', bytesSent: 500000, timestamp: 5000 };
    pc.rows = [transport, selected, inactive, out, camera]; await h.tick(2000);
    assert.equal(h.endpoint.diagnosticSample().audioSendKbps, undefined);
    assert.equal(h.endpoint.diagnosticSample().cameraSendKbps, undefined);
    assert.equal(h.endpoint.diagnosticSample().rttMs, 71);
    assert.ok(Number.isFinite(h.endpoint.diagnosticSample().at));
    // Independent RTC monotonic timestamps, incl. subsecond interval unrelated to the 2s JS timer.
    pc.rows = [transport, { ...selected, currentRoundTripTime: .72 }, { id: 'local', type: 'local-candidate', protocol: 'udp' }, inactive, { ...out, bytesSent: 190000, timestamp: 6250 },
        { ...camera, bytesSent: 518000, timestamp: 6250 }];
    await h.tick(2000);
    assert.equal(h.endpoint.diagnosticSample().audioSendKbps, 32);
    assert.equal(h.endpoint.diagnosticSample().cameraSendKbps, 115);
    assert.equal(h.endpoint.diagnosticSample().recentMinRttMs, 71);
    assert.equal(h.endpoint.diagnosticSample().rttMs, 720);
    assert.equal(h.endpoint.diagnosticSample().pathProtocol, 'udp');
    pc.rows = [{ ...out, bytesSent: 190000, timestamp: 8250 }, inactive, { ...inactive, id: 'ambiguous' }];
    await h.tick(2000);
    assert.equal(h.endpoint.diagnosticSample().rttMs, undefined);
    assert.equal(h.endpoint.diagnosticSample().audioSendKbps, 0);
    assert.equal(h.endpoint.diagnosticSample().cameraSendKbps, undefined);
    pc.rows = [inactive, { ...out, ssrc: 52, bytesSent: 194000, timestamp: 10250 }];
    await h.tick(2000);
    assert.equal(h.endpoint.diagnosticSample().audioSendKbps, undefined, 'new SSRC needs its own baseline');
    assert.equal(h.endpoint.diagnosticSample().rttMs, 1200, 'unambiguous older WebKit selected path');
    assert.equal(h.endpoint.diagnosticSample().recentMinRttMs, undefined, 'a different path needs a new baseline');
    pc.rows = [{ ...out, ssrc: 52, bytesSent: 4, timestamp: 12250 }];
    await h.tick(2000);
    assert.equal(h.endpoint.diagnosticSample(), undefined, 'counter reset is not zero throughput');
    pc.rows = [{ ...out, ssrc: 52, bytesSent: 450000, timestamp: 25250 }];
    await h.tick(13000);
    assert.equal(h.endpoint.diagnosticSample(), undefined, 'do not average over a suspended tab');
    pc.rows = [transport, selected]; await h.tick(2000);
    pc.getStats = async () => { throw Error('Browser is asleep'); };
    await h.tick(6000);
    assert.equal(h.endpoint.diagnosticSample(), undefined, 'stale retained RTC observations are not surfaced');
    h.endpoint.setPeer('new-owner'); await turn();
    assert.equal(h.endpoint.diagnosticSample(), undefined);
    h.endpoint.dispose();
});

test('a slow handshake saves only measured pair counts and never waits for the browser before switching', async () => {
    for (const mode of ['answered', 'no-replies', 'unreported', 'pending', 'older-server']) {
        const h = endpoint(true, true, { pathDiagnostics: true, setupCheckDiagnostics: mode !== 'older-server' });
        h.endpoint.setPeer('p1'); await turn();
        h.receive({ kind: 'answer', sdp: 'answer-sdp' }); await turn();
        const pc = h.peers[0];
        let reads = 0;
        pc.getStats = async () => {
            reads++;
            if (mode === 'pending') return new Promise(() => {});
            return new Map([
                ['private-pair-id', { type: 'candidate-pair', requestsSent: 6, responsesReceived: mode === 'unreported'
                    ? undefined : Number(mode === 'answered') }],
                ['private-local-ip', { type: 'local-candidate', address: 'private' }],
                ['incomplete', { type: 'candidate-pair', requestsSent: 2 }],
            ]);
        };
        await h.tick(8000); await h.tick(2000); await h.tick(2000);
        assert.equal(reads, Number(mode !== 'older-server'));
        assert.deepEqual(h.fallback, ['timeout']);
        const setup = JSON.parse(JSON.stringify(h.evidence[0].setup));
        assert.deepEqual(setup.checks, ['answered', 'no-replies'].includes(mode)
            ? { atMs: 8000, measured: 1, sent: 1, answered: Number(mode === 'answered') } : undefined);
        assert.ok(!JSON.stringify(setup).includes('private'));
        h.endpoint.dispose();
    }
});

test('the initial timeout records signaling progress and candidate types without transmitting SDP', async () => {
    const h = endpoint(true, true, { pathDiagnostics: true });
    h.endpoint.setPeer('p1'); await turn();
    h.peers[0].localDescription.sdp += '\r\na=candidate:1 1 UDP 100 192.0.2.1 1234 typ host\r\na=candidate:2 1 UDP 200 192.0.2.2 1234 typ srflx\r\n';
    await h.tick(12000);
    assert.equal(JSON.stringify(h.evidence[0].setup), JSON.stringify({ stage: 'waiting-answer', localCandidates: 'mapped', remoteCandidates: 'none', elapsedMs: 12000 }));
    h.endpoint.dispose();
});

test('one mild audible interval asks only the speaker to check its uplink, without delaying stronger relief', async () => {
    for (const mode of ['audible', 'silent', 'unknown', 'hidden', 'no-camera', 'old-server', 'short-window', 'healthy-mic']) {
        const h = endpoint(false, true, { diagnostics: true, voiceProtection: true, checkVoiceUplink: mode !== 'old-server' });
        const pc = await h.connected(true, mode !== 'no-camera');
        if (mode === 'hidden') h.document.visibilityState = 'hidden';
        const sample = async i => {
            pc.rows = [row('audio', { packetsLost: 0, packetsReceived: i * 100,
                timestamp: i * (mode === 'short-window' ? 300 : 2000), totalSamplesReceived: i * 96000, concealedSamples: i * 8640,
                ...(mode !== 'unknown' && { silentConcealedSamples: mode === 'silent' ? i * 8640 : 0 }) }),
            row('video', { packetsReceived: i * 160, framesDecoded: i * 50 })];
            if (mode === 'healthy-mic') pc.rows.push(row('audio', { id: 'active-mic', packetsLost: 0, packetsReceived: i * 100 }));
            await h.tick(2000);
        };
        await sample(0); await sample(1);
        assert.equal(h.messages.some(m => m.checkVoiceUplink), mode === 'audible', mode);
        assert.ok(!h.messages.some(m => m.protectVoice), mode);
        if (mode === 'audible') {
            await sample(2);
            assert.equal(h.messages.filter(m => m.checkVoiceUplink).length, 1);
            assert.equal(h.messages.filter(m => m.protectVoice).length, 1, 'subsequent strong feedback is sent immediately');
        }
        assert.deepEqual(h.fallback, []); h.endpoint.dispose();
    }
});

test('mild speech feedback caps a busy sender camera only during a fresh RTT spike on the same route', async () => {
    for (const mode of ['incident', 'below-floor', 'little-rise', 'little-ratio', 'low-camera', 'new-path', 'no-RTT',
        'no-camera-reading', 'stale', 'muted', 'camera-off', 'old-client', 'old-peer']) {
        const h = endpoint(true, true, { diagnostics: true, voiceProtection: true, checkVoiceUplink: mode !== 'old-client' });
        const pc = await h.connected(false, false);
        const mic = microphone();
        await h.endpoint.setAudio(mic); await h.endpoint.setCamera(microphone('video'));
        const sender = pc.transceivers[1].sender;
        let encoding = { maxBitrate: 2000000, maxFramerate: 30 };
        let writes = 0;
        sender.getParameters = () => ({ encodings: [{ ...encoding }] });
        sender.setParameters = async p => { ++writes; encoding = { ...p.encodings[0] }; };
        for (let i = 0; i < 2; i++) {
            const baseline = mode === 'little-rise' ? 0.061 : mode === 'little-ratio' ? 0.11 : 0.024;
            const rtt = mode === 'below-floor' ? 0.115 : mode === 'little-rise' ? 0.135 : 0.198;
            pc.rows = [{ id: 'camera', type: 'outbound-rtp', kind: 'video', ssrc: 1, bytesSent: i * (mode === 'low-camera' ? 120000 : 427500), timestamp: i * 2000 },
                { id: mode === 'new-path' ? 'pair' + i : 'pair', type: 'candidate-pair', selected: true, currentRoundTripTime: i ? rtt : baseline }];
            if (mode === 'no-RTT') pc.rows.pop();
            if (mode === 'no-camera-reading') pc.rows.shift();
            await h.tick(2000);
        }
        if (mode === 'muted') mic.pause(true);
        if (mode === 'camera-off') await h.endpoint.setCamera(null);
        if (mode === 'stale') {
            pc.getStats = () => new Promise(() => {});
            await h.tick(5500);
        }
        h.receive({ kind: 'media', video: false, audio: false, checkVoiceUplink: true }, mode === 'old-peer' ? 'retired' : 'p1'); await turn();
        assert.equal(writes, mode === 'incident' ? 1 : 0, mode);
        if (mode === 'incident') {
            assert.deepEqual(encoding, { maxBitrate: 220000, maxFramerate: 30 });
            await h.tick(12000);
            assert.deepEqual(encoding, { maxBitrate: 2000000, maxFramerate: 30 });
        }
        assert.deepEqual(h.fallback, []); h.endpoint.dispose();
    }
});

test('congested one-way speech temporarily releases camera bandwidth on the speaker only', async () => {
    const listener = endpoint(false, true, { diagnostics: true, voiceProtection: true });
    const speaker = endpoint(true, true, { diagnostics: true, voiceProtection: true });
    const incoming = await listener.connected(true, true);
    const outgoing = await speaker.connected(false, false);
    const mic = microphone();
    const camera = microphone('video');
    await speaker.endpoint.setAudio(mic);
    await speaker.endpoint.setCamera(camera);
    const videoSender = outgoing.transceivers[1].sender;
    const changes = [];
    let encoding = { maxBitrate: 850000, maxFramerate: 30 };
    videoSender.getParameters = () => ({ encodings: [{ ...encoding }] });
    videoSender.setParameters = async p => { encoding = { ...p.encodings[0] }; changes.push(encoding); };
    let samples = 0;
    let concealed = 0;
    const sample = async damage => {
        samples += 96000;
        concealed += damage;
        incoming.rows = [
            { id: 'path', type: 'transport', selectedCandidatePairId: 'pair' },
            { id: 'pair', type: 'candidate-pair', currentRoundTripTime: 0.747 },
            row('audio', { packetsReceived: samples / 960, packetsLost: 0, totalSamplesReceived: samples, concealedSamples: concealed }),
            row('video', { packetsReceived: samples / 960, framesDecoded: samples / 1600 }),
        ];
        await listener.tick(2000);
    };
    for (let i = 0; i < 6; i++) await sample(0);
    assert.equal(listener.messages.some(m => m.protectVoice), false, 'latency without audible impairment');
    await sample(11520);
    const feedback = listener.messages.filter(m => m.protectVoice);
    assert.equal(feedback.length, 1, '12% impaired samples with a slow path triggers relief before fallback');
    speaker.receive({ ...feedback[0], attempt: speaker.messages[0].attempt }); await turn();
    assert.equal(changes.length, 1);
    assert.ok(encoding.maxBitrate < 850000 && encoding.maxBitrate > 0);
    assert.equal(encoding.maxFramerate, 30);
    assert.equal(videoSender.track, camera);
    await speaker.tick(8000);
    speaker.receive({ ...feedback[0], attempt: speaker.messages[0].attempt }); await turn();
    assert.equal(changes.length, 1, 'refresh extends the same temporary budget');
    await speaker.tick(8000); assert.equal(changes.length, 1);
    await speaker.tick(4000);
    assert.deepEqual(encoding, { maxBitrate: 850000, maxFramerate: 30 });
    assert.equal(outgoing.transceivers[0].sender.track, mic);
    assert.deepEqual(listener.fallback, []); assert.deepEqual(speaker.fallback, []);
    listener.endpoint.dispose(); speaker.endpoint.dispose();
});

test('camera relief respects existing ceilings, older WebKit, old servers and new peer leases', async () => {
    for (const mode of ['unset', 'lower', 'unsupported', 'older-server', 'reconnected']) {
        const h = endpoint(true, true, { diagnostics: true, voiceProtection: mode !== 'older-server' });
        const pc = await h.connected(false, false);
        await h.endpoint.setAudio(microphone()); await h.endpoint.setCamera(microphone('video'));
        const output = pc.transceivers[1].sender;
        let encoding = mode === 'lower' ? { maxBitrate: 120000 } : {};
        let writes = 0;
        output.getParameters = () => ({ encodings: [{ ...encoding }] });
        output.setParameters = async params => {
            writes++;
            if (mode === 'unsupported') throw new TypeError('unsupported parameter');
            encoding = { ...params.encodings[0] };
        };
        h.receive({ kind: 'media', video: false, audio: false, protectVoice: true }); await turn();
        if (mode === 'reconnected') {
            const oldAttempt = h.messages[0].attempt;
            h.endpoint.setPeer('p2'); await turn();
            const fresh = h.peers[1];
            h.receive({ kind: 'answer', sdp: 'new' }, 'p2', h.messages.at(-1).attempt); await turn();
            fresh.state('connected');
            h.receive({ kind: 'media', video: false, audio: false, protectVoice: true }, 'p1', oldAttempt);
            await turn();
            assert.equal(writes, 1);
        }
        await h.tick(14000);
        if (mode === 'lower') { assert.equal(encoding.maxBitrate, 120000); assert.equal(writes, 0); }
        if (mode === 'unset') { assert.equal(Object.hasOwn(encoding, 'maxBitrate'), false); assert.equal(writes, 2); }
        if (mode === 'older-server') assert.equal(writes, 0);
        if (mode === 'unsupported' || mode === 'reconnected') assert.equal(writes, 1);
        assert.deepEqual(h.fallback, []);
        h.endpoint.dispose();
    }
});

test('loss and audible concealment reserve camera bandwidth before its first publication, with normal RTT', async () => {
    const options = { diagnostics: true, voiceProtection: true };
    const viewer = endpoint(false, true, options);
    const publisher = endpoint(true, true, options);
    await publisher.endpoint.setAudio(microphone());
    const outgoing = await publisher.connected(false, false);
    const incoming = await viewer.connected(true, false);
    const video = outgoing.transceivers[1].sender;
    let budget = 856000;
    video.getParameters = () => ({ encodings: [{ maxBitrate: budget }] });
    video.setParameters = async p => { budget = p.encodings[0].maxBitrate; };
    const selected = { id: 'p', type: 'candidate-pair', selected: true, currentRoundTripTime: 0.08 };
    for (let i = 0; i <= 2; i++) {
        incoming.rows = [selected, row('audio', { timestamp: i * 2000, packetsLost: i * 8, packetsReceived: i * 92,
            totalSamplesReceived: i * 96000, concealedSamples: i * 8350, silentConcealedSamples: i * 100 })];
        await viewer.tick(2000);
        if (i === 1) assert.equal(viewer.messages.at(-1).protectVoice, true, 'first corroborated interval');
    }
    const signals = viewer.messages.filter(m => m.protectVoice);
    assert.equal(signals.length, 1, 'repeated damage is rate limited');
    publisher.receive({ ...signals[0], attempt: publisher.messages[0].attempt }); await turn();
    outgoing.rows = [selected]; await publisher.tick(2000);
    assert.equal(publisher.endpoint.diagnosticSample().cameraReliefKbps, undefined, 'a pending reservation is not an applied limit');
    const camera = microphone('video');
    await publisher.endpoint.setCamera(camera);
    assert.equal(video.track, camera);
    assert.equal(budget, 220000);
    assert.equal(publisher.endpoint.diagnosticSample().cameraReliefKbps, undefined, 'do not annotate an older sample');
    await publisher.tick(2000);
    assert.equal(publisher.endpoint.diagnosticSample().cameraReliefKbps, 220);
    await publisher.tick(8000);
    assert.equal(budget, 856000);
    assert.equal(publisher.endpoint.diagnosticSample().cameraReliefKbps, undefined);
    assert.deepEqual(viewer.fallback, []); assert.deepEqual(publisher.fallback, []);
    viewer.endpoint.dispose(); publisher.endpoint.dispose();
});

test('a late camera respects the reservation deadline and browser or track readiness without stale diagnostics', async () => {
    for (const mode of ['unmute', 'temporary-error', 'expired', 'replace', 'replace-error', 'lower', 'closed', 'new-peer']) {
        const h = endpoint(true, true, { diagnostics: true, voiceProtection: true });
        await h.endpoint.setAudio(microphone());
        const pc = await h.connected(false, false);
        const video = pc.transceivers[1].sender;
        let budget = mode === 'lower' ? 140000 : 700000;
        let writes = 0;
        video.getParameters = () => ({ encodings: [{ maxBitrate: budget }] });
        video.setParameters = async p => {
            writes++;
            if ((writes === 1 && mode === 'temporary-error') || (writes === 2 && mode === 'replace-error')) throw Error('encoder starting');
            budget = p.encodings[0].maxBitrate;
        };
        pc.rows = [{ id: 'p', type: 'candidate-pair', selected: true, currentRoundTripTime: 0.08 }];
        h.receive({ kind: 'media', audio: false, video: false, protectVoice: true }); await turn();
        if (mode === 'expired') await h.tick(12000);
        if (mode === 'new-peer') h.endpoint.setPeer('p2');
        const camera = microphone('video');
        if (mode === 'unmute') camera.pause(true);
        await h.endpoint.setCamera(camera);
        if (mode === 'unmute') {
            assert.equal(budget, 700000);
            camera.pause(false); await turn();
        }
        if (mode === 'temporary-error') {
            assert.equal(budget, 700000);
            assert.equal(h.endpoint.diagnosticSample()?.cameraReliefKbps, undefined);
            await h.tick(2000);
        }
        if (mode === 'new-peer' || mode === 'expired') {
            assert.equal(writes, 0);
        } else if (mode === 'lower') {
            assert.equal(writes, 0); await h.tick(2000);
            assert.equal(h.endpoint.diagnosticSample().cameraReliefKbps, undefined);
        } else {
            assert.equal(budget, 220000);
            await h.tick(2000);
            assert.equal(h.endpoint.diagnosticSample().cameraReliefKbps, 220);
            if (mode === 'replace' || mode === 'replace-error') {
                budget = 600000; // Some encoders reset their parameters during a camera change.
                await h.endpoint.setCamera(microphone('video'));
                assert.equal(h.endpoint.diagnosticSample().cameraReliefKbps, undefined);
                if (mode === 'replace-error') {
                    assert.equal(budget, 600000);
                    await h.tick(2000);
                }
                assert.equal(budget, 220000);
                await h.tick(2000);
                assert.equal(h.endpoint.diagnosticSample().cameraReliefKbps, 220);
            }
            if (mode === 'closed') {
                await h.endpoint.setCamera(null);
                assert.equal(h.endpoint.diagnosticSample().cameraReliefKbps, undefined);
            }
            await h.tick(12000);
            assert.equal(budget, mode.startsWith('replace') ? 600000 : 700000, mode);
        }
        assert.deepEqual(h.fallback, [], mode); h.endpoint.dispose();
    }
});

test('weak, stale or silent audio alone never reserves bandwidth for an unpublished camera', async () => {
    for (const mode of ['loss-only', 'conceal-only', 'silent', 'unknown-silence', 'short', 'older-server']) {
        const h = endpoint(false, true, { diagnostics: true, voiceProtection: mode !== 'older-server' });
        const pc = await h.connected(true, false);
        for (let i = 0; i < 2; i++) {
            pc.rows = [row('audio', { packetsReceived: i * 92, packetsLost: mode === 'conceal-only' ? 0 : i * 8,
                timestamp: i * (mode === 'short' ? 200 : 2000), totalSamplesReceived: i * 96000,
                concealedSamples: mode === 'loss-only' ? 0 : i * 10000,
                ...(mode !== 'unknown-silence' && { silentConcealedSamples: mode === 'silent' ? i * 10000 : 0 }) })];
            await h.tick(2000);
        }
        assert.equal(h.messages.some(m => m.protectVoice), false, mode);
        assert.deepEqual(h.fallback, []); h.endpoint.dispose();
    }
});

test('screen pressure follows current speech damage between diagnostic reports and stops on recovery', async () => {
    for (const diagnostics of [true, false]) {
        const pressure = [];
        let at = 0;
        const h = endpoint(false, true, { diagnostics, onAudioPressure: () => pressure.push(at) });
        const pc = await h.connected(true, false);
        let concealed = 0;
        for (at = 2000; at <= 16000; at += 2000) {
            if (at === 4000 || at === 12000) concealed += 8640;
            pc.rows = [row('audio', { packetsReceived: at / 20, packetsLost: 0, totalSamplesReceived: at * 48,
                concealedSamples: concealed, silentConcealedSamples: 0, jitterBufferDelay: at * 0.325, jitterBufferEmittedCount: at })];
            await h.tick(2000);
        }
        assert.deepEqual(pressure, [4000, 12000]);
        assert.equal(h.quality.length, diagnostics ? 1 : 0, 'the second impairment is inside the 10-second reporting throttle');
        assert.deepEqual(h.fallback, []);
        h.endpoint.dispose();
    }
});

test('the final damaged audio sample protects independent screens even if their update fails during handoff', async () => {
    let calls = 0;
    const h = endpoint(false, true, { diagnostics: true, onAudioPressure() { calls++; throw Error('screen ended'); } });
    const pc = await h.connected(true, false);
    for (let i = 0; i <= 3; i++) {
        pc.rows = [row('audio', { packetsReceived: i * 75, packetsLost: i * 25 })];
        await h.tick(2000);
        if (i < 3) assert.deepEqual(h.fallback, []);
    }
    assert.equal(calls, 3);
    assert.equal(h.evidence[0].trigger, 'audio-continuous');
    assert.equal(h.evidence[0].badMs, 6000);
    h.endpoint.dispose();
});

test('voice protection never postpones the existing six-second fallback for badly damaged speech', async () => {
    for (const supported of [true, false]) {
        const h = endpoint(false, true, { diagnostics: true, voiceProtection: supported });
        const pc = await h.connected(true, true);
        for (let i = 0; i <= 3; i++) {
            pc.rows = [row('audio', { packetsReceived: i * 75, packetsLost: i * 25 }),
                row('video', { packetsReceived: i * 100, framesDecoded: i * 60 })];
            await h.tick(2000);
            if (i === 1) assert.equal(h.messages.some(m => m.protectVoice), supported);
            if (i < 3) assert.deepEqual(h.fallback, []);
        }
        assert.deepEqual(h.fallback, ['quality']);
        assert.equal(h.evidence[0].trigger, 'audio-continuous');
        assert.equal(h.evidence[0].badMs, 6000);
        h.endpoint.dispose();
    }
});

test('one interval of queued and concealed speech protects the audible direction even with zero packet loss and normal RTT', async () => {
    const scenarios = ['queued-speech', 'buffer-only', 'concealment-only', 'silent', 'unknown-silence', 'stale-packets',
        'healthy-replacement', 'short-rtc-sample', 'hidden-camera', 'no-camera', 'muted-mic', 'sleep'];
    for (const mode of scenarios) {
        const h = endpoint(false, true, { diagnostics: true, voiceProtection: true });
        const pc = await h.connected(mode !== 'muted-mic', mode !== 'no-camera');
        const report = i => {
            const audio = row('audio', { packetsLost: 0, packetsReceived: mode === 'stale-packets' ? 100 : 100 + i * 100,
                timestamp: 10000 + i * (mode === 'short-rtc-sample' ? 350 : 2003), totalSamplesReceived: 96000 * i,
                concealedSamples: mode === 'buffer-only' ? 0 : i * 8640, silentConcealedSamples: mode === 'silent' ? i * 8640 : 0,
                jitterBufferDelay: i * (mode === 'concealment-only' ? 1 : 32.5), jitterBufferEmittedCount: i * 100, jitter: 0.02 });
            if (mode === 'unknown-silence') delete audio.silentConcealedSamples;
            const rows = [audio, row('video', { packetsLost: 0, packetsReceived: i * 200, framesDecoded: i * 60 }),
                { id: 'pair', type: 'candidate-pair', selected: true, currentRoundTripTime: 0.052 }];
            if (mode === 'healthy-replacement') rows.push(row('audio', { id: 'current-mic', packetsLost: 0, packetsReceived: i * 100 }));
            return rows;
        };
        if (mode === 'hidden-camera') h.document.visibilityState = 'hidden';
        pc.rows = report(0); await h.tick(2000);
        pc.rows = report(1); await h.tick(mode === 'sleep' ? 8000 : 2003);
        assert.equal(h.messages.some(m => m.protectVoice), mode === 'queued-speech', mode);
        assert.deepEqual(h.fallback, []);
        h.endpoint.dispose();
    }
});

test('two lossy camera samples reduce only that publisher even with mic off; recovery restores the budget, persistent loss still switches on time', async () => {
    for (const persistent of [true, false]) {
        const viewer = endpoint(!persistent, true, { cameraLossRelief: true });
        const publisher = endpoint(persistent, true, { cameraLossRelief: true });
        const incoming = await viewer.connected(false, true);
        const outgoing = await publisher.connected(false, false);
        const camera = microphone('video');
        await publisher.endpoint.setCamera(camera);
        const output = outgoing.transceivers[1].sender;
        let encoding = { maxBitrate: 900000, maxFramerate: 30 };
        output.getParameters = () => ({ encodings: [{ ...encoding }] });
        output.setParameters = async params => { encoding = { ...params.encodings[0] }; };
        let lost = 0; let received = 0; let frames = 0;
        const sample = async loss => {
            lost += loss; received += 100 - loss; frames += 60;
            incoming.rows = [row('video', { packetsLost: lost, packetsReceived: received, framesDecoded: frames })];
            await viewer.tick(2000);
        };
        await sample(0);
        await sample(54);
        assert.ok(!viewer.messages.some(m => m.cameraLossRelief), 'a single burst does not change the camera');
        await sample(25);
        const signals = viewer.messages.filter(m => m.cameraLossRelief);
        assert.equal(signals.length, 1);
        publisher.receive({ ...signals[0], attempt: publisher.messages[0].attempt }); await turn();
        assert.deepEqual(encoding, { maxBitrate: 220000, maxFramerate: 30 });
        assert.equal(output.track, camera);
        await sample(persistent ? 14 : 0);
        if (persistent) {
            assert.deepEqual(viewer.fallback, ['quality']);
            assert.equal(viewer.evidence[0].trigger, 'video-continuous');
            assert.equal(viewer.evidence[0].lossPct, 54, 'peak of the whole incident, not only the last sample');
            assert.equal(viewer.evidence[0].badMs, 6000);
        } else {
            await publisher.tick(12000);
            assert.deepEqual(encoding, { maxBitrate: 900000, maxFramerate: 30 });
            assert.deepEqual(viewer.fallback, []);
        }
        assert.deepEqual(publisher.fallback, []);
        viewer.endpoint.dispose(); publisher.endpoint.dispose();
    }
});

test('camera relief ignores a retired stream beside a healthy one, muted or hidden cameras, missing frames without packet loss, and old servers', async () => {
    for (const mode of ['replaced', 'hidden', 'disabled', 'missing', 'frozen', 'older-server']) {
        const h = endpoint(true, true, { cameraLossRelief: mode !== 'older-server' });
        const p = await h.connected(false, mode !== 'disabled');
        if (mode === 'hidden') h.document.visibilityState = 'hidden';
        for (let i = 0; i <= 2; i++) {
            p.rows = mode === 'missing' ? [] : [row('video', {
                packetsLost: mode === 'frozen' ? 0 : i * 54, packetsReceived: i * 46, framesDecoded: mode === 'frozen' ? 20 : 20 + i * 60,
            })];
            if (mode === 'replaced') p.rows.push(row('video', { id: 'current', packetsLost: 0, packetsReceived: i * 100, framesDecoded: i * 60 }));
            await h.tick(2000);
        }
        assert.equal(h.messages.some(m => m.cameraLossRelief), false, mode);
        h.endpoint.dispose();
    }
});

test('camera relief recognizes an encoder backoff followed by a lossy decoding stall on the same stream', async () => {
    const burst = { lost: 54, packets: 46, decoded: 10 };
    const stalled = { lost: 1, packets: 6, decoded: 0 };
    const scenarios = [
        [burst, stalled, true], [stalled, burst, true],
        [stalled, stalled, false], [burst, { ...stalled, lost: 0 }, false], [burst, { ...stalled, packets: 0 }, false],
        [burst, { ...stalled, decoded: 1 }, false], [burst, { ...stalled, decoded: undefined }, false],
        [burst, { ...stalled, interval: 200 }, false], [burst, { ...stalled, ssrc: 2 }, false],
    ];
    for (const [first, second, expected] of scenarios) {
        const h = endpoint(false, true, { cameraLossRelief: true });
        const p = await h.connected(false, true);
        let frames = 0; let packets = 0; let lost = 0; let timestamp = 10000;
        const sample = async piece => {
            frames += piece.decoded || 0; packets += piece.packets; lost += piece.lost; timestamp += piece.interval || 2000;
            p.rows = [row('video', { ssrc: piece.ssrc || 1, timestamp, framesReceived: frames, packetsReceived: packets, packetsLost: lost,
                ...(piece.decoded !== undefined && { framesDecoded: frames }) })];
            await h.tick(2000);
        };
        await sample({ packets: 100, lost: 0, decoded: 60 });
        await sample(first); await sample(second);
        assert.equal(h.messages.some(m => m.cameraLossRelief), expected, JSON.stringify([first, second]));
        assert.deepEqual(h.fallback, []);
        h.endpoint.dispose();
    }
});


test('prefer redundant Opus only when supported both ways, preserving native alternatives on offer and answer', async () => {
    const red = { mimeType: 'audio/RED', clockRate: 48000, channels: 2 };
    const opus = { ...red, mimeType: 'audio/opus' };
    const dtmf = { ...red, mimeType: 'audio/telephone-event' };
    const caps = (...codecs) => ({ getCapabilities: () => ({ codecs }) });
    for (const teacher of [true, false]) {
        for (const mode of ['both', 'disabled', 'send-only', 'receive-only', 'unsupported', 'throws']) {
            const calls = [];
            const h = endpoint(teacher, true, {
                redundantAudio: mode !== 'disabled',
                senderCaps: mode === 'unsupported' ? undefined : mode === 'receive-only' ? caps(opus) : caps(opus, red),
                receiverCaps: mode === 'send-only' ? caps(opus) : caps(opus, dtmf, red),
                setCodecs(kind, codecs) {
                    calls.push([kind, ...codecs]);
                    if (mode === 'throws') throw Error('native stack rejects preferences');
                },
            });
            await h.connected(true, false);
            assert.deepEqual(calls, ['both', 'throws'].includes(mode) ? [['audio', red, opus, dtmf]] : []);
            assert(h.messages.some(m => m.kind === (teacher ? 'offer' : 'answer')));
            assert.deepEqual(h.fallback, []);
            h.endpoint.dispose();
        }
    }
});

test('lost microphone and camera state is repaired on a timer and after an outage, without repeating control flags', async () => {
    let drop = false;
    const h = endpoint(true, true, { send: m => m.kind !== 'media' || !drop });
    const peer = await h.connected(true, false);
    const audio = microphone();
    drop = true;
    await h.endpoint.setAudio(audio);
    const statuses = () => h.messages.filter(m => m.kind === 'media');
    const before = statuses().length;
    drop = false;
    await h.tick(999); assert.equal(statuses().length, before);
    await h.tick(1); assert.equal(statuses().length, before + 1);
    assert.equal(statuses().at(-1).audio, true);
    audio.enabled = false;
    await h.tick(11999); assert.equal(statuses().length, before + 1);
    await h.tick(1); assert.equal(statuses().at(-1).audio, false);
    peer.state('disconnected'); audio.enabled = true;
    await h.tick(1100); peer.state('connected');
    const { attempt, targetStreamId, ...status } = statuses().at(-1);
    assert.deepEqual(status, { kind: 'media', audio: true, video: false });
    assert.deepEqual(h.fallback, []);
    h.endpoint.dispose();
});

test('a camera-off or microphone-on update lost after send is repaired before a healthy lesson can switch', async () => {
    const t = endpoint(true);
    const s = endpoint(false, true, { diagnostics: true });
    await t.endpoint.setCamera(microphone('video'));
    await t.connected(false, false);
    const p = await s.connected(false, true);
    p.rows = [row('video', { timestamp: 2000, framesDecoded: 60, packetsReceived: 350 })];
    await t.tick(2000); await s.tick(2000);
    await t.endpoint.setCamera(null);
    await t.endpoint.setAudio(microphone());
    // Both were accepted locally but lost before delivery.
    const sent = t.messages.length;
    await t.tick(1999); assert.equal(t.messages.length, sent);
    await t.tick(1); assert.equal(t.messages.length, sent + 1);
    const { attempt, targetStreamId, ...status } = t.messages.at(-1);
    assert.deepEqual(status, { kind: 'media', audio: true, video: false });
    s.receive(status); await turn();
    for (let i = 2; i < 7; i++) {
        p.rows = [{ ...p.rows[0], timestamp: i * 2000 }, row('audio', { timestamp: i * 2000, packetsReceived: 100 * i })];
        await t.tick(2000); await s.tick(2000);
    }
    assert.equal(t.messages.length, sent + 1, 'one fast repeat, then the normal heartbeat');
    assert.deepEqual(s.fallback, []);
    assert.ok(s.tracks.some(([kind, track]) => kind === 'audio' && track));
    t.endpoint.dispose(); s.endpoint.dispose();
});

test('slow setup preparation is once per pair, never extends the deadline, and is skipped on a healthy path', async () => {
    let prepared = 0;
    const h = endpoint(true, true, { onSlowSetup() { prepared++; throw Error('asset unavailable'); } });
    h.endpoint.setPeer('p1'); await turn();
    await h.tick(3999); assert.equal(prepared, 0);
    await h.tick(1); await h.tick(7999);
    assert.equal(prepared, 1); assert.deepEqual(h.fallback, []);
    await h.tick(1); assert.deepEqual(h.fallback, ['timeout']);
    h.endpoint.setPeer('p2'); await turn(); await h.tick(4000);
    assert.equal(prepared, 2);
    h.endpoint.dispose();
    const call = endpoint(true, true, { onSlowSetup() { prepared++; } });
    await call.connected(true, false); await call.tick(14000);
    assert.equal(prepared, 2);
    call.endpoint.dispose();
});

test('early loss with queued, partially concealed speech prompts a sender check only, without changing fallback', async () => {
    for (const mode of ['queued-loss', 'healthy-queue', 'no-loss', 'unknown-silence', 'silence', 'no-samples', 'old-server']) {
        const h = endpoint(false, true, { diagnostics: true, voiceProtection: true, checkVoiceUplink: mode !== 'old-server' });
        const pc = await h.connected(true, true);
        for (let i = 0; i < 2; i++) {
            pc.rows = [row('audio', { packetsLost: i * (mode === 'no-loss' ? 0 : 8), packetsReceived: i * 92,
                timestamp: i * 2000, totalSamplesReceived: i * (mode === 'no-samples' ? 0 : 96000), concealedSamples: i * 6720,
                ...(mode !== 'unknown-silence' && { silentConcealedSamples: mode === 'silence' ? i * 6720 : 0 }),
                jitterBufferDelay: i * (mode === 'healthy-queue' ? 8 : 28.4), jitterBufferEmittedCount: i * 100 }),
            row('video', { packetsReceived: i * 160, framesDecoded: i * 50 })];
            await h.tick(2000);
        }
        assert.equal(h.messages.some(m => m.checkVoiceUplink), mode === 'queued-loss', mode);
        assert.equal(h.messages.some(m => m.protectVoice), false, mode);
        assert.deepEqual(h.fallback, []); h.endpoint.dispose();
    }
});
