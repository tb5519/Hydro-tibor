const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const { transformSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
function load(file, dependencies = {}, globals = {}) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, file), 'utf8'), {
        loader: 'ts', format: 'cjs', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code, { module, exports: module.exports, Buffer, URL, Date, process, console,
        require: (name) => dependencies[name] ?? require(name), ...globals });
    return module.exports;
}
const protocol = load('packages/hydrooj/src/lib/lesson.ts');
const code = (expected) => (error) => error.code === expected;
const audio = Buffer.alloc(640, 127).toString('base64');
// Small baseline JPEG SOF fixture. The protocol bounds dimensions before decode.
function jpeg(width = 320, height = 240, padding = 0) {
    const header = Buffer.from([255, 216, 255, 192, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255,
        1, 1, 17, 0, 255, 217]);
    const bytes = Buffer.concat([header.subarray(0, -2), Buffer.alloc(padding), header.subarray(-2)]);
    return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}
const tab = (uid) => `lesson-tab-${uid}-testing`;
describe('lesson media protocol', () => {
    it('retains bounded connection stages for AV and screen fallback without storing network addresses', () => {
        const base = { lessonId: 'lesson-testing', targetStreamId: 'other-socket' };
        const setup = { stage: 'checking-path', localCandidates: 'host', remoteCandidates: 'mapped', elapsedMs: 12000 };
        const av = s => ({ ...base, type: 'av-fallback', reason: 'timeout', evidence: { trigger: 'connect-timeout', setup: s } });
        const screen = s => ({ ...base, type: 'screen-fallback', reason: 'connect-timeout', publisher: 'teacher', screenId: 'screen-1234', setup: s });
        for (const message of [av, screen]) {
            protocol.validateLessonMessage(message(setup));
            const checks = { atMs: 8000, measured: 4, sent: 3, answered: 0 };
            protocol.validateLessonMessage(message({ ...setup, checks }));
            for (const received of [0, 2, checks.measured]) {
                protocol.validateLessonMessage(message({ ...setup, checks: { ...checks, received } }));
            }
            for (const extra of [{ ip: 'private' }, { atMs: 12001 }, { sent: 5 }, { measured: 0 }, { answered: -1 },
                { received: 5 }, { received: -1 }, { received: '2' }, { received: null }, { received: 1.5 }]) {
                assert.throws(() => protocol.validateLessonMessage(message({ ...setup, checks: { ...checks, ...extra } })), code('INVALID_MESSAGE'));
            }
            for (const change of [{ address: 'private' }, { localCandidates: 'private' }, { stage: 'other' }, { elapsedMs: -1 }]) {
                assert.throws(() => protocol.validateLessonMessage(message({ ...setup, ...change })), code('INVALID_MESSAGE'));
            }
        }
        assert.deepEqual(protocol.screenFallbackDiagnostics(screen(setup)).setup, setup);
    });
    it('only admits bounded numeric quality summaries and boolean speech signals', () => {
        const targetStreamId = 'other-socket';
        const signal = { type: 'av-signal', lessonId: 'lesson-testing', targetStreamId, attempt: 'ice1', kind: 'media', audio: true, video: false };
        for (const extension of [{ speaking: true }, { speaking: false }, { speechCheck: true }, { protectVoice: true }, { checkVoiceUplink: true }, { cameraLossRelief: true }]) {
            protocol.validateLessonMessage({ ...signal, ...extension });
        }
        for (const extension of [{ speaking: 'yes' }, { protectVoice: false }, { protectVoice: 1 }, { checkVoiceUplink: 1 }, { checkVoiceUplink: false }, { checkVoiceUplink: true, protectVoice: true }, { cameraLossRelief: false }, { cameraLossRelief: 1 }, { speechCheck: false }, { speechCheck: true, speaking: false }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...signal, ...extension }), code('INVALID_MESSAGE'));
        }
        const evidence = { trigger: 'sample', badMs: 10000, windowMs: 30000, lossPct: 0, jitterMs: 50 };
        const pulse = (change) => ({ type: 'pulse', quality: { targetStreamId, evidence: { ...evidence, ...change } } });
        protocol.validateLessonMessage(pulse({}));
        for (const extra of [{ trigger: 'private text' }, { at: 100 }, { address: 'private' }, { lossPct: 101 },
            { windowMs: 9000 }, { jitterMs: -1 }, { concealPct: Infinity }, { bufferMs: 1.5 }]) {
            assert.throws(() => protocol.validateLessonMessage(pulse(extra)), code('INVALID_MESSAGE'));
        }
        assert.throws(() => protocol.validateLessonMessage({ ...pulse({}), uid: 42 }), code('INVALID_MESSAGE'));
        const fallback = { type: 'av-fallback', lessonId: signal.lessonId, targetStreamId, reason: 'quality' };
        protocol.validateLessonMessage({ ...fallback, evidence: { ...evidence, trigger: 'audio-intermittent' } });
        assert.throws(() => protocol.validateLessonMessage({ ...fallback, evidence }), code('INVALID_MESSAGE'));
    });
    it('accepts only bounded desktop coordinates and plain text in screen marks', () => {
        const packet = { strokeId: 'stroke-teacher-1', phase: 'start', sequence: 0, points: [[4, 5]] };
        const mark = { width: 1280, height: 720, packet };
        const message = { type: 'screen-mark', lessonId: 'lesson-testing', targetStreamId: 'student-tab-a', requestId: 3, mark };
        protocol.validateLessonMessage(message);
        const note = { phase: 'note', sequence: 2, points: [], note: { text: '观察一下这里', x: 10, y: 8, width: 160, height: 44 } };
        protocol.validateLessonMessage({ ...message, mark: { ...mark, packet: { ...packet, ...note } } });
        for (const change of [{ requestId: 0 }, { targetStreamId: 'x' }, { mark: { ...mark, width: 10000 } },
            ...[{ anchor: {} }, { points: [[2000, 0]] }, { points: Array(33).fill([0, 0]) },
                { ...note, note: { ...note.note, text: 'x'.repeat(1001) } }].map(extra => ({ mark: { ...mark, packet: { ...packet, ...extra } } }))]) {
            assert.throws(() => protocol.validateLessonMessage({ ...message, ...change }), code('INVALID_MESSAGE'));
        }
        const limiter = new protocol.LessonRateLimit();
        for (let i = 0; i < 45; i++) assert(limiter.accept('screen-mark', 100, 1000));
        assert.equal(limiter.accept('screen-mark', 100, 1000), false);
        assert(limiter.accept('pulse', 0, 1000));
    });
    it('accepts only peer-bound relative-time numeric endpoint measurements and known screen modes', () => {
        const targetStreamId = 'teacher-socket';
        const endpoint = { targetStreamId, ageMs: 1200, audioSendKbps: 32, cameraSendKbps: 720, cameraReliefKbps: 220, rttMs: 80,
            teacherScreen: { mode: 'off' }, studentScreen: { mode: 'preview', kbps: 280 } };
        const quality = { targetStreamId, ageMs: 2100, evidence: { trigger: 'sample' }, endpoint };
        protocol.validateLessonMessage({ type: 'pulse', endpoint, quality });
        protocol.validateLessonMessage({ type: 'av-fallback', lessonId: 'lesson-id', targetStreamId,
            ageMs: 100000, evidence: { trigger: 'audio-stalled' }, endpoint });
        protocol.validateLessonMessage({ type: 'av-fallback', lessonId: 'lesson-id', targetStreamId,
            reason: 'quality', ageMs: 0, evidence: { trigger: 'video-missing' }, endpoint });
        for (const extra of [{ audioSendKbps: -1 }, { cameraSendKbps: -1 }, { cameraSendKbps: 1000001 },
            { cameraReliefKbps: 0 }, { cameraReliefKbps: -1 }, { cameraReliefKbps: 1000001 }, { cameraReliefKbps: 7.1 }, { rttMs: 70000 }, { ageMs: 15001 }, { timestamp: 100 }, { ip: 'hidden' },
            { teacherScreen: { mode: 'directly' } }, { teacherScreen: { mode: 'trtc', secret: 'text' } }, { studentScreen: { mode: 'off', kbps: 2 } }]) {
            assert.throws(() => protocol.validateLessonMessage({ type: 'pulse', endpoint: { ...endpoint, ...extra } }), code('INVALID_MESSAGE'));
        }
        assert.throws(() => protocol.validateLessonMessage({ type: 'pulse', quality: { ...quality, targetStreamId: 'wrong-peer' } }), code('INVALID_MESSAGE'));
        assert.throws(() => protocol.validateLessonMessage({ type: 'endpoint-reading', ...endpoint }), code('INVALID_MESSAGE'));
    });
    it('validates bounded, socket-addressed classroom signaling and leaves capacity for ordinary controls', () => {
        const base = { type: 'av-signal', kind: 'offer', lessonId: 'lesson-testing', targetStreamId: 'student-socket', attempt: 'rtc1' };
        protocol.validateLessonMessage({ ...base, sdp: 'v=0\r\na=test\r\n' });
        protocol.validateLessonMessage({ ...base, kind: 'ice', candidate: { candidate: '', usernameFragment: null, sdpMLineIndex: 0, sdpMid: '0' } });
        protocol.validateLessonMessage({ ...base, kind: 'media', video: true, audio: false });
        for (const change of [{ sdp: 'v=0\n' + 'x'.repeat(65536) }, { sdp: 'not SDP' }, { type: 'rollback' },
            { kind: 'ice', candidate: { candidate: 'x'.repeat(2049) } }, { kind: 'media', audio: false },
            { kind: 'ice', candidate: { candidate: 'x', data: 'unused' } }, { targetStreamId: '' },
            { streamId: 'spoofed-socket' }, { uid: 123 }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...base, ...change }), code('INVALID_MESSAGE'));
        }
        assert.throws(() => protocol.validateLessonMessage({ type: 'join', lessonId: 'lesson-testing', tabId: tab(2), p2p: true }), code('INVALID_MESSAGE'));
        const limiter = new protocol.LessonRateLimit();
        for (let i = 0; i < 96; i++) assert(limiter.accept('av-signal', 0, 1000));
        assert.equal(limiter.accept('av-signal', 0, 1000), false);
        assert(limiter.accept('pulse', 0, 1000));
        assert(limiter.accept('av-signal', 0, 11000));
    });
    it('allows only bounded JPEG snapshots on a separate five-second budget', () => {
        const frame = { type: 'screen-snapshot', lessonId: 'lesson-testing', seq: 1, data: jpeg(640, 400) };
        protocol.validateLessonMessage(frame);
        for (const change of [{ data: jpeg(641, 400) }, { data: jpeg(640, 401) }, { data: jpeg(640, 400, 65536) },
            { data: 'data:text/plain;base64,aGk=' }, { ticket: 3 }, { seq: -1 }, { streamId: 'spoof' }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...frame, ...change }), code('INVALID_MESSAGE'));
        }
        const control = { lessonId: frame.lessonId, snapshots: true };
        for (const change of [{ type: 'screen-view', watching: false }, { type: 'screen-view', watching: true, mode: 'detail' },
            { type: 'screen-state', state: 'declined' }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...control, ...change }), code('INVALID_MESSAGE'));
        }
        const limiter = new protocol.LessonRateLimit();
        assert(limiter.accept(frame.type, frame.data.length, 10000));
        assert(!limiter.accept(frame.type, frame.data.length, 14000));
        assert(limiter.accept(frame.type, frame.data.length, 15000));
    });
    it('negotiates direct previews separately and preserves a bounded snapshot fallback', () => {
        const pulse = { type: 'pulse', screenDirect: true, screenPreviewDirect: true };
        const view = { type: 'screen-view', watching: true, mode: 'preview', snapshots: true,
            lessonId: 'lesson-12345', screenId: 'preview-12345' };
        protocol.validateLessonMessage(pulse);
        protocol.validateLessonMessage(view);
        for (const invalid of [{ type: 'pulse', screenPreviewDirect: true }, { ...pulse, screenPreviewDirect: false },
            { ...view, snapshots: false }, { ...view, mode: 'detail' }, { ...view, watching: false }, { ...view, screenId: 'short' }]) {
            assert.throws(() => protocol.validateLessonMessage(invalid), code('INVALID_MESSAGE'));
        }
    });
    it('validates camera receive windows and JPEG tickets while accepting existing untagged frames', () => {
        const window = { type: 'camera-window', lessonId: 'lesson-testing', seq: 1, level: 0 };
        const frame = { type: 'video', lessonId: window.lessonId, seq: 0, data: jpeg() };
        for (const level of [0, 1, 2, 3]) protocol.validateLessonMessage({ ...window, level });
        for (const seen of [0, 1, Number.MAX_SAFE_INTEGER]) protocol.validateLessonMessage({ ...window, seen });
        protocol.validateLessonMessage(frame);
        protocol.validateLessonMessage({ ...frame, ticket: Number.MAX_SAFE_INTEGER });
        const invalid = [
            { ...window, lessonId: 'bad' }, { ...window, seq: 0 }, { ...window, seq: '1' }, { ...window, seq: 1.5 },
            { ...window, level: -1 }, { ...window, level: 4 }, { ...window, level: '2' }, { ...window, level: null },
            { ...window, uid: 2 }, { ...window, to: 10 }, { ...window, data: audio }, { ...window, streamId: 'elsewhere' },
            ...[-1, '1', NaN, 1.25, null, Number.MAX_SAFE_INTEGER + 1].map(seen => ({ ...window, seen })),
            ...[0, -1, '2', NaN, 1.25, null, Number.MAX_SAFE_INTEGER + 1].map(ticket => ({ ...frame, ticket })),
            { ...frame, seen: 0 }, { ...window, ticket: 1 }, { ...frame, level: 2 },
            { type: 'audio', lessonId: window.lessonId, seq: 1, data: audio, ticket: 0 },
            { ...frame, type: 'screen', ticket: 0 },
        ];
        for (const message of invalid) assert.throws(() => protocol.validateLessonMessage(message), code('INVALID_MESSAGE'));
    });
    it('limits repeated camera requests independently from microphone, video and room heartbeats', () => {
        const limiter = new protocol.LessonRateLimit();
        for (let second = 0; second < 60; second++) {
            const start = 100000 + second * 1000;
            let accepted = 0;
            for (let ms = 0; ms < 1000; ms += 5) if (limiter.accept('camera-window', 0, start + ms)) accepted++;
            assert(accepted > 0 && accepted <= 8);
            assert.equal(limiter.accept('audio', 856, start + 999), true);
            assert.equal(limiter.accept('video', 24000, start + 999), true);
            if (second % 5 === 0) assert.equal(limiter.accept('pulse', 0, start + 999), true);
        }
    });
    it('validates bounded screen pictures and only the narrow screen-view and screen-state controls', () => {
        protocol.validateLessonMessage({ type: 'screen-view', lessonId: 'lesson-testing', watching: true });
        protocol.validateLessonMessage({ type: 'screen-view', lessonId: 'lesson-testing', watching: false });
        for (const state of ['sharing', 'stopped', 'declined']) {
            protocol.validateLessonMessage({ type: 'screen-state', lessonId: 'lesson-testing', state });
        }
        const receipt = { type: 'screen-state', lessonId: 'lesson-testing', state: 'requested', requestId: 1 };
        protocol.validateLessonMessage(receipt);
        protocol.validateLessonMessage({ type: 'screen', lessonId: 'lesson-testing', seq: 0, data: jpeg(1280, 720) });
        const request = { type: 'screen-window', lessonId: 'lesson-testing', seq: 1, level: 3, seen: 0 };
        protocol.validateLessonMessage(request);
        protocol.validateLessonMessage({ type: 'screen', lessonId: request.lessonId, seq: 0, data: jpeg(), ticket: 1 });
        protocol.validateLessonMessage({ type: 'screen-view', lessonId: request.lessonId, watching: true, flow: true });
        protocol.validateLessonMessage({ type: 'screen-state', lessonId: request.lessonId, state: 'sharing', flow: true });
        for (const value of [
            { ...request, seq: 0 }, { ...request, seen: -1 }, { ...request, level: 4 }, { ...request, uid: 2 },
            { type: 'screen-view', lessonId: request.lessonId, watching: false, flow: true },
            { type: 'screen-state', lessonId: request.lessonId, state: 'stopped', flow: true },
            { type: 'screen-state', lessonId: request.lessonId, state: 'sharing', flow: 'yes' },
            { type: 'screen-view', lessonId: 'lesson-testing', watching: 1 },
            { type: 'screen-view', lessonId: 'lesson-testing' },
            { type: 'screen-view', lessonId: 'lesson-testing', watching: true, uid: 10 },
            { type: 'screen-view', lessonId: 'lesson-testing', watching: true, requestId: 1 },
            ...[undefined, null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].map((requestId) => ({ ...receipt, requestId })),
            { ...receipt, snapshots: true },
            { type: 'screen-state', lessonId: 'lesson-testing', state: 'granted' },
            { type: 'screen-state', lessonId: 'lesson-testing', state: 'sharing', to: 2 },
            { type: 'screen', lessonId: 'lesson-testing', seq: -1, data: jpeg() },
            { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: jpeg(1921, 1080) },
            { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: jpeg(1920, 1081) },
            { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: jpeg(1280, 720, 200000) },
            { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: 'data:image/svg+xml;base64,PHN2Zz4=' },
            { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: jpeg(), streamId: 'forged-stream' },
        ]) assert.throws(() => protocol.validateLessonMessage(value), code('INVALID_MESSAGE'));
    });
    it('checks the exposed strip and optional patch against the negotiated desktop geometry', () => {
        const scroll = { x: 40, y: 10, w: 800, h: 500, dy: -16 };
        const tile = { x: 40, y: 494, width: 1280, height: 720, base: 1, scroll };
        const packet = { type: 'screen', lessonId: 'lesson-testing', seq: 2, ticket: 1, sharp: true, tile, data: jpeg(800, 16) };
        protocol.validateLessonMessage(packet);
        protocol.validateLessonMessage({ ...packet, tile: { ...tile, y: 10, scroll: { ...scroll, dy: 16 } } });
        const extra = { x: 12, y: 24, w: 24, h: 30 };
        protocol.validateLessonMessage({ ...packet, data: jpeg(800, 46), tile: { ...tile, extras: [extra] } });
        const piece = { w: 800, h: 46, y: 20 };
        const part = { ...packet, data: jpeg(800, 26), tile: { ...tile, extras: [extra], piece } };
        protocol.validateLessonMessage(part);
        protocol.validateLessonMessage({ ...packet, tile: { ...tile, scroll: undefined, piece: { w: 800, h: 200, y: 100 } } });
        for (const bad of [
            { ...part, sharp: undefined }, { ...part, tile: { ...part.tile, base: undefined } },
            ...[{ y: -1 }, { y: 21 }, { h: 47 }, { w: 799 }, { h: 1081 }, { y: 1.5 }, { ignored: true }].map(changes => ({
                ...part, tile: { ...part.tile, piece: { ...piece, ...changes } },
            })),
            { ...packet, tile: { ...tile, scroll: undefined, piece: { w: 800, h: 227, y: 0 } } },
            { ...packet, sharp: undefined }, { ...packet, tile: { ...tile, base: undefined } },
            { ...packet, tile: { ...tile, scroll: { ...scroll, dy: 0 } } },
            { ...packet, tile: { ...tile, y: 10 } }, { ...packet, data: jpeg(800, 17) },
            { ...packet, tile: { ...tile, extras: [extra] } }, { ...packet, tile: { ...tile, extras: [{ ...extra, x: 1280 }] } },
            { ...packet, tile: { ...tile, scroll: undefined, extras: [extra] } },
        ]) assert.throws(() => protocol.validateLessonMessage(bad), code('INVALID_MESSAGE'));
    });

    it('accepts a single bounded PNG only on the negotiated sharp desktop', () => {
        const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfWQAAAAASUVORK5CYII=';
        const packet = { type: 'screen', lessonId: 'lesson-testing', seq: 2, ticket: 1, sharp: true,
            tile: { width: 1920, height: 1080, x: 1, y: 1, base: 1 }, data };
        protocol.validateLessonMessage(packet);
        assert.throws(() => protocol.validateLessonMessage({ ...packet, sharp: undefined }), code('INVALID_MESSAGE'));
        const webp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAfQsRL1sP+BiOh/AAA=';
        protocol.validateLessonMessage({ ...packet, data: webp });
        const raw = Buffer.from(webp.split(',')[1], 'base64');
        const extended = Buffer.alloc(28);
        extended.write('VP8X'); extended.writeUInt32LE(10, 4); extended[8] = 0x20;
        extended.writeUIntLE(1, 12, 3); extended.writeUIntLE(1, 15, 3);
        extended.write('ICCP', 18); extended.writeUInt32LE(2, 22);
        const profiled = Buffer.concat([raw.subarray(0, 12), extended, raw.subarray(12)]);
        profiled.writeUInt32LE(profiled.length - 8, 4);
        const profilePacket = () => ({ ...packet, data: 'data:image/webp;base64,' + profiled.toString('base64') });
        protocol.validateLessonMessage(profilePacket());
        profiled[24] = 10;
        assert.throws(() => protocol.validateLessonMessage(profilePacket()), code('INVALID_MESSAGE'));
        for (const mutate of [b => b.write('VP8 ', 12), b => b.write('ANIM', 12), b => b.writeUInt32LE(0, 16),
            b => b.writeUInt32LE(0xffffffff, 21)]) {
            const image = Buffer.from(webp.split(',')[1], 'base64'); mutate(image);
            assert.throws(() => protocol.validateLessonMessage({ ...packet, data: 'data:image/webp;base64,' + image.toString('base64') }), code('INVALID_MESSAGE'));
        }
        for (const mutate of [
            b => b.writeUInt32BE(1921, 16), b => b.writeUInt32BE(0xffffffff, 33),
            b => b.write('acTL', 37), b => b.write('nope', b.length - 8),
        ]) {
            const image = Buffer.from(data.split(',')[1], 'base64'); mutate(image);
            assert.throws(() => protocol.validateLessonMessage({ ...packet, data: 'data:image/png;base64,' + image.toString('base64') }), code('INVALID_MESSAGE'));
        }
    });

    it('accepts bounded screen detail tiles and negotiated VP8 camera frames', () => {
        const base = { lessonId: 'lesson-testing', seq: 12, ticket: 4 };
        const tile = { x: 1280, y: 720, width: 1920, height: 1080 };
        const screen = { ...base, type: 'screen', data: jpeg(640, 360), tile };
        protocol.validateLessonMessage(screen);
        protocol.validateLessonMessage({ ...screen, tile: { ...tile, base: 0 } });
        protocol.validateLessonMessage({ ...base, type: 'screen', data: jpeg(1920, 1080) });
        const video = { ...base, type: 'video', codec: 'vp8', frame: 0, key: true,
            data: Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 128, 2, 104, 1]).toString('base64') };
        protocol.validateLessonMessage(video);
        const screenKey = Buffer.from(video.data, 'base64');
        screenKey.writeUInt16LE(1920, 6); screenKey.writeUInt16LE(1080, 8);
        const vp8Screen = { ...video, type: 'screen', data: screenKey.toString('base64') };
        protocol.validateLessonMessage(vp8Screen);
        assert.throws(() => protocol.validateLessonMessage({ ...vp8Screen, type: 'video' }), code('INVALID_MESSAGE'));
        assert.throws(() => protocol.validateLessonMessage({ ...vp8Screen, tile }), code('INVALID_MESSAGE'));
        screenKey.writeUInt16LE(1081, 8);
        assert.throws(() => protocol.validateLessonMessage({ ...vp8Screen, data: screenKey.toString('base64') }), code('INVALID_MESSAGE'));
        protocol.validateLessonMessage({ ...video, frame: 1, key: false, data: 'EQAA' });
        const request = { type: 'camera-window', lessonId: base.lessonId, seq: 8, level: 2, codec: 'vp8', key: true };
        protocol.validateLessonMessage(request);
        for (const item of [
            { ...screen, tile: { ...tile, x: 1281 } }, { ...screen, tile: { ...tile, y: -1 } },
            { ...screen, tile: { ...tile, base: base.seq } }, { ...screen, tile: { ...tile, base: -1 } },
            { ...screen, tile: { ...tile, caption: 'unexpected' } }, { ...screen, data: jpeg(640, 360, 48000) },
            { ...video, key: false }, { ...video, codec: 'unknown' }, { ...video, frame: -1 }, { ...video, ticket: undefined },
            { ...video, data: Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 128, 9, 104, 1]).toString('base64') },
            { ...request, key: 'yes' }, { ...request, codec: undefined },
        ]) assert.throws(() => protocol.validateLessonMessage(item), code('INVALID_MESSAGE'));
    });
    it('allows only bounded numeric display statistics on lesson heartbeats', () => {
        const display = { duration: 30000, frames: 600, stalls: 2, longest: 310 };
        protocol.validateLessonMessage({ type: 'pulse', display });
        for (const change of [{ frames: -1 }, { longest: 32000 }, { name: 'unexpected' }, { stalls: 500 },
            { duration: 100 }, { frames: 50000 }, { frames: 0.5 }]) {
            assert.throws(() => protocol.validateLessonMessage({ type: 'pulse', display: { ...display, ...change } }), code('INVALID_MESSAGE'));
        }
    });
    it('bounds desktop-only signaling and ties every report to one display identity', () => {
        const base = { type: 'screen-signal', lessonId: 'lesson-12345', targetStreamId: 'peer-12345',
            screenId: 'display-12345', publisher: 'student', attempt: 'first' };
        for (const msg of [{ kind: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' },
            { kind: 'progress', frames: 124, width: 1280, height: 720, captureWidth: 1920, captureHeight: 1080,
                limitation: 'bandwidth', rttMs: 420 }, { kind: 'pressure', stressed: false }]) protocol.validateLessonMessage({ ...base, ...msg });
        for (const msg of [{ kind: 'progress', frames: -1 }, { kind: 'pressure', stressed: 1 }, { kind: 'pressure', stressed: true, frames: 0 },
            { kind: 'media', audio: true, video: true }, { kind: 'answer', sdp: 'v=0\n' + 'm=audio 9 UDP/TLS/RTP/SAVPF 0\n' },
            { kind: 'pressure', stressed: true, limitation: 'cpu' }, { kind: 'progress', frames: 1, fps: 20 },
            { kind: 'progress', frames: 1, screenId: 'short' }, { kind: 'progress', frames: 1, publisher: 'admin' }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...base, ...msg }), code('INVALID_MESSAGE'));
        }
        const { attempt, ...fields } = base;
        const fallback = { ...fields, type: 'screen-fallback', reason: 'video-loss', jitterMs: 210, lossPct: 21, badMs: 9800 };
        protocol.validateLessonMessage(fallback);
        for (const bad of [{ reason: 'arbitrary message' }, { lossPct: 101 }, { badMs: -1 }, { jitterMs: Infinity }, { at: 5 },
            { fps: 241 }, { height: 0 }, { captureWidth: 16385 }, { limitation: 'arbitrary' }, { rttMs: -20 }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...fallback, ...bad }), code('INVALID_MESSAGE'));
        }
        for (const msg of [{ type: 'screen-view', watching: true, mode: 'preview' }, { type: 'screen-view', watching: false },
            { type: 'teacher-screen', targetStreamId: 'peer-12345', sharing: false }]) {
            assert.throws(() => protocol.validateLessonMessage({ ...msg, lessonId: base.lessonId, screenId: base.screenId }), code('INVALID_MESSAGE'));
        }
        const limits = new protocol.LessonRateLimit();
        for (let n = 0; n < 192; n++) assert(limits.accept('screen-signal', 512, 10000));
        assert.equal(limits.accept('screen-signal', 512, 10000), false);
        assert(limits.accept('av-signal', 512, 10000)); assert(limits.accept('pulse', 0, 10000));
    });
    it('bounds screen frame and byte bursts independently of camera, microphone and control budgets', () => {
        const frameLimiter = new protocol.LessonRateLimit();
        assert.equal(frameLimiter.accept('screen-window', 0, 100000), true);
        assert.equal(frameLimiter.accept('screen-window', 0, 100001), false);
        assert.equal(frameLimiter.accept('camera-window', 0, 100001), true);
        for (let i = 0; i < 3; i++) assert.equal(frameLimiter.accept('screen', 1024, 100000), true);
        assert.equal(frameLimiter.accept('screen', 1024, 100000), false);
        assert.equal(frameLimiter.accept('screen', 1024, 100090), true);
        assert.equal(frameLimiter.accept('video', 1024, 100000), true);
        assert.equal(frameLimiter.accept('audio', 856, 100000), true);
        assert.equal(frameLimiter.accept('pulse', 0, 100000), true);
        const byteLimiter = new protocol.LessonRateLimit(); let bytes = 0; let dropped = 0;
        for (let elapsed = 0; elapsed <= 10000; elapsed += 10) {
            if (byteLimiter.accept('screen', 262144, 100000 + elapsed)) bytes += 262144;
            else dropped++;
        }
        assert(dropped > 0);
        assert(bytes <= 512 * 1024 + 10 * 768 * 1024, 'Screen capture has its own bounded 768 KiB/s byte allowance');
        assert.equal(byteLimiter.accept('video', 96000, 110000), true);
        assert.equal(byteLimiter.accept('audio', 856, 110000), true);
        assert.equal(byteLimiter.accept('screen-view', 0, 110000), true);
    });
    it('allows a teacher to request detail only during viewing and grants the larger frame budget separately', () => {
        for (const mode of ['preview', 'detail']) protocol.validateLessonMessage({ type: 'screen-view', lessonId: 'lesson-12345', watching: true, mode });
        for (const [watching, mode] of [[false, 'detail'], [true, 'other']]) {
            assert.throws(() => protocol.validateLessonMessage({ type: 'screen-view', lessonId: 'lesson-12345', watching, mode }), code('INVALID_MESSAGE'));
        }
        const limit = new protocol.LessonRateLimit();
        for (let i = 0; i < 300; i++) assert(limit.accept('screen', 32000, 100000 + Math.round(1000 * i / 30), true));
        const burst = Array.from({ length: 4 }, () => limit.accept('screen', 262144, 110000, true));
        assert(burst.filter(Boolean).length <= 2);
    });
    it('keeps congested screen IPC separate from the camera, microphone and control allowances', () => {
        const pending = [];
        const handlers = load('packages/hydrooj/src/handler/lesson.ts', {
            '../lib/lesson_trtc': {},
            '../lib/lesson': protocol,
            '../lib/live_share': { LiveShareError: class extends Error {} },
            '../model/classflow': {}, '../model/live_share': {},
            '../model/lesson': {}, '../model/lesson_media_usage': {}, '../model/builtin': { PERM: {}, PRIV: {} },
            '../model/token': {}, '../model/workspace': {},
            '../service/bus': { parallel() { throw new Error('Cluster media must use live IPC'); } },
            '../service/server': { Handler: class {}, ConnectionHandler: class {}, subscribe: () => () => {} },
        }, { process: { env: { exec_mode: 'cluster_mode', name: 'hydro-test' }, connected: true,
            send(message, done) { pending.push({ message, done }); } } });
        const event = { uid: 2, lessonId: 'lesson-testing', sentAt: Date.now(),
            message: { type: 'screen', lessonId: 'lesson-testing', seq: 1, data: jpeg(1280, 720, 196573) } };
        for (let i = 0; i < 20; i++) handlers.emitLesson(event);
        const screens = pending.length;
        assert(screens > 0 && screens < 20);
        assert(pending.reduce((bytes, item) => bytes + Buffer.byteLength(item.message.data.payload), 0) <= 2 * 1024 * 1024);
        handlers.emitLesson({ ...event, message: { ...event.message, type: 'video' } });
        handlers.emitLesson({ ...event, message: { type: 'audio', lessonId: 'lesson-testing', seq: 1, data: audio } });
        handlers.emitLesson({ ...event, message: { type: 'screen-view', lessonId: 'lesson-testing', watching: false } });
        assert.equal(pending.length, screens + 3);
        for (const item of pending) item.done();
        handlers.emitLesson(event);
        assert.equal(pending.length, screens + 4); pending.at(-1).done();
    });
    it('keeps account notification controls small and rejects identity, routing and media fields', () => {
        const subscribe = { type: 'subscribe', expectedUid: Number.MAX_SAFE_INTEGER };
        protocol.validateLessonNotificationMessage(subscribe);
        protocol.validateLessonNotificationMessage({ type: 'pulse' });
        assert.equal(protocol.LESSON_NOTIFICATION_MAX_MESSAGE_BYTES, 1024);
        assert(Buffer.byteLength(JSON.stringify(subscribe)) < protocol.LESSON_NOTIFICATION_MAX_MESSAGE_BYTES);
        for (const payload of [null, [], {}, { type: 'subscribe' }, { type: 'subscribe', expectedUid: 1 },
            { type: 'subscribe', expectedUid: '10' }, { type: 'subscribe', expectedUid: Number.MAX_SAFE_INTEGER + 1 },
            { type: 'subscribe', expectedUid: 10, uid: 11 }, { type: 'subscribe', expectedUid: 10, lessonId: 'lesson-testing' },
            { type: 'pulse', expectedUid: 10 }, { type: 'pulse', data: 'x'.repeat(2048) },
            { type: 'video', lessonId: 'lesson-testing', seq: 0, data: jpeg() }]) {
            assert.throws(() => protocol.validateLessonNotificationMessage(payload), code('INVALID_MESSAGE'));
        }
    });
    it('accepts only bounded JPEG and exact μ-law audio without client routing fields', () => {
        protocol.validateLessonMessage({ type: 'join', lessonId: 'lesson-testing', tabId: 'tab-testing' });
        protocol.validateLessonMessage({ type: 'video', lessonId: 'lesson-testing', seq: 0, data: jpeg() });
        protocol.validateLessonMessage({ type: 'video', lessonId: 'lesson-testing', seq: 1, data: jpeg(1280, 720) });
        protocol.validateLessonMessage({ type: 'audio', lessonId: 'lesson-testing', seq: 0, data: audio });
        for (const value of [
            null, [], { type: 'unknown' }, { type: 'join', lessonId: 'x', tabId: 'tab-testing' },
            { type: 'video', lessonId: 'lesson-testing', seq: -1, data: jpeg() },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: jpeg(1281, 1) },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: jpeg(1, 721) },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: 'data:image/svg+xml;base64,PHN2Zz4=' },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: `${jpeg()}AAAA` },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: `data:image/jpeg;base64,${Buffer.alloc(30000).toString('base64')}` },
            { type: 'video', lessonId: 'lesson-testing', seq: 1, data: jpeg(1280, 720, 200000) },
            { type: 'audio', lessonId: 'lesson-testing', seq: 1, data: Buffer.alloc(641).toString('base64') },
            { type: 'audio', lessonId: 'lesson-testing', seq: 1, data: audio, uid: 11 },
            { type: 'pulse', lessonId: 'lesson-testing' },
        ]) assert.throws(() => protocol.validateLessonMessage(value), code('INVALID_MESSAGE'));
    });
    it('fits a maximum-size 720p picture and its routing envelope inside the message limit', () => {
        const frame = { type: 'video', lessonId: 'a'.repeat(96), seq: Number.MAX_SAFE_INTEGER, data: jpeg(1280, 720, 196573) };
        assert.equal(frame.data.length, 262143);
        protocol.validateLessonMessage(frame);
        assert(Buffer.byteLength(JSON.stringify(frame)) < protocol.LESSON_MAX_MESSAGE_BYTES);
    });
    it('uses independent camera, audio and control budgets and bounds the camera byte rate', () => {
        const limiter = new protocol.LessonRateLimit(); let videos = 0; let audios = 0;
        for (let i = 0; i < 50; i++) if (limiter.accept('video', 262144, 100000)) videos++;
        for (let i = 0; i < 50; i++) if (limiter.accept('audio', 856, 100000)) audios++;
        assert.equal(videos, 2); assert.equal(audios, 8);
        assert.equal(limiter.accept('pulse', 0, 100000), true);
        assert.equal(limiter.accept('video', 262144, 100500), true);
        assert.equal(limiter.accept('audio', 856, 100040), true);
    });
    it('sustains a minute of 30 fps 720p-size frames within the camera byte budget', () => {
        const limiter = new protocol.LessonRateLimit();
        for (let frame = 0; frame < 30 * 60; frame++) {
            const now = 100000 + frame * 1000 / 30;
            assert.equal(limiter.accept('video', 96 * 1024, now), true, `Frame ${frame} must not be throttled`);
        }
    });
    it('drops a camera flood within bounded frame and byte bursts while retaining audio and control capacity', () => {
        const frameLimiter = new protocol.LessonRateLimit();
        for (let i = 0; i < 3; i++) assert.equal(frameLimiter.accept('video', 1024, 100000), true);
        assert.equal(frameLimiter.accept('video', 1024, 100000), false);

        const byteLimiter = new protocol.LessonRateLimit();
        let acceptedBytes = 0; let dropped = 0;
        for (let elapsed = 0; elapsed <= 10000; elapsed += 20) {
            if (byteLimiter.accept('video', 262144, 100000 + elapsed)) acceptedBytes += 262144;
            else dropped++;
        }
        assert(dropped > 0, 'A faster-than-budget camera must lose frames instead of accumulating a queue');
        assert(acceptedBytes <= 512 * 1024 + 10 * 3 * 1024 * 1024, 'Camera traffic stays within 3 MiB/s plus a bounded 512 KiB burst');
        for (let i = 0; i < 8; i++) assert.equal(byteLimiter.accept('audio', 856, 110000), true);
        assert.equal(byteLimiter.accept('pulse', 0, 110000), true);
    });
    it('bounds large camera IPC independently so congestion does not consume microphone or control capacity', () => {
        const pending = [];
        const handlers = load('packages/hydrooj/src/handler/lesson.ts', {
            '../lib/lesson_trtc': {},
            '../lib/lesson': protocol,
            '../lib/live_share': { LiveShareError: class extends Error {} },
            '../model/classflow': {}, '../model/live_share': {},
            '../model/lesson': {}, '../model/lesson_media_usage': {}, '../model/builtin': { PERM: {}, PRIV: {} },
            '../model/token': {}, '../model/workspace': {},
            '../service/bus': { parallel() { throw new Error('Cluster media must use live IPC'); } },
            '../service/server': { Handler: class {}, ConnectionHandler: class {}, subscribe: () => () => {} },
        }, { process: { env: { exec_mode: 'cluster_mode', name: 'hydro-test' }, connected: true,
            send(message, done) { pending.push({ message, done }); } } });
        const event = { uid: 10, lessonId: 'lesson-testing', sentAt: Date.now(),
            message: { type: 'video', lessonId: 'lesson-testing', seq: 1, data: jpeg(1280, 720, 196573) } };
        for (let i = 0; i < 20; i++) handlers.emitLesson(event);
        const videos = pending.length;
        assert(videos > 0 && videos < 20);
        assert(pending.reduce((bytes, item) => bytes + Buffer.byteLength(item.message.data.payload), 0) <= 2 * 1024 * 1024);
        handlers.emitLesson({ ...event, message: { type: 'audio', lessonId: 'lesson-testing', seq: 1, data: audio } });
        handlers.emitLesson({ ...event, message: { type: 'peer', online: true } });
        assert.equal(pending.length, videos + 2, 'A full camera budget leaves the existing audio/control allowance available');
        for (const item of pending) item.done();
        handlers.emitLesson(event);
        assert.equal(pending.length, videos + 3, 'Completed IPC frees its camera budget');
        pending.at(-1).done();
    });
});
