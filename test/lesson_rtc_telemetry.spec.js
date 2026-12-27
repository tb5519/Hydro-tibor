const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const { transformSync } = require('esbuild');

const source = fs.readFileSync(path.resolve(__dirname, '../packages/ui-default/components/lesson/rtc_telemetry.ts'), 'utf8');
const loaded = { exports: {} };
vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module: loaded, exports: loaded.exports });
const { sampleSetupChecks, directSetupSnapshot, receivedAudioCodec } = loaded.exports;
const description = { sdp: 'v=0\r\na=candidate:1 1 UDP 123 192.0.2.1 9800 typ srflx\r\n' };
const peer = getStats => ({ localDescription: description, remoteDescription: description, iceConnectionState: 'checking', getStats });
const pair = (requestsSent, responsesReceived, requestsReceived) => ({ type: 'candidate-pair', requestsSent, responsesReceived, requestsReceived });
const snapshot = pc => JSON.parse(JSON.stringify(directSetupSnapshot(pc, true, 12000)));

describe('receiver audio codec', () => {
    const audio = { type: 'inbound-rtp', id: 'rx', kind: 'audio', codecId: 'decoder', packetsReceived: 41, ssrc: 1 };
    const codec = { type: 'codec', id: 'decoder', mimeType: 'audio/RED' };
    const report = (...rows) => new Map(rows.map(row => [row.id, row]));
    it('resolves the current receiver by codecId even when old receivers and unrelated codecs remain', () => {
        const idle = { ...audio, id: 'retired', ssrc: 2, codecId: 'other' };
        const opus = { ...codec, id: 'other', mimeType: 'AUDIO/opus' };
        const previous = report({ ...audio, packetsReceived: 12 }, idle);
        assert.equal(receivedAudioCodec(report(idle, opus, audio, codec), previous), 'red');
        assert.equal(receivedAudioCodec(report(idle, opus, { ...audio, codecId: 'other' }, codec), previous), 'opus');
        assert.equal(receivedAudioCodec(report({ ...audio, kind: undefined, mediaType: 'audio' }, codec), new Map()), 'red');
        assert.equal(receivedAudioCodec(report(audio, codec), report(audio)), 'red', 'one stalled receiver');
        assert.equal(receivedAudioCodec(report(idle, opus, audio, codec), report(audio, idle)), undefined);
    });
    it('leaves missing, ambiguous, unrecognized or broken reports unknown', () => {
        for (const data of [report(codec), report(audio), report(audio, { ...codec, mimeType: 'audio/PCMU' }),
            report(audio, { ...codec, mimeType: 'video/red' }), report(audio, { ...codec, type: 'sender' }),
            report({ ...audio, type: 'outbound-rtp' }, codec), report({ ...audio, isRemote: true }, codec),
            report({ ...audio, kind: 'video' }, codec), report({ ...audio, codecId: undefined }, codec),
            { forEach() { throw new Error('stats unavailable'); } }]) {
            assert.equal(receivedAudioCodec(data, new Map()), undefined);
        }
    });
});

describe('direct handshake diagnostics', () => {
    it('samples only slow handshakes at most twice, refreshing before timeout and reporting paths, never addresses', async () => {
        let calls = 0;
        const pc = peer(async () => (++calls === 1 ? [pair(3, 0, 0)] : [
            pair(12, 3, 0), pair(0, 0, 8), pair(9, 0, 2), pair(0, 0, 0),
            pair(-1, 3), pair(4, undefined), { type: 'transport', requestsReceived: 5 },
        ]));
        await sampleSetupChecks(pc, 7999, true);
        pc.remoteDescription = null;
        await sampleSetupChecks(pc, 8000, true);
        pc.remoteDescription = description;
        assert.equal(calls, 0);
        await sampleSetupChecks(pc, 8000, true);
        await sampleSetupChecks(pc, 10999, true);
        assert.equal(calls, 1);
        assert.deepEqual(snapshot(pc).checks, { atMs: 8000, measured: 1, sent: 1, answered: 0, received: 0 });
        await sampleSetupChecks(pc, 11000, true);
        await sampleSetupChecks(pc, 11999, true);
        assert.equal(calls, 2);
        assert.deepEqual(snapshot(pc), { stage: 'checking-path', localCandidates: 'mapped', remoteCandidates: 'mapped', elapsedMs: 12000,
            checks: { atMs: 11000, measured: 4, sent: 2, answered: 1, received: 2 } });
        const late = peer(async () => { calls++; return []; });
        await sampleSetupChecks(late, 12000, true);
        assert.equal(calls, 2);
        assert.equal(snapshot(late).checks, undefined);
    });
    it('omits incoming counts on older servers and on browsers with missing or invalid counters', async () => {
        const cases = [[undefined, 0], [false, 4], [true, undefined], [true, -1], [true, 1.5], [true, '3']];
        for (const [enabled, counter] of cases) {
            const pc = peer(async () => [pair(4, 0, 1), pair(7, 0, counter)]);
            await sampleSetupChecks(pc, 11000, enabled);
            assert.deepEqual(snapshot(pc).checks, { atMs: 11000, measured: 2, sent: 2, answered: 0 });
        }
    });
    it('ignores late completion of the first read and never delays access to the last known sample', async () => {
        let finishEarly;
        const pc = peer(() => new Promise(resolve => { finishEarly = resolve; }));
        const pending = sampleSetupChecks(pc, 8000, true);
        assert.equal(snapshot(pc).checks, undefined);
        pc.getStats = async () => [pair(5, 2, 1)];
        await sampleSetupChecks(pc, 11000, true);
        finishEarly([pair(1, 0, 0)]);
        await pending;
        assert.deepEqual(snapshot(pc).checks, { atMs: 11000, measured: 1, sent: 1, answered: 1, received: 1 });
    });
    it('uses a valid reading even if the other read fails, hangs or has no counters', async () => {
        const broken = async () => { throw new Error('stats unavailable'); };
        const good = async () => [pair(2, 0, 0)];
        const pc = peer(broken);
        await sampleSetupChecks(pc, 8000, true);
        pc.getStats = good;
        await sampleSetupChecks(pc, 11000, true);
        assert.equal(snapshot(pc).checks.atMs, 11000);
        for (const read of [broken, async () => [], () => new Promise(() => {})]) {
            const other = peer(good);
            await sampleSetupChecks(other, 8000, true);
            other.getStats = read;
            const finalRead = sampleSetupChecks(other, 11000, true);
            if (read === broken) await finalRead;
            else await Promise.resolve();
            assert.equal(snapshot(other).checks.atMs, 8000);
        }
    });
});
