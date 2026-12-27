const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const esbuild = require('esbuild');

const code = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '../packages/ui-default/components/lesson/screen_direct.ts')],
    bundle: true, write: false, format: 'cjs', platform: 'browser',
}).outputFiles[0].text;
const turn = () => new Promise(resolve => setImmediate(resolve));
const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
const picture = () => ({ kind: 'video', readyState: 'live', enabled: true, contentHint: '', stop() { assert.fail('borrowed capture stopped'); } });
const inbound = (framesDecoded, packetsReceived = 100, packetsLost = 0, extra = {}) => ({
    type: 'inbound-rtp', kind: 'video', id: 'r', framesDecoded, packetsReceived, packetsLost, jitter: 0, ...extra,
});

test('measures actual direct desktop payload independently on sender and viewer, retiring old counters', async () => {
    for (const publisher of [true, false]) {
        const h = setup(publisher), p = await h.start();
        const stats = (bytes, timestamp) => publisher
            ? { type: 'outbound-rtp', kind: 'video', id: 'desk', bytesSent: bytes, timestamp, framesEncoded: 24 }
            : inbound(24, 100, 0, { bytesReceived: bytes, timestamp });
        p.rows = [stats(2000, 1000)]; await h.tick(2000); assert.equal(h.link.bandwidth(), undefined);
        p.rows = [stats(32000, 3000)]; await h.tick(2000); assert.equal(h.link.bandwidth(), 120);
        p.rows = [stats(32000, 5000)]; await h.tick(2000); assert.equal(h.link.bandwidth(), 0);
        h.link.setPeer('replacement'); assert.equal(h.link.bandwidth(), undefined);
        h.link.dispose();
    }
});

function setup(publisher, { supported = true, rejectPriority = false, profile, globals, onSlowSetup } = {}) {
    let now = 0, ready = 0;
    const timers = new Map(), signals = [], peers = [], failures = [], tracks = [];
    class Peer {
        constructor(cfg) {
            this.cfg = cfg;
            this.connectionState = 'new'; this.iceConnectionState = 'new';
            this.rows = []; this.transceivers = []; this.candidates = [];
            peers.push(this);
        }
        addTransceiver(kind, init = {}) {
            const sender = {
                track: null, limits: null,
                async replaceTrack(track) { this.track = track; },
                getParameters() { return { encodings: [{}] }; },
                async setParameters(params) {
                    if (rejectPriority && params.degradationPreference) throw Error('optional field');
                    this.limits = params;
                },
            };
            const t = { sender, receiver: { track: picture() }, direction: init.direction, sendEncodings: init.sendEncodings };
            assert.equal(kind, 'video'); this.transceivers.push(t); return t;
        }
        async createOffer() { return { type: 'offer', sdp }; }
        async createAnswer() { return { type: 'answer', sdp }; }
        async setLocalDescription(d) { this.localDescription = d; }
        async setRemoteDescription(d) {
            this.remoteDescription = d;
            if (d.type === 'offer') this.ontrack({ track: this.addTransceiver('video').receiver.track });
        }
        async addIceCandidate(c) { assert.ok(this.remoteDescription); this.candidates.push(c); }
        async getStats() { return this.rows; }
        getTransceivers() { return this.transceivers; }
        state(s) { this.connectionState = s; this.onconnectionstatechange?.(); }
        close() { this.closed = true; }
    }
    const module = { exports: {} };
    vm.runInNewContext(code, {
        module, exports: module.exports, performance: { now: () => now }, crypto: webcrypto,
        RTCPeerConnection: supported ? Peer : undefined,
        setInterval(fn, ms) { timers.set(fn, ms); return fn; }, clearInterval(fn) { timers.delete(fn); },
        ...globals,
    });
    const link = module.exports.createDirectScreen({
        publisher, profile, onSlowSetup, iceServers: [{ urls: ['stun:local.invalid', 'turn:relay.invalid'], username: 'never-transferred' }],
        send(s) { signals.push(s); return true; }, onRemoteTrack(t) { tracks.push(t); },
        onFallback(r, evidence) { failures.push([r, evidence]); }, onReady() { ready++; },
    });
    const receive = (m, attempt = signals.find(s => s.kind === 'offer')?.attempt || 'lease-a', streamId = 'peer-a') =>
        link.receive({ streamId, attempt, targetStreamId: 'me', ...m });
    const tick = async ms => { now += ms; timers.forEach((_, fn) => fn()); await turn(); };
    const start = async () => {
        if (publisher) await link.setTrack(picture());
        link.setPeer('peer-a'); await turn();
        receive({ kind: publisher ? 'answer' : 'offer', sdp }); await turn();
        peers[0].state('connected'); await turn();
        return peers[0];
    };
    return { link, peers, signals, failures, tracks, timers, get ready() { return ready; }, receive, tick, start };
}

test('screen sends only a video transceiver, preserves capture ownership and limits cross-lease/relay candidates', async () => {
    const h = setup(true);
    const screen = picture();
    await h.link.setTrack(screen); h.link.setPeer('peer-a'); await turn();
    const p = h.peers[0], t = p.transceivers[0];
    assert.equal(t.direction, 'sendonly'); assert.equal(t.sender.track, screen);
    assert.equal(screen.contentHint, 'text'); assert.equal(t.sender.limits.degradationPreference, 'maintain-resolution');
    assert.equal(t.sender.limits.encodings[0].maxFramerate, 30);
    assert.deepEqual(JSON.parse(JSON.stringify(p.cfg.iceServers)), [{ urls: ['stun:local.invalid'] }]);
    const host = { candidate: 'candidate:1 1 UDP 1 127.0.0.1 10 typ host', sdpMid: '0' };
    const relay = { ...host, candidate: host.candidate.replace('typ host', 'typ relay') };
    h.receive({ kind: 'answer', sdp }, 'wrong');
    h.receive({ kind: 'ice', candidate: host }); h.receive({ kind: 'ice', candidate: host });
    h.receive({ kind: 'ice', candidate: relay }); h.receive({ kind: 'answer', sdp: sdp + 'a=' + relay.candidate + '\r\n' });
    await turn();
    assert.equal(p.candidates.length, 1); assert.equal(p.remoteDescription.sdp, sdp);
    h.link.dispose(); assert.equal(p.closed, true); assert.equal(screen.readyState, 'live');
    h.receive({ kind: 'offer', sdp }); await h.tick(20000);
    assert.equal(h.failures.length, 0);
});

test('retransmits unanswered offers, accepts duplicate offers without renegotiation and excludes audio m-lines', async () => {
    const h = setup(true); h.link.setPeer('peer-a'); await turn();
    await h.tick(2000); assert.equal(h.signals.filter(s => s.kind === 'offer').length, 2);
    const r = setup(false);
    r.link.setPeer('peer-a');
    r.receive({ kind: 'offer', sdp: sdp + 'm=audio 9\r\n' }, 'wrong-attempt');
    await turn(); assert.equal(r.signals.length, 0);
    r.receive({ kind: 'offer', sdp }); r.receive({ kind: 'offer', sdp }); await turn();
    assert.equal(r.peers[0].transceivers.length, 1);
    assert.equal(r.peers[0].transceivers[0].direction, 'recvonly');
    assert.equal(r.signals.filter(s => s.kind === 'answer').length, 2);
});

test('both desktop peers replay lost ICE during startup and retain their original fallback deadline', async () => {
    const host = { candidate: 'candidate:1 1 UDP 1 192.0.2.1 3000 typ host', sdpMid: '0' };
    for (const publisher of [true, false]) {
        const h = setup(publisher);
        h.link.setPeer('peer-a'); await turn();
        const p = h.peers[0];
        assert.equal(p.cfg.iceCandidatePoolSize || 0, publisher ? 0 : 1);
        h.receive({ kind: publisher ? 'answer' : 'offer', sdp }); await turn();
        p.onicecandidate({ candidate: { toJSON: () => host } });
        await h.tick(3000); await h.tick(3000); await h.tick(5000);
        assert.equal(h.signals.filter(signal => signal.kind === 'ice').length, 3);
        p.state('disconnected'); await h.tick(1000);
        assert.equal(h.failures.length, 1); assert.equal(h.failures[0][0], 'connect-timeout');
        h.link.dispose();
    }
});

test('a late screen path gets a fresh retry for both the publisher and viewer', async () => {
    for (const publisher of [true, false]) {
        const h = setup(publisher);
        h.link.setPeer('peer-a'); await turn();
        const p = h.peers[0];
        const gather = type => p.onicecandidate({ candidate: { toJSON: () => ({
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 3000 typ ' + type, sdpMid: '0',
        }) } });
        gather('host');
        if (!publisher) assert.equal(h.signals.length, 0, 'pooled candidate waits for the viewer answer');
        h.receive({ kind: publisher ? 'answer' : 'offer', sdp }); await turn();
        await h.tick(3000); await h.tick(3000); await h.tick(1500);
        gather('srflx');
        const count = () => h.signals.filter(m => m.candidate?.candidate.endsWith('srflx')).length;
        assert.equal(count(), 1);
        await h.tick(399);
        assert.equal(count(), 1);
        await h.tick(101);
        assert.equal(count(), 2, 'the next tick can recover a late route before the deadline');
        p.state('connected');
        await h.tick(2000);
        assert.equal(count(), 2); assert.deepEqual(h.failures, []); h.link.dispose();
    }
});

for (const publisher of [true, false]) {
    test(`screen ${publisher ? 'publisher' : 'viewer'} retries a new mapped path during a brief interruption only`, async () => {
        const h = setup(publisher);
        const p = await h.start(); h.link.confirmFrame();
        await h.tick(30000);
        const gather = port => p.onicecandidate({ candidate: { toJSON: () => ({
            candidate: `candidate:2 1 UDP 1 192.0.2.2 ${port} typ srflx`, sdpMid: '0',
        }) } });
        const attempts = port => h.signals.filter(m => m.candidate?.candidate.includes(` ${port} typ srflx`)).length;
        p.iceConnectionState = 'disconnected'; p.oniceconnectionstatechange();
        gather(3201); await h.tick(1000);
        assert.equal(attempts(3201), 1);
        await h.tick(1000);
        assert.equal(attempts(3201), 2, 'recover a lost first message while ICE is disconnected');
        p.iceConnectionState = 'completed'; p.oniceconnectionstatechange();
        await h.tick(6000);
        assert.equal(attempts(3201), 2, 'stop retrying after recovery');
        assert.deepEqual(h.failures, []);
        p.state('disconnected'); gather(3202);
        await h.tick(2000); await h.tick(2000); await h.tick(1499);
        assert.equal(attempts(3202), 3);
        assert.deepEqual(h.failures, []);
        await h.tick(1);
        assert.deepEqual(h.failures.map(([reason]) => reason), ['disconnected'], 'the 5500 ms deadline still applies');
        await h.tick(10000);
        assert.deepEqual(h.failures.map(([reason]) => reason), ['disconnected']);
        assert.equal(h.signals.filter(m => m.kind === 'offer' || m.kind === 'answer').length, 1);
        h.link.dispose();
    });
}

test('confirms incoming decoded picture then tolerates an indefinitely unchanged code page', async () => {
    const h = setup(false); const p = await h.start();
    assert.equal(h.ready, 0);
    p.rows = [inbound(1)]; await h.tick(2000);
    for (let i = 0; i < 400; i++) await h.tick(2000);
    assert.equal(h.ready, 1); assert.equal(h.failures.length, 0);
    h.link.confirmFrame(); assert.equal(h.ready, 1);
});

test('authorized receiver escalates a missing first frame or an actually frozen moving desktop once', async () => {
    const empty = setup(false); await empty.start(); await empty.tick(12500); await empty.tick(20000);
    assert.equal(empty.failures.length, 1); assert.equal(empty.failures[0][0], 'video-missing');
    const h = setup(false); const p = await h.start();
    p.rows = [inbound(3)]; await h.tick(2000);
    for (let i = 1; i <= 8; i++) {
        h.receive({ kind: 'progress', frames: i * 40 }); await turn(); await h.tick(2000);
    }
    assert.equal(h.failures.length, 1); assert.equal(h.failures[0][0], 'video-missing');
    assert.ok(h.failures[0][1].badMs >= 10000);
    assert.ok(!p.closed && h.tracks.at(-1), 'keeps direct picture until cloud can display');
});

test('loss without visible impairment stays direct; sustained loss with dropped frames records one fallback', async () => {
    const h = setup(false); const p = await h.start();
    for (let i = 1; i <= 8; i++) {
        p.rows = [inbound(i * 30, i * 75, i * 25)]; await h.tick(2000);
    }
    assert.equal(h.failures.length, 0);
    for (let i = 9; i <= 18; i++) {
        p.rows = [inbound(i * 22, i * 75, i * 25, { framesDropped: i * 5, jitter: .18 })]; await h.tick(2000);
    }
    assert.equal(h.failures.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(h.failures[0])), ['video-loss', { fps: 11, lossPct: 25, jitterMs: 180, badMs: 10000 }]);
});

for (const reason of ['video-missing', 'video-loss']) {
    test(`a brief screen interruption starts a fresh ${reason} window without losing the current picture`, async () => {
        const h = setup(false), p = await h.start();
        let n = 0;
        const impaired = async () => {
            n++;
            p.rows = [reason === 'video-missing' ? inbound(12)
                : inbound(n * 25, n * 75, n * 25, { framesDropped: n, jitter: .18 })];
            h.receive({ kind: 'progress', frames: n * 40 }); await turn();
            await h.tick(2000);
        };
        for (let i = 0; i < 5; i++) await impaired(); // one baseline, then 8 seconds of damage
        p.state('disconnected'); await h.tick(2000); p.state('connected'); await turn();
        assert.deepEqual(h.failures, []);
        assert.equal(h.ready, 1);
        assert.equal(h.tracks.length, 1);
        for (let i = 0; i < 4; i++) await impaired();
        assert.deepEqual(h.failures, []);
        await impaired(); await impaired();
        assert.deepEqual(h.failures.map(([why, evidence]) => [why, evidence.badMs]), [[reason, 10000]]);
        h.link.dispose();
    });
}

test('a pending stats read cannot stall a recovered screen or overwrite its new bandwidth baseline', async () => {
    for (const publisher of [false, true]) {
        const h = setup(publisher), p = await h.start();
        const stats = (bytes, timestamp) => [publisher
            ? { type: 'outbound-rtp', kind: 'video', id: 'desk', bytesSent: bytes, timestamp, framesEncoded: 24 }
            : inbound(24, 100, 0, { bytesReceived: bytes, timestamp })];
        p.rows = stats(2000, 1000); await h.tick(2000);
        p.rows = stats(32000, 3000); await h.tick(2000);
        assert.equal(h.link.bandwidth(), 120);
        let finish;
        p.getStats = () => new Promise(resolve => { finish = resolve; });
        await h.tick(2000);
        p.state('disconnected'); await h.tick(500);
        p.getStats = async () => p.rows;
        p.rows = stats(45000, 5500);
        p.state('connected'); await turn();
        assert.equal(h.link.bandwidth(), undefined);
        finish(stats(43000, 5000)); await turn();
        assert.equal(h.link.bandwidth(), undefined);
        p.rows = stats(85000, 7500); await h.tick(2000);
        assert.equal(h.link.bandwidth(), 160);
        assert.deepEqual(h.failures, []); h.link.dispose();
    }
});

test('screen quality yields first to congestion and explicit pressure from either classroom endpoint', async () => {
    const h = setup(true, { rejectPriority: true }); const p = await h.start(); const sender = p.transceivers[0].sender;
    const speed = () => sender.limits.encodings[0].maxBitrate;
    assert.equal(speed(), 3600000);
    p.rows = [{ type: 'remote-inbound-rtp', roundTripTime: .55 }]; await h.tick(2000);
    assert.equal(speed(), 1100000);
    h.receive({ kind: 'pressure', stressed: true }); await turn();
    assert.equal(speed(), 450000); assert.equal(sender.limits.encodings[0].maxFramerate, 5);
    h.link.setAudioPressure(true); h.receive({ kind: 'pressure', stressed: false }); await turn();
    assert.equal(speed(), 450000);
    p.rows = []; h.link.setAudioPressure(false); await h.tick(10000); assert.equal(speed(), 3600000);
    h.receive({ kind: 'pressure', stressed: true }); await turn(); await h.tick(17000);
    assert.equal(speed(), 1100000, 'a lost release signal expires into the intermediate tier');
    h.receive({ kind: 'pressure', stressed: false }); await turn();
    await h.tick(4000);
    assert.equal(speed(), 3600000, 'a late release cannot restart recovery after the 16-second expiry');
    const r = setup(false); await r.start();
    r.link.setAudioPressure(true); r.link.setAudioPressure(false);
    assert.deepEqual(r.signals.filter(s => s.kind === 'pressure').map(s => s.stressed), [true, false]);
});

for (const side of ['local', 'remote']) {
    test(`a ${side} voice release restores a 4K desktop in two steps and ignores repeated releases`, async () => {
        const h = setup(true, { profile: 'detail' }), p = await h.start();
        await h.link.setTrack({ ...picture(), getSettings: () => ({ width: 3840, height: 2160 }) });
        const limits = () => {
            const enc = p.transceivers[0].sender.limits.encodings[0];
            return [enc.maxBitrate, enc.maxFramerate, enc.scaleResolutionDownBy];
        };
        const pressure = async stressed => {
            if (side === 'local') h.link.setAudioPressure(stressed);
            else h.receive({ kind: 'pressure', stressed });
            await turn();
        };
        await pressure(false);
        assert.deepEqual(limits(), [14000000, 30, 1]);
        await pressure(true);
        assert.deepEqual(limits(), [450000, 2, 1]);
        await pressure(false);
        assert.deepEqual(limits(), [3000000, 6, 1]);
        await h.tick(3000); await pressure(false);
        assert.deepEqual(limits(), [3000000, 6, 1]);
        await h.tick(2000);
        assert.deepEqual(limits(), [14000000, 30, 1]);
        assert.deepEqual(h.failures, []); h.link.dispose();
    });
}

test('the last voice release and path congestion both constrain recovery, but not the next peer', async () => {
    const h = setup(true), p = await h.start();
    const speed = () => p.transceivers[0].sender.limits.encodings[0].maxBitrate;
    h.link.setAudioPressure(true); h.receive({ kind: 'pressure', stressed: true }); await turn();
    h.link.setAudioPressure(false); await h.tick(6000);
    assert.equal(speed(), 450000, 'remote pressure remains active');
    h.receive({ kind: 'pressure', stressed: false }); await turn();
    assert.equal(speed(), 1100000);
    p.rows = [{ type: 'remote-inbound-rtp', fractionLost: .08 }]; await h.tick(2000);
    p.rows = []; await h.tick(5000);
    assert.equal(speed(), 1100000, 'path protection outlasts voice recovery');
    await h.tick(3000); assert.equal(speed(), 3600000);
    h.link.setAudioPressure(true); await turn(); h.link.setAudioPressure(false); await turn();
    assert.equal(speed(), 1100000);
    h.link.setPeer('peer-b'); await turn();
    assert.equal(h.peers[1].transceivers[0].sendEncodings[0].maxBitrate, 3600000);
    assert.deepEqual(h.failures, []); h.link.dispose();
});

for (const behavior of ['missing', 'rejected', 'pending']) {
    test(`HD screen pressure expires on time with ${behavior} browser statistics`, async () => {
        const h = setup(true), p = await h.start();
        await h.link.setTrack({ ...picture(), getSettings: () => ({ width: 3840, height: 2160 }) });
        const limits = () => {
            const enc = p.transceivers[0].sender.limits.encodings[0];
            return [enc.maxBitrate, enc.maxFramerate];
        };
        p.rows = [{ type: 'remote-inbound-rtp', fractionLost: .08 }]; await h.tick(2000);
        assert.deepEqual(limits(), [3000000, 6]);
        p.getStats = behavior === 'missing' ? undefined : behavior === 'pending'
            ? () => new Promise(() => {}) : async () => { throw Error('stats unavailable'); };
        await h.tick(7999); assert.deepEqual(limits(), [3000000, 6]);
        await h.tick(1); assert.deepEqual(limits(), [14000000, 30]);
        h.link.setAudioPressure(true); await turn();
        await h.tick(18000); assert.deepEqual(limits(), [450000, 2]);
        h.link.setAudioPressure(false); await turn();
        await h.tick(4999); assert.deepEqual(limits(), [3000000, 6]);
        await h.tick(1); assert.deepEqual(limits(), [14000000, 30]);
        h.receive({ kind: 'pressure', stressed: true }); await turn();
        await h.tick(15999); assert.deepEqual(limits(), [450000, 2]);
        await h.tick(1); assert.deepEqual(limits(), [3000000, 6]);
        await h.tick(5000); assert.deepEqual(limits(), [14000000, 30]);
        assert.deepEqual(h.failures, []); h.link.dispose();
    });
}

test('short disconnection and a replaced lease do not assign an earlier failure to a new screen', async () => {
    const h = setup(true); const p = await h.start();
    p.state('disconnected'); await h.tick(3000); p.state('connected');
    assert.equal(h.failures.length, 0);
    p.state('disconnected'); await h.tick(6000); assert.equal(h.failures[0][0], 'disconnected');
    const stale = p.onconnectionstatechange;
    h.link.setPeer('peer-b'); await turn(); stale(); await h.tick(12001);
    assert.equal(h.failures.length, 2); assert.equal(h.failures[1][0], 'connect-timeout');
    const unsupported = setup(true, { supported: false });
    unsupported.link.setPeer('peer-a'); assert.equal(unsupported.failures[0][0], 'unsupported');
});

test('docked video caps 4K and portrait desktops before negotiation, protects voice, and keeps full capture ownership', async () => {
    const h = setup(true, { rejectPriority: true, profile: 'preview' });
    const raw = picture();
    let size = { width: 3840, height: 2160 };
    raw.getSettings = () => size;
    await h.link.setTrack(raw); h.link.setPeer('peer-a'); await turn();
    const p = h.peers[0], t = p.transceivers[0], encoding = () => t.sender.limits.encodings[0];
    assert.deepEqual({ ...t.sendEncodings[0] }, { maxBitrate: 420000, maxFramerate: 15, scaleResolutionDownBy: 6 });
    h.receive({ kind: 'answer', sdp }); await turn(); p.state('connected'); await turn();
    assert.equal(encoding().maxFramerate, 15); assert.equal(encoding().scaleResolutionDownBy, 6);
    // A browser can change display settings without replacing the capture track.
    size = { width: 1080, height: 1920 }; await h.tick(2000);
    assert.equal(encoding().scaleResolutionDownBy, 4.8);
    p.rows = [{ type: 'remote-inbound-rtp', roundTripTime: .51 }]; await h.tick(2000);
    assert.equal(encoding().maxFramerate, 7); assert.equal(encoding().maxBitrate, 180000);
    h.receive({ kind: 'pressure', stressed: true }); await turn();
    assert.equal(encoding().maxFramerate, 2); assert.equal(encoding().maxBitrate, 64000);
    p.rows = []; await h.tick(17000);
    assert.equal(encoding().maxFramerate, 15); assert.equal(encoding().maxBitrate, 420000);
    size = { width: 320, height: 180 }; await h.tick(2000);
    assert.equal(encoding().scaleResolutionDownBy, 1); assert.equal(t.sender.track, raw);
    h.link.dispose(); assert.equal(raw.readyState, 'live');
});

test('full screen preserves native text size up to orientation-aware 4K and budgets for the actual pixels', async () => {
    const h = setup(true); const raw = picture();
    let size = { width: 640, height: 360 };
    raw.getSettings = () => size;
    await h.link.setTrack(raw); h.link.setPeer('peer-a'); await turn();
    const p = h.peers[0], t = p.transceivers[0], enc = () => t.sender.limits.encodings[0];
    assert.equal(raw.contentHint, 'text');
    assert.equal(t.sendEncodings[0].maxBitrate, 1400000);
    h.receive({ kind: 'answer', sdp }); await turn(); p.state('connected'); await turn();
    for (const [width, height, scale, bitrate] of [
        [640, 360, 1, 1400000], [1280, 720, 1, 3000000], [1920, 1080, 1, 5500000],
        [2560, 1440, 1, 8500000], [2880, 1800, 1, 14000000], [3840, 2160, 1, 14000000],
        [1080, 1920, 1, 5500000], [2160, 3840, 1, 14000000],
        [5120, 1440, 4 / 3, 14000000], [2880, 5120, 4 / 3, 14000000],
    ]) {
        size = { width, height }; await h.tick(2000);
        assert.equal(enc().scaleResolutionDownBy, scale, width + ' x ' + height);
        assert.equal(enc().maxBitrate, bitrate); assert.equal(enc().maxFramerate, 30);
    }
    // A temporarily overloaded encoder keeps text resolution and gives voice headroom.
    p.rows = [{ type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'cpu' }];
    await h.tick(2000); assert.equal(enc().maxFramerate, 6); assert.equal(enc().scaleResolutionDownBy, 4 / 3);
    h.link.setAudioPressure(true); await turn(); assert.equal(enc().maxBitrate, 450000); assert.equal(enc().maxFramerate, 2);
    p.rows = []; h.link.setAudioPressure(false); await h.tick(10000); assert.equal(enc().maxFramerate, 30);
});

test('preview applies rate to its own capture clone, releases it when docking changes and never throttles the original', async () => {
    const h = setup(true, { profile: 'preview' });
    const raw = picture(), owned = picture(), applied = [];
    let released = 0;
    raw.clone = () => owned;
    raw.applyConstraints = () => assert.fail('the shared capture belongs to the screen owner');
    owned.stop = () => { released++; };
    owned.getConstraints = () => ({ width: { max: 640 } });
    owned.applyConstraints = async c => { applied.push(c); };
    await h.link.setTrack(raw); h.link.setPeer('peer-a'); await turn();
    const sender = h.peers[0].transceivers[0].sender;
    assert.equal(sender.track, owned); assert.equal(raw.contentHint, ''); assert.equal(owned.contentHint, 'detail');
    assert.deepEqual(JSON.parse(JSON.stringify(applied)), [{ width: { max: 640 }, frameRate: { ideal: 15, max: 15 } }]);
    h.link.setAudioPressure(true); await turn();
    assert.equal(applied.at(-1).frameRate.max, 2);
    h.link.setAudioPressure(false); await turn(); assert.equal(applied.at(-1).frameRate.max, 15);
    await h.link.setTrack(null); assert.equal(sender.track, null); assert.equal(released, 1);
    h.link.dispose(); assert.equal(released, 1);
});

test('without a canvas sampler, a browser ignoring both preview fps controls falls back once, while brief noise stays direct', async () => {
    const h = setup(true, { profile: 'preview' });
    const pc = await h.start();
    let frames = 0;
    async function sendAt(fps) {
        frames += fps * 2;
        pc.rows = [{ type: 'outbound-rtp', kind: 'video', id: 's', framesSent: frames }];
        await h.tick(2000);
    }
    for (const fps of [15, 30, 30, 15, 15, 15]) await sendAt(fps);
    assert.deepEqual(h.failures, []);
    h.link.setAudioPressure(true); await turn();
    for (const fps of [15, 15, 15, 15, 15]) await sendAt(fps);
    assert.equal(h.failures.length, 1); assert.equal(h.failures[0][0], 'unsupported');
    assert.equal(h.failures[0][1].badMs, 6000);
});

test('the preview sampler waits for a real first frame, protects audio and is released when the route closes', async () => {
    let timerCleared = 0, sampledStopped = 0, paints = 0;
    const video = { style: {}, setAttribute() {}, readyState: 0, play: async () => {}, pause() {}, remove() { this.removed = true; } };
    const sampled = { ...picture(), getSettings: () => ({ width: 640, height: 360 }), stop() { sampledStopped++; } };
    const canvas = { getContext: () => ({ drawImage() { paints++; } }), captureStream: () => ({ getVideoTracks: () => [sampled] }) };
    const document = { createElement: tag => tag === 'video' ? video : canvas, body: { append() {} } };
    const h = setup(true, { profile: 'preview', globals: { document, MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
        setTimeout: () => 1, clearTimeout: () => { timerCleared++; } } });
    const pc = await h.start(), sender = pc.transceivers[0].sender, raw = sender.track;
    for (let i = 1; i <= 5; i++) {
        pc.rows = [{ type: 'outbound-rtp', kind: 'video', framesSent: i * 60 }];
        await h.tick(2000);
    }
    assert.equal(sender.track, raw);
    assert.equal(video.srcObject.tracks[0], raw);
    Object.assign(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
    await h.tick(1000);
    assert.equal(sender.track, sampled); assert.ok(paints > 0); assert.ok(timerCleared > 0);
    assert.equal(canvas.width, 640); assert.equal(canvas.height, 360);
    assert.ok([...h.timers.values()].includes(67)); assert.equal(sender.limits.encodings[0].scaleResolutionDownBy, 1);
    h.link.setAudioPressure(true); await turn(); assert.ok([...h.timers.values()].includes(500));
    assert.deepEqual(h.failures, []); assert.equal(h.peers.length, 1); assert.equal(h.signals.filter(s => s.kind === 'offer').length, 1);
    h.link.dispose(); assert.equal(sampledStopped, 1); assert.equal(video.removed, true);
    assert.equal(video.srcObject, null); assert.equal(h.timers.size, 0);
});

test('screen fallback evidence is bounded, distinguishes capture and encoding, and never includes screen contents', async () => {
    const h = setup(false); const p = await h.start();
    p.rows = [inbound(10)]; await h.tick(2000);
    const diagnostic = { captureWidth: 2560, captureHeight: 1440, width: 1920, height: 1080, rttMs: 123.45,
        limitation: 'bandwidth', pixels: 'must never be saved' };
    for (let i = 1; i <= 10; i++) {
        h.receive({ kind: 'progress', frames: i * 33, ...diagnostic }); await turn(); await h.tick(1501.437);
    }
    assert.equal(h.failures[0][0], 'video-missing');
    const e = JSON.parse(JSON.stringify(h.failures[0][1]));
    assert.deepEqual(e, { captureWidth: 2560, captureHeight: 1440, width: 1920, height: 1080, fps: 0,
        limitation: 'bandwidth', rttMs: 123, badMs: 10510 });
    const waiting = setup(false); waiting.link.setPeer('peer-a'); await waiting.tick(45099.9);
    assert.equal(waiting.failures[0][1].badMs, 30000);
    const sender = setup(true); const peer = await sender.start();
    const local = picture(); local.getSettings = () => ({ width: 1440, height: 900 });
    await sender.link.setTrack(local);
    peer.rows = [{ type: 'remote-inbound-rtp', roundTripTime: .109 }, { type: 'outbound-rtp', kind: 'video', framesEncoded: 40,
        frameWidth: 1280, frameHeight: 800, qualityLimitationReason: 'cpu' }];
    await sender.tick(2000);
    const sent = sender.signals.find(event => event.kind === 'progress');
    assert.equal(sent.captureWidth, 1440); assert.equal(sent.width, 1280);
    assert.equal(sent.rttMs, 109); assert.equal(sent.limitation, 'cpu'); assert.equal(sent.fps, undefined);
});

test('only slow HD desktop paths prepare cloud fallback, never a low-resolution preview', async () => {
    for (const publisher of [true, false]) {
        for (const profile of ['detail', 'preview']) {
            let prepared = 0;
            const h = setup(publisher, { profile, onSlowSetup() { prepared++; } });
            h.link.setPeer('peer-a'); await turn();
            await h.tick(3999); assert.equal(prepared, 0);
            await h.tick(1); await h.tick(7999);
            assert.equal(prepared, profile === 'detail' ? 1 : 0);
            assert.equal(h.failures.length, 0);
            await h.tick(1); assert.equal(h.failures[0][0], 'connect-timeout');
            h.link.dispose();
        }
    }
});
