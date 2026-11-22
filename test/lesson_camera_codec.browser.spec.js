const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { chromium } = require('playwright');
const { WebSocketServer, WebSocket } = require('ws');

const root = path.resolve(__dirname, '..');
const code = buildSync({ entryPoints: [path.join(root, 'packages/ui-default/components/lesson/camera_codec.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'VP8' }).outputFiles[0].text;
const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find(p => p && fs.existsSync(p));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

it('encodes a textured camera across two Chromium pages on an 800 kbps WebSocket and resumes after a missing delta', async t => {
    const peers = new Map(); const timers = new Set(); const samples = [];
    let skipDelta = false; let skipped; let nextDelivery = 0; let hold = false;
    const server = http.createServer((req, res) => {
        if (req.url === '/codec.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(code); return; }
        if (req.url === '/scene.jpg') {
            res.setHeader('Content-Type', 'image/jpeg');
            fs.createReadStream(path.join(root, 'examples/editor-themes/wind-summer-demo/background.jpg')).pipe(res); return;
        }
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><script src="/codec.js"></script><img src="/scene.jpg"><canvas></canvas>');
    });
    const relay = new WebSocketServer({ server });
    relay.on('connection', (ws, req) => {
        const sender = req.url === '/stream/sender';
        peers.set(sender ? 'sender' : 'viewer', ws);
        ws.on('message', raw => {
            const other = peers.get(sender ? 'viewer' : 'sender');
            if (!other || other.readyState !== WebSocket.OPEN) return;
            if (!sender) {
                const timeout = setTimeout(() => { timers.delete(timeout); if (other.readyState === WebSocket.OPEN) other.send(raw.toString()); }, 75);
                timers.add(timeout); return;
            }
            const message = JSON.parse(raw);
            if (skipDelta && !message.key) { skipped = message.frame; skipDelta = false; return; }
            if (hold) return;
            samples.push({ time: Date.now(), bytes: raw.length, key: message.key, frame: message.frame });
            nextDelivery = Math.max(Date.now(), nextDelivery) + raw.length / 100;
            const timeout = setTimeout(() => { timers.delete(timeout); if (other.readyState === WebSocket.OPEN) other.send(raw.toString()); }, 75 + nextDelivery - Date.now());
            timers.add(timeout);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(async () => {
        await browser.close();
        for (const timer of timers) clearTimeout(timer);
        for (const connection of peers.values()) connection.terminate();
        await new Promise(resolve => relay.close(resolve)); await new Promise(resolve => server.close(resolve));
    });
    const sender = await browser.newPage(); const viewer = await browser.newPage(); const errors = [];
    for (const page of [sender, viewer]) {
        page.on('pageerror', err => errors.push(err.message));
        await page.goto('http://127.0.0.1:' + server.address().port);
    }
    await viewer.evaluate(() => {
        window.tickets = new Map(); window.displayed = []; window.keyRequests = 0; let serial = 0;
        const socket = new WebSocket('ws://' + location.host + '/stream/viewer');
        window.codec = VP8.createLessonCameraCodec(document, { send: () => false, publish(canvas, ticket) {
            const age = Date.now() - tickets.get(ticket);
            const brightness = canvas.getContext('2d').getImageData(40, 40, 1, 1).data;
            displayed.push({ at: Date.now(), age, width: canvas.width, height: canvas.height, luma: brightness[0] + brightness[1] + brightness[2] });
        } });
        const fresh = ticket => tickets.has(ticket) && Date.now() - tickets.get(ticket) <= 900;
        socket.onmessage = event => {
            const frame = JSON.parse(event.data); codec.decode(frame, frame.ticket, fresh);
        };
        setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN || !codec.canDecode()) return;
            if (codec.needsKey()) window.keyRequests++;
            tickets.set(++serial, Date.now());
            tickets.delete(serial - 10);
            socket.send(JSON.stringify({ ticket: serial, key: codec.needsKey() }));
        }, 120);
    });
    await sender.evaluate(async () => {
        const input = document.querySelector('canvas'); input.width = 960; input.height = 540;
        const image = document.querySelector('img'); await image.decode();
        const ctx = input.getContext('2d');
        let ticket = 0; let number = 0; window.jpegBytes = []; window.widthRequested = 640;
        const socket = new WebSocket('ws://' + location.host + '/stream/sender');
        window.codec = VP8.createLessonCameraCodec(document, { publish() {}, send(frame, stamp) {
            if (socket.readyState !== WebSocket.OPEN) return false;
            socket.send(JSON.stringify({ ...frame, ticket: stamp })); return true;
        } });
        socket.onmessage = e => { const request = JSON.parse(e.data); ticket = request.ticket; if (request.key) codec.requestKey(); };
        setInterval(() => {
            if (!ticket) return;
            const offset = Math.round(Math.sin(++number * .07) * 12);
            ctx.drawImage(image, -15 + offset, -8, 990, 556);
            ctx.fillStyle = '#205e43'; ctx.fillRect((number * 6) % 840 + 15, 230, 75, 65);
            if (number % 10 === 0) {
                const scaled = document.createElement('canvas'); scaled.width = 640; scaled.height = 360;
                scaled.getContext('2d').drawImage(input, 0, 0, 640, 360);
                jpegBytes.push(scaled.toDataURL('image/jpeg', .45).length);
            }
            codec.encode(input, widthRequested, widthRequested * 9 / 16, 25, 400000, ticket);
        }, 40);
    });
    await viewer.waitForFunction(() => codec.canDecode() && displayed.length >= 12, null, { timeout: 9000 });
    const start = Date.now(); await wait(6500); const end = Date.now();
    const steady = await viewer.evaluate(t0 => displayed.filter(f => f.at >= t0), start);
    const wire = samples.filter(s => s.time >= start && s.time <= end); const bytes = wire.reduce((n, s) => n + s.bytes, 0);
    const fps = steady.length * 1000 / (end - start);
    const ages = steady.map(f => f.age).sort((a, b) => a - b);
    const jpeg = await sender.evaluate(() => jpegBytes.reduce((a, b) => a + b, 0) / jpegBytes.length);
    assert(fps >= 18, 'moving picture should reach at least 18 fps over the bounded link');
    assert(steady.every(f => f.width === 640 && f.height === 360 && f.luma > 0));
    assert(samples.some(p => p.key) && wire.some(p => !p.key));
    assert(bytes * 8 / (end - start) <= 800 && ages.at(-1) <= 900);
    assert(bytes / wire.length < jpeg / 3);
    const previousRequests = await viewer.evaluate(() => keyRequests);
    skipDelta = true;
    await viewer.waitForFunction(previous => keyRequests > previous, previousRequests, { timeout: 3500 });
    const requested = Date.now();
    await viewer.waitForFunction(at => displayed.some(f => f.at > at), requested, { timeout: 3000 });
    assert(wire.length && samples.some(p => p.key && p.frame > skipped));
    const recovery = await viewer.evaluate(at => displayed.find(f => f.at > at).at - at, requested);
    await sender.evaluate(() => { window.widthRequested = 320; });
    await viewer.waitForFunction(() => displayed.at(-1)?.width === 320, null, { timeout: 2500 });
    await sender.evaluate(() => { window.widthRequested = 640; });
    await viewer.waitForFunction(() => displayed.at(-1)?.width === 640, null, { timeout: 2500 });
    hold = true; await wait(900);
    const count = await viewer.evaluate(() => displayed.length);
    await viewer.evaluate(() => codec.reset()); await wait(150);
    assert.equal(await viewer.evaluate(() => displayed.length), count);
    assert(await viewer.evaluate(() => codec.needsKey()));
    assert.deepEqual(errors, []);
    t.diagnostic(`800 kbps camera-only, 75 ms each way: ${fps.toFixed(1)} fps at 640x360, ${(bytes * 8 / (end - start)).toFixed(0)} kbps including base64, P95 request age ${ages[Math.floor(ages.length * .95)]} ms, average wire ${Math.round(bytes / wire.length)} bytes vs JPEG ${Math.round(jpeg)} bytes, key recovery ${recovery} ms`);
});
