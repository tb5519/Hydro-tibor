const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');

const code = buildSync({
    entryPoints: [path.resolve(__dirname, '../packages/ui-default/components/profile_webp.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
}).outputFiles[0].text;
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = '/badge/5/background-video?v=v1';
const origin = 'https://example.test';

function harness({ supported = true, stall = -1, frameCount = 3, repetitionCount = Infinity, webkit = false } = {}) {
    const dom = new JSDOM('<div class="profile-background-media" data-background-webp-src="' + source
        + '"><img src="/still.png" alt=""></div>', { url: origin + '/user/1', pretendToBeVisual: true });
    const win = dom.window;
    const target = win.document.querySelector('.profile-background-media');
    const still = target.firstElementChild;
    const requests = []; const frames = []; const draws = []; const decodes = []; const decoders = [];
    let bytes = new win.Uint8Array([1, 2, 3, 4]).buffer;
    if (webkit) {
        // Two full replacement frames with one pass. The mock worker controls
        // completion order, independently of the requested frame order.
        const riff = Buffer.from('UklGRqgAAABXRUJQVlA4WAoAAAASAAAADwAABwAAQU5JTQYAAAAAAAAAAABBTk1GTAAAAAAAAAAAAA8AAAcAAPAAAAJWUDhMNAAAAC8PwAEQFyAWTPGwQ0ggkAS71bICgSSc/WnGUZC2AVPju8oDVPoPgmyb3d+kpjeI6H8MPQBBTk1GKAAAAAIAAAAAAAsAAAcAAPAAAABWUDhMDwAAAC8LwAEABxDR//4HIqL/AQA=', 'base64');
        const animation = Buffer.concat([riff.subarray(0, 44), riff.subarray(44, 128), riff.subarray(44, 128)]);
        animation.writeUInt32LE(animation.length - 8, 4);
        animation.writeUInt16LE(1, 42);
        bytes = new win.Uint8Array(animation).buffer;
        win.URL.createObjectURL = () => 'blob:worker';
        win.URL.revokeObjectURL = () => {};
        win.HTMLImageElement.prototype.decode = async () => {};
        win.createImageBitmap = () => {};
        win.Worker = class {
            constructor() { decoders.push(this); }
            postMessage(blob) { decodes.push(blob); }
            terminate() { this.closed = true; }
            complete(index) {
                const image = { index, closed: false, close() { this.closed = true; } };
                frames.push(image);
                this.onmessage({ data: image });
            }
        };
    }
    let clock = 0; let id = 0; let release; let fail; let nativeImage;
    const create = win.document.createElement.bind(win.document);
    win.document.createElement = (...args) => {
        const element = create(...args);
        if (args[0] === 'img') nativeImage = element;
        return element;
    };
    const timers = new Map();
    win.requestAnimationFrame = fn => { timers.set(++id, fn); return id; };
    win.cancelAnimationFrame = key => timers.delete(key);
    const tick = async (ms = 16) => {
        clock += ms;
        for (const [key, fn] of [...timers]) if (timers.delete(key)) fn(clock);
        await flush();
    };
    const until = async (condition) => {
        await flush();
        for (let i = 0; i < 100 && !condition(); i++) await tick();
        assert(condition(), 'expected playback to progress within the simulated interval');
    };
    win.fetch = async (url, options) => {
        requests.push({ url, options });
        return { ok: true, headers: new Headers({ 'Content-Type': 'image/webp' }), arrayBuffer: async () => bytes };
    };
    if (supported) win.ImageDecoder = class {
        static async isTypeSupported(type) { return type === 'image/webp'; }
        constructor(options) {
            this.options = options;
            this.tracks = { ready: Promise.resolve(), selectedTrack: { animated: frameCount > 1, frameCount, repetitionCount } };
            this.closed = false;
            decoders.push(this);
        }
        async decode(options) {
            decodes.push(options);
            const index = options.frameIndex;
            if (index === stall) await new Promise((resolve, reject) => { release = resolve; fail = reject; });
            const image = { index, duration: 80000, timestamp: 80000 * index, displayWidth: 1600, displayHeight: 520,
                codedWidth: 1600, codedHeight: 520, closed: false, close() { this.closed = true; } };
            frames.push(image);
            return { image, complete: true };
        }
        close() { this.closed = true; }
    };
    win.HTMLCanvasElement.prototype.getContext = function (type) {
        if (type !== '2d') return null;
        return this.ctx ||= {
            globalCompositeOperation: 'source-over',
            drawImage(frame, ...rect) { draws.push({ index: frame.index, rect, mode: this.globalCompositeOperation, closed: frame.closed, clock }); },
            clearRect() { draws.push({ index: 'clear' }); },
        };
    };
    const mod = { exports: {} };
    vm.runInNewContext(code, { module: mod, exports: mod.exports, URL, console });
    const binding = mod.exports.bindProfileWebp(target, win);
    return { win, target, still, bytes, frames, decoders, decodes, draws, requests, timers, binding, tick, until,
        get canvas() { return target.querySelector('canvas.profile-background-webp'); },
        get nativeImage() { return nativeImage; },
        get pending() { return !!release; },
        release() { stall = -1; release(); },
        fail() { fail(new Error('Damaged frame')); },
        close() { binding.dispose(); win.close(); },
    };
}

test('delayed WebP decoding keeps the last fully drawn frame and loops on the same canvas', async () => {
    const h = harness({ stall: 1 });
    try {
        await h.until(() => h.pending && h.draws.length);
        const canvas = h.canvas;
        assert(canvas);
        assert.equal(canvas.width, 1600); assert.equal(canvas.height, 520);
        assert.equal(h.target.querySelector('img.profile-background-webp'), null);
        assert.deepEqual(h.draws.map(row => row.index), [0]);
        for (let i = 0; i < 20; i++) await h.tick(50);
        assert.equal(h.canvas, canvas);
        assert.deepEqual(h.draws.map(row => row.index), [0], 'slow frames must never expose a cleared canvas');
        h.release();
        await h.until(() => h.draws.length >= 5);
        assert.equal(h.canvas, canvas);
        assert.deepEqual(h.draws.slice(0, 5).map(row => row.index), [0, 1, 2, 0, 1]);
        assert(h.draws.every(row => row.mode === 'copy' && !row.closed));
        assert.deepEqual(h.draws[0].rect, [0, 0]);
        assert.equal(h.draws[2].clock - h.draws[1].clock, 80, 'no burst of catch-up frames after a stall');
        assert(h.frames.filter(frame => !frame.closed).length <= 2, 'only a bounded number of decoded frames may be retained');
        assert(h.decodes.every(options => options.completeFramesOnly === true));
        assert.equal(h.requests.length, 1, 'loops must reuse the same downloaded bytes');
        assert.equal(new URL(h.requests[0].url, origin).href, origin + source);
        assert.equal(h.requests[0].options.credentials, 'same-origin');
        assert.equal(h.decoders[0].options.type, 'image/webp');
        assert.equal(h.decoders[0].options.data, h.bytes);
        assert.equal(h.decoders[0].options.preferAnimation, true);
        assert.equal(h.target.querySelector('img[src="/still.png"]'), h.still);
        h.binding.dispose();
        assert.equal(h.requests[0].options.signal.aborted, true);
        assert(h.decoders.every(decoder => decoder.closed));
        assert(h.frames.every(frame => frame.closed));
        assert.equal(h.timers.size, 0);
        assert.equal(h.canvas, null);
    } finally { h.close(); }
});

test('static and finite animations stop at the last complete frame and release the decoder', async () => {
    for (const [frameCount, repetitionCount, indices] of [[1, Infinity, [0]], [2, 1, [0, 1, 0, 1]]]) {
        const h = harness({ frameCount, repetitionCount });
        try {
            await h.until(() => h.decoders[0]?.closed);
            await h.tick(500);
            assert.deepEqual(h.draws.map(row => row.index), indices);
            assert(h.canvas);
            assert(h.frames.every(frame => frame.closed));
            assert.equal(h.timers.size, 0);
        } finally { h.close(); }
    }
});

test('background tabs pause rendering and resume with the next frame on the same canvas', async () => {
    const h = harness();
    try {
        await h.until(() => h.draws.length);
        const canvas = h.canvas; const decoded = h.decodes.length;
        const visibility = hidden => {
            Object.defineProperty(h.win.document, 'hidden', { configurable: true, value: hidden });
            h.win.document.dispatchEvent(new h.win.Event('visibilitychange'));
        };
        visibility(true); await h.tick(1000);
        assert.equal(h.timers.size, 0);
        assert.equal(h.decodes.length, decoded);
        assert.deepEqual(h.draws.map(row => row.index), [0]);
        visibility(false); await h.tick();
        assert.equal(h.canvas, canvas);
        assert.deepEqual(h.draws.map(row => row.index), [0, 1]);
    } finally { h.close(); }
});

test('a mid-animation decoder error retains the painted canvas until the replacement image loads', async () => {
    const h = harness({ stall: 1 });
    try {
        await h.until(() => h.pending && h.draws.length);
        const canvas = h.canvas;
        h.fail(); await flush();
        assert.equal(h.canvas, canvas);
        assert.equal(h.nativeImage.isConnected, false);
        assert(h.decoders[0].closed);
        h.nativeImage.dispatchEvent(new h.win.Event('load'));
        assert.equal(h.target.querySelector('.profile-background-webp'), h.nativeImage);
        assert.equal(h.canvas, null);
        assert.equal(h.target.firstElementChild, h.still);
    } finally { h.close(); }
});

test('a decoder completing after disposal cannot repaint or leak its late frame', async () => {
    const h = harness({ stall: 1 });
    try {
        await h.until(() => h.pending && h.draws.length);
        const count = h.draws.length;
        h.binding.dispose();
        h.release(); await flush(); await h.tick(1000);
        assert.equal(h.draws.length, count);
        assert(h.frames.every(frame => frame.closed));
        assert(h.decoders.every(decoder => decoder.closed));
        assert.equal(h.target.querySelector('.profile-background-webp'), null);
        assert.equal(h.timers.size, 0);
        assert.equal(h.target.firstElementChild, h.still);
    } finally { h.close(); }
});

test('WebKit workers may finish out of order, but paint in order and terminate after the last finite frame', async () => {
    const h = harness({ supported: false, webkit: true });
    try {
        await h.until(() => h.decodes.length === 2);
        assert.equal(h.decoders.length, 2);
        assert(h.decodes.every(blob => blob.type === 'image/webp'));
        h.decoders[1].complete(1);
        await h.tick(500);
        assert.equal(h.draws.length, 0);
        h.decoders[0].complete(0);
        await h.until(() => h.draws.length === 1);
        assert.equal(h.canvas.width, 16);
        assert.equal(h.canvas.height, 8);
        await h.tick(220);
        assert.deepEqual(h.draws.map(d => d.index), [0]);
        await h.tick(20);
        assert.deepEqual(h.draws.map(d => d.index), [0, 1]);
        assert(h.frames.every(frame => frame.closed));
        assert(h.decoders.every(worker => worker.closed));
        assert.equal(h.timers.size, 0);
        assert.equal(h.requests.length, 1);
    } finally { h.close(); }
});

test('without either decoder the native WebP image overlays the existing still without a duplicate fetch', async () => {
    const h = harness({ supported: false });
    try {
        await flush();
        h.nativeImage.dispatchEvent(new h.win.Event('load'));
        const image = h.target.querySelector('img.profile-background-webp');
        assert(image);
        assert.equal(image.src, origin + source);
        assert.equal(h.requests.length, 0);
        assert.equal(h.canvas, null);
        assert.equal(h.target.firstElementChild, h.still);
        h.binding.dispose();
        assert.equal(h.target.querySelector('.profile-background-webp'), null);
        assert.equal(h.target.firstElementChild, h.still);
    } finally { h.close(); }
});
