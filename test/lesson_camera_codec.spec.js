const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { transformSync } = require('esbuild');
const code = transformSync(fs.readFileSync(path.resolve(__dirname, '../packages/ui-default/components/lesson/camera_codec.ts'), 'utf8'),
    { loader: 'ts', format: 'cjs' }).code;
const moduleRef = { exports: {} };
vm.runInNewContext(code, { module: moduleRef, exports: moduleRef.exports, btoa, atob });
const create = moduleRef.exports.createLessonCameraCodec;
function picture(key = true, width = 640, height = 360) {
    return Uint8Array.from([key ? 16 : 17, 0, 0, 0x9d, 1, 0x2a, width & 255, width >> 8, height & 255, height >> 8, 0]);
}
async function fixture(options = {}) {
    let time = 1000; const outputs = []; const issued = []; const encoders = []; const decoders = []; const painted = [];
    class Encode {
        static async isConfigSupported() { return { supported: options.encode !== false }; }
        constructor(callbacks) { this.callbacks = callbacks; this.encodeQueueSize = 0; this.state = 'configured'; encoders.push(this); }
        configure(config) { this.config = config; }
        encode(frame, flags) { issued.push({ timestamp: frame.timestamp, key: flags.keyFrame }); }
        emit(key = issued.at(-1).key, bytes = picture(key), timestamp = issued.at(-1).timestamp) {
            this.callbacks.output({ timestamp, type: key ? 'key' : 'delta', byteLength: bytes.length, copyTo: target => target.set(bytes) });
        }
        close() { this.state = 'closed'; }
    }
    class Decode {
        static async isConfigSupported() { return { supported: options.decode !== false }; }
        constructor(callbacks) { this.callbacks = callbacks; this.decodeQueueSize = 0; this.state = 'configured'; decoders.push(this); }
        configure(config) { this.config = config; }
        decode(frame) { this.latest = frame; }
        emit() {
            const frame = { timestamp: this.latest.timestamp, displayWidth: 640, displayHeight: 360, close() { this.closed = true; } };
            this.callbacks.output(frame); return frame;
        }
        close() { this.state = 'closed'; }
    }
    const win = { VideoEncoder: Encode, VideoDecoder: Decode, performance: { now: () => time },
        VideoFrame: class { constructor(_source, init) { Object.assign(this, init); } close() {} },
        EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } } };
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {}, clearRect() {} }) };
    const doc = { defaultView: win, createElement: () => canvas };
    const codec = create(doc, { send: (packet, ticket) => { outputs.push({ packet, ticket }); return !options.block; },
        publish: (bitmap, ticket) => painted.push({ bitmap, ticket }) });
    await new Promise(resolve => setImmediate(resolve));
    const encode = () => codec.encode(canvas, 640, 360, 25, 450000, 7);
    const packet = (frame, key = true, bytes = picture(key)) => ({ codec: 'vp8', frame, key, data: Buffer.from(bytes).toString('base64') });
    return { codec, encoders, decoders, canvas, outputs, issued, painted, encode, packet, advance(ms) { time += ms; } };
}

it('negotiates VP8 encoding and decoding separately and falls back when either device lacks a codec', async () => {
    const receiveOnly = await fixture({ encode: false }); const sendOnly = await fixture({ decode: false });
    assert(!receiveOnly.encode()); assert(receiveOnly.codec.canDecode());
    assert(sendOnly.codec.canEncode()); assert(!sendOnly.codec.canDecode());
    assert(!sendOnly.codec.decode(sendOnly.packet(1), 7, () => true));
});

it('bounds the encode queue, throttles key requests and sends a key immediately after a local packet is dropped', async () => {
    const options = {}; const f = await fixture(options); assert(f.encode());
    const encoder = f.encoders[0]; encoder.emit(); assert(f.outputs.at(-1).packet.key);
    for (let index = 0; index < 4; index++) {
        f.advance(60); f.codec.requestKey(); f.encode(); assert(!f.issued.at(-1).key); encoder.emit();
    }
    encoder.encodeQueueSize = 1; const before = f.issued.length;
    for (let index = 0; index < 10; index++) { f.advance(40); assert(f.encode()); }
    assert.equal(f.issued.length, before);
    encoder.encodeQueueSize = 0; f.codec.requestKey(); f.encode(); assert(f.issued.at(-1).key); encoder.emit();
    options.block = true; f.advance(40); f.encode(); assert(!f.issued.at(-1).key); encoder.emit();
    options.block = false; f.advance(40); f.encode(); assert(f.issued.at(-1).key); encoder.emit();
    assert.equal(f.outputs.at(-1).ticket, 7);
    f.advance(3990); f.encode(); assert(!f.issued.at(-1).key, 'steady video stays on deltas for four seconds'); encoder.emit();
    f.advance(10); f.encode(); assert(f.issued.at(-1).key, 'a periodic key repairs missed feedback');
});

it('rejects missing dependencies, malformed and oversized keys, stale decode completions, and output after a peer reset', async () => {
    const f = await fixture(); let fresh = true;
    const decode = (packet, stamp = 7) => f.codec.decode(packet, stamp, () => fresh);
    assert(!decode(f.packet(1, false))); assert(f.codec.needsKey());
    assert(!decode(f.packet(2, true, picture(true, 4096, 360))));
    assert(!decode({ ...f.packet(3), data: 'a'.repeat(65540) }));
    assert(!decode(f.packet(4, true, picture(false))));
    assert.equal(f.decoders.length, 0);
    assert(decode(f.packet(5))); assert(!f.codec.needsKey());
    fresh = false; assert(f.decoders[0].emit().closed); assert.equal(f.painted.length, 0);
    fresh = true; assert(decode(f.packet(6, false))); f.decoders[0].emit(); assert.equal(f.painted.length, 1);
    assert(!decode(f.packet(8, false))); assert(f.codec.needsKey()); assert.equal(f.decoders[0].state, 'closed');
    assert(decode(f.packet(9))); const old = f.decoders.at(-1);
    f.codec.reset(); assert(old.emit().closed); assert.equal(f.painted.length, 1);
    fresh = false; assert(!decode(f.packet(10)));
    fresh = true; assert(!decode(f.packet(11, false)));
    assert(decode(f.packet(12))); f.decoders.at(-1).emit();
    assert.equal(f.painted.length, 2); assert.equal(f.painted.at(-1).bitmap.width, 640);
    f.codec.dispose(); assert(!f.codec.canDecode()); assert(!f.codec.canEncode());
});

it('returns to JPEG after native errors, three oversized key frames, or a silent encoder', async () => {
    const f = await fixture(); f.encode(); const original = f.encoders[0]; original.callbacks.error(new Error('unavailable'));
    assert(!f.codec.canEncode()); assert(!f.encode()); f.codec.reset();
    for (let i = 0; i < 3; i++) { f.advance(40); f.encode(); f.encoders.at(-1).emit(true, new Uint8Array(48 * 1024 + 1)); }
    assert(!f.codec.canEncode()); assert.equal(f.outputs.length, 0);
    f.codec.reset(); original.callbacks.error(new Error('old room')); assert(f.codec.canEncode());
    f.advance(10); f.encode(); const hung = f.encoders.at(-1); hung.encodeQueueSize = 1;
    for (let i = 0; i < 32; i++) { f.advance(40); f.encode(); }
    assert(!f.codec.canEncode()); assert.equal(hung.state, 'closed');
    assert(f.codec.canDecode()); assert(f.codec.decode(f.packet(1), 1, () => true));
    f.decoders[0].callbacks.error(new Error('unsupported decoder'));
    assert(!f.codec.canDecode());
});

it('discards late encoded output across resets and withdraws a native decoder that repeatedly accepts keys but produces no pictures', async () => {
    const f = await fixture(); f.encode(); const old = f.encoders[0];
    f.codec.reset(); old.emit(); assert.equal(f.outputs.length, 0);
    f.advance(20); f.encode(); f.encoders.at(-1).emit();
    assert.equal(f.outputs.length, 1); assert(f.outputs[0].packet.key);
    for (let serial = 1; serial <= 20; serial++) {
        f.advance(100);
        f.codec.decode(f.packet(serial, serial % 3 === 1), serial, () => true);
    }
    assert(!f.codec.canDecode()); assert(f.codec.canEncode());
    assert.equal(f.painted.length, 0);
});
