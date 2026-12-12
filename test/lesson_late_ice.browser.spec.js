const assert = require('node:assert/strict');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { chromium, webkit } = require('playwright');

const script = buildSync({
    stdin: { contents: "export { createLessonDirect } from './direct'; export { createDirectScreen } from './screen_direct';",
        resolveDir: path.resolve(__dirname, '../packages/ui-default/components/lesson') },
    bundle: true, write: false, format: 'iife', globalName: 'Classroom',
}).outputFiles[0].text;

async function start({ teacher, screen }) {
    const Peer = window.RTCPeerConnection;
    // Model an early interface that cannot connect, followed by a usable address from a late interface.
    // Keep the actual ICE/DTLS/SRTP implementations and the media tracks in both browsers.
    window.RTCPeerConnection = class extends Peer {
        constructor(config) { super(config); window.pc = this; }
        set onicecandidate(callback) {
            super.onicecandidate = callback && (event => {
                if (!event.candidate) return;
                const original = event.candidate.toJSON();
                const unused = new RTCIceCandidate({ ...original,
                    candidate: original.candidate.replace(/^candidate:[^ ]+/, 'candidate:unused') });
                callback({ candidate: unused });
                setTimeout(() => { if (this.signalingState !== 'closed') callback(event); }, 7400);
            });
        }
    };
    window.fallbacks = [];
    const video = document.querySelector('video');
    const show = track => {
        video.srcObject = track ? new MediaStream([track]) : null;
        if (track) void video.play();
    };
    const options = { iceServers: [], pathDiagnostics: true, setupCheckDiagnostics: true,
        send: packet => { void window.deliver(packet); return true; },
        onFallback: reason => fallbacks.push(reason) };
    window.engine = screen
        ? Classroom.createDirectScreen({ ...options, publisher: teacher, onRemoteTrack: show })
        : Classroom.createLessonDirect({ ...options, teacher, onRemoteTrack(kind, track) { if (kind === 'video') show(track); } });
    if (!screen || teacher) {
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 180;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const paint = () => {
            ctx.fillStyle = teacher ? '#ff1100' : '#0011ff'; ctx.fillRect(0, 0, 320, 180);
            ctx.fillStyle = 'white'; ctx.fillRect(++frame % 40, 0, 3, 3);
        };
        paint(); setInterval(paint, 100);
        const track = canvas.captureStream(10).getVideoTracks()[0];
        if (screen) await engine.setTrack(track);
        else {
            await engine.setCamera(track);
            const audio = new AudioContext();
            await audio.resume();
            const oscillator = audio.createOscillator(), output = audio.createMediaStreamDestination();
            oscillator.connect(output); oscillator.start();
            await engine.setAudio(output.stream.getAudioTracks()[0]);
        }
    }
}

for (const screen of [false, true]) {
    it(`recovers a late usable ${screen ? 'desktop' : 'audio/camera'} route after its first announcement is lost`, async t => {
        const browser = await chromium.launch({ executablePath: process.env.HERO_CHROMIUM_PATH || chromium.executablePath(),
            args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
        t.after(() => browser.close());
        const learnerBrowser = process.env.LESSON_MAC_BROWSERS === '1' ? await webkit.launch() : browser;
        if (learnerBrowser !== browser) t.after(() => learnerBrowser.close());
        const pages = [await browser.newPage(), await learnerBrowser.newPage()];
        const ids = ['teacher', 'learner'];
        const dropped = new Set(), replayed = new Set();
        let early = 0;
        for (const [i, page] of pages.entries()) {
            await page.route('http://localhost/lesson', route => route.fulfill({ contentType: 'text/html',
                body: '<button>Join</button><video muted autoplay playsinline></video>' }));
            await page.goto('http://localhost/lesson');
            await page.addScriptTag({ content: script });
            await page.addScriptTag({ content: 'window.startLateTest = ' + start.toString() });
            await page.exposeFunction('deliver', packet => {
                if (pages[1 - i].isClosed()) return;
                if (packet.kind === 'offer' || packet.kind === 'answer') {
                    packet.sdp = packet.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gmi, '');
                } else if (packet.kind === 'ice') {
                    if (packet.candidate.candidate.startsWith('candidate:unused ')) { early++; return; }
                    const key = i + ' ' + packet.candidate.candidate;
                    if (!dropped.has(key)) { dropped.add(key); return; }
                    replayed.add(key);
                }
                return pages[1 - i].evaluate(msg => engine.receive(msg), { ...packet, streamId: ids[i] });
            });
            await page.evaluate(options => {
                document.querySelector('button').onclick = () => { window.started = window.startLateTest(options); };
            }, { teacher: !i, screen });
            await page.getByRole('button').click();
            await page.evaluate(() => window.started);
        }
        await pages[1].evaluate(id => engine.setPeer(id), ids[0]);
        await pages[0].evaluate(id => engine.setPeer(id), ids[1]);
        const viewers = screen ? [pages[1]] : pages;
        await Promise.all(viewers.map(page => page.waitForFunction(() => {
            const video = document.querySelector('video');
            return video.readyState >= 2 && video.currentTime > 0.4;
        }, null, { timeout: 16500 })));
        for (const page of viewers) {
            const received = await page.evaluate(async () => [...(await pc.getStats()).values()]
                .filter(row => row.type === 'inbound-rtp').map(row => ({ kind: row.kind, frames: row.framesDecoded, packets: row.packetsReceived })));
            assert(received.some(row => row.kind === 'video' && row.frames > 1));
            if (!screen) assert(received.some(row => row.kind === 'audio' && row.packets > 1));
        }
        assert(early && dropped.size && replayed.size, 'media must arrive via a retransmitted late address');
        for (const page of pages) {
            assert.deepEqual(await page.evaluate(() => fallbacks), []);
            await page.evaluate(() => engine.dispose());
        }
    });
}
