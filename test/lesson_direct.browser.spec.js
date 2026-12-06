const assert = require('node:assert/strict');
const fs = require('node:fs');
const dgram = require('node:dgram');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { chromium, webkit } = require('playwright');
const dropInitialIce = require('./helpers/drop_initial_ice');

const script = buildSync({
    entryPoints: [path.resolve(__dirname, '../packages/ui-default/components/lesson/direct.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'Direct',
}).outputFiles[0].text;

async function startPeer(teacher) {
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d');
    let frame = 0;
    function paint() {
        ctx.fillStyle = teacher ? '#943721' : '#266ad0'; ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = 'white'; ctx.fillRect(++frame % 100, 8, 8, 8);
    }
    paint(); setInterval(paint, 50);
    const camera = canvas.captureStream(20).getVideoTracks()[0];
    const audio = new AudioContext();
    await audio.resume();
    const oscillator = audio.createOscillator();
    const output = audio.createMediaStreamDestination(); oscillator.connect(output); oscillator.start();
    const video = document.querySelector('video');
    window.diagnostics = { fallback: [], quality: [], states: [], audio: null };
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
        constructor(config) { super(config); window.classPeer = this; }
    };
    window.engine = Direct.createLessonDirect({
        teacher, iceServers: [], diagnostics: true, pathDiagnostics: true, voiceProtection: true,
        send(signal) {
            window.attempt = signal.attempt; window.remoteId = signal.targetStreamId;
            void window.deliver(signal); return true;
        },
        onConnection(state) { diagnostics.states.push(state); },
        onQuality(evidence) { diagnostics.quality.push({ trigger: evidence.trigger, sample: engine.diagnosticSample() }); },
        onFallback(reason, evidence) {
            diagnostics.fallback.push({ reason, trigger: evidence?.trigger, setup: evidence?.setup, sample: engine.diagnosticSample() });
        },
        onRemoteTrack(kind, track) {
            if (kind === 'audio') diagnostics.audio = track;
            else {
                video.srcObject = track ? new MediaStream([track]) : null;
                if (track) void video.play().catch(() => {});
            }
        },
    });
    window.playback = () => {
        if (video.readyState < 2 || !diagnostics.audio || diagnostics.audio.muted) return null;
        const sample = document.createElement('canvas').getContext('2d');
        sample.drawImage(video, 150, 85, 1, 1, 0, 0, 1, 1);
        return [...sample.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    await engine.setCamera(camera);
    await engine.setAudio(output.stream.getAudioTracks()[0]);
}

// Route this isolated pair's two UDP candidates through one socket on the test host.
// This drops actual encrypted media datagrams without changing either browser's stats.
async function lossyPath(t, mode) {
    const host = Object.values(os.networkInterfaces()).flat().find(ip => ip.family === 'IPv4' && !ip.internal)?.address || '127.0.0.1';
    const socket = dgram.createSocket('udp4');
    await new Promise(resolve => socket.bind(0, host, resolve));
    t.after(() => socket.close());
    const originalPorts = [];
    let impairedSince;
    let received = 0;
    let dropped = 0;
    socket.on('message', (bytes, origin) => {
        const role = originalPorts.indexOf(origin.port);
        if (origin.address !== host || role < 0 || !originalPorts[1 - role]) return;
        received++;
        if (impairedSince) {
            const congested = (Date.now() - impairedSince) % 6000 < 4000;
            const drop = mode === 'one-way' ? role === 0 && congested && (received * 73) % 100 < 35
                : (received * 73) % 100 < 72;
            if (drop) { dropped++; return; }
        }
        socket.send(bytes, originalPorts[1 - role], host);
    });
    return {
        rewrite(role, message) {
            if (message.kind === 'offer' || message.kind === 'answer') {
                return { ...message, sdp: message.sdp.replace(/^a=candidate:.*\r?\n/gmi, '') };
            }
            if (message.kind !== 'ice') return message;
            const fields = message.candidate.candidate.trim().split(/\s+/);
            if (fields[2].toLowerCase() !== 'udp' || fields[7] !== 'host'
                || (fields[4] !== host && !fields[4].endsWith('.local'))) return null;
            const port = Number(fields[5]);
            if (originalPorts[role] && originalPorts[role] !== port) return null;
            originalPorts[role] = port;
            fields[4] = host; fields[5] = String(socket.address().port);
            return { ...message, candidate: { ...message.candidate, candidate: fields.join(' ') } };
        },
        impair() { assert(received > 0, 'the test link must actually carry media'); impairedSince = Date.now(); },
        get dropped() { return dropped; },
    };
}

async function paired(t, withWebKit, lossMode) {
    const missingIce = ['initial-ice', 'unreachable'].includes(lossMode)
        ? dropInitialIce(lossMode === 'unreachable' ? Infinity : undefined) : null;
    const link = lossMode && !missingIce ? await lossyPath(t, lossMode) : null;
    const server = http.createServer((req, res) => {
        if (req.url === '/direct.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(script); }
        else {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><video autoplay muted playsinline></video><button>Enter</button><script src="/direct.js"></script>');
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = 'http://127.0.0.1:' + server.address().port;
    const executablePath = process.env.HERO_CHROMIUM_PATH || chromium.executablePath();
    assert(fs.existsSync(executablePath), 'Provide an installed Chromium via HERO_CHROMIUM_PATH');
    const browsers = [await chromium.launch({ executablePath, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] })];
    if (withWebKit) browsers.push(await webkit.launch());
    t.after(() => Promise.all(browsers.map(browser => browser.close())));
    const pages = [await browsers[0].newPage(), await browsers.at(-1).newPage()];
    const ids = ['teacher-connection', 'student-connection'];
    const errors = [];
    async function peerState() {
        return Promise.all(pages.map(page => page.evaluate(() => ({
            states: diagnostics.states, fallback: diagnostics.fallback, audio: diagnostics.audio?.muted,
            video: document.querySelector('video').readyState, color: playback(),
        }))));
    }
    for (const [i, page] of pages.entries()) {
        page.on('pageerror', e => errors.push(String(e)));
        await page.exposeFunction('deliver', msg => {
            if (msg.targetStreamId !== ids[1 - i] || pages[1 - i].isClosed()) return;
            let delivered = msg;
            if (missingIce) delivered = missingIce.deliver(i, msg);
            if (link) delivered = link.rewrite(i, msg);
            if (delivered) return pages[1 - i].evaluate(packet => window.engine?.receive(packet), { ...delivered, streamId: ids[i] });
        });
        await page.goto(url);
        await page.evaluate(teacher => {
            document.querySelector('button').onclick = () => { window.started = window.startTestPeer(teacher); };
        }, i === 0);
        await page.addScriptTag({ content: 'window.startTestPeer = ' + startPeer.toString() });
        await page.getByRole('button').click();
        await page.evaluate(() => window.started);
    }
    await pages[1].evaluate(id => engine.setPeer(id), ids[0]);
    await pages[0].evaluate(id => engine.setPeer(id), ids[1]);
    if (lossMode === 'unreachable') {
        for (const page of pages) {
            await page.waitForFunction(() => diagnostics.fallback.length, null, { timeout: 16000 });
            const [failure] = await page.evaluate(() => diagnostics.fallback);
            assert.equal(failure.trigger, 'connect-timeout');
            assert.equal(failure.setup.stage, 'checking-path');
            assert.equal(failure.setup.remoteCandidates, 'none');
            assert(failure.setup.elapsedMs >= 12000 && failure.setup.elapsedMs < 14500);
            assert.deepEqual(Object.keys(failure.setup).sort(), ['elapsedMs', 'localCandidates', 'remoteCandidates', 'stage']);
            await page.evaluate(() => engine.dispose());
        }
        assert.deepEqual(errors, []);
        return;
    }
    await Promise.all(pages.map(page => page.waitForFunction(() => playback(), null, { timeout: 16000 })));
    const colors = await Promise.all(pages.map(page => page.evaluate(() => playback())));
    assert(colors[0][2] > colors[0][0] + 50, 'teacher actually decoded the blue student frames');
    assert(colors[1][0] > colors[1][2] + 50, 'student actually decoded the red teacher frames');
    const endpointSamples = await Promise.all(pages.map(async page => {
        await page.waitForFunction(() => engine.diagnosticSample()?.audioSendKbps > 0 && engine.diagnosticSample().rttMs >= 0,
            null, { timeout: 15000 });
        return page.evaluate(() => engine.diagnosticSample());
    }));
    t.diagnostic('Outbound audio kbps / local measured RTT ms (teacher, student): '
        + endpointSamples.map(s => s.audioSendKbps + '/' + s.rttMs).join(', '));
    if (link) {
        await Promise.all(pages.map(page => page.waitForFunction(() => diagnostics.states.includes('connected'))));
        if (lossMode === 'one-way') {
            await Promise.all(pages.map(page => page.evaluate(() => engine.setCamera(null))));
            await Promise.all(pages.map(page => page.waitForFunction(() => !document.querySelector('video').srcObject)));
        }
        link.impair();
        const affected = lossMode === 'one-way' ? [pages[1]] : pages;
        await Promise.any(affected.map(page => page.waitForFunction(() => diagnostics.fallback.length, null, { timeout: 35000 })))
            .catch(async () => assert.fail(JSON.stringify({ dropped: link.dropped, peers: await peerState() })));
        if (lossMode === 'one-way') {
            const [teacher, student] = await peerState();
            assert.deepEqual(teacher.fallback, []);
            assert.match(student.fallback[0].trigger, /^audio-/);
            assert.ok(Number.isFinite(student.fallback[0].sample?.rttMs), 'receiver sample available in fallback callback');
            assert.ok(Number.isFinite((await pages[0].evaluate(() => engine.diagnosticSample()))?.audioSendKbps),
                'the unimpaired teacher sender still has bitrate evidence');
            assert.deepEqual(await pages[0].evaluate(() => diagnostics.quality), []);
        }
        assert(link.dropped > 100, 'sustained real media loss must trigger the quality fallback');
        assert.deepEqual(errors, []);
        await Promise.all(pages.map(page => page.evaluate(() => engine.dispose())));
        return;
    }
    const cameraBudgets = await Promise.all(pages.map(page => page.evaluate(() => {
        window.cameraEncoding = () => classPeer.getSenders().find(s => s.track?.kind === 'video').getParameters().encodings[0];
        const before = cameraEncoding().maxBitrate;
        engine.receive({ kind: 'media', attempt, streamId: remoteId, targetStreamId: 'self',
            audio: true, video: true, protectVoice: true });
        return before ?? null;
    })));
    await Promise.all(pages.map(page => page.waitForFunction(() => cameraEncoding().maxBitrate === 220000, null, { timeout: 3500 })));
    await Promise.all(pages.map((page, i) => page.waitForFunction(original =>
        (cameraEncoding().maxBitrate ?? null) === original && playback(), cameraBudgets[i], { timeout: 18000 })));
    t.diagnostic('Microphone and camera remained attached while both video senders applied and restored their voice-protection budgets.');
    // A signaling reconnect replaces both stream identities. Packets in flight for the former pair must be ignored.
    await Promise.all(pages.map(page => page.evaluate(() => engine.setPeer(null))));
    ids[0] += '-rejoin'; ids[1] += '-rejoin';
    await pages[1].evaluate(id => engine.setPeer(id), ids[0]);
    await pages[0].evaluate(id => engine.setPeer(id), ids[1]);
    await Promise.all(pages.map(page => page.waitForFunction(() => playback() && diagnostics.states.filter(s => s === 'connected').length >= 2)))
        .catch(async () => assert.fail(JSON.stringify(await peerState())));
    for (const page of pages) {
        assert.deepEqual(await page.evaluate(() => diagnostics.fallback), []);
        await page.evaluate(() => engine.dispose());
    }
    if (missingIce) {
        assert.equal(missingIce.attempts.size, 2);
        for (const attempt of missingIce.attempts.values()) {
            assert(attempt.replayed.size > 0, 'an initially lost address was delivered again in this connection');
        }
    }
    assert.deepEqual(errors, []);
}

it('both classroom roles decode the opposite camera and receive audio after reconnecting with fresh owners', t => paired(t, false));
it('both calls still exchange media when the initial ICE candidates are lost on join and rejoin',
    t => paired(t, process.env.LESSON_MAC_BROWSERS === '1', 'initial-ice'));
if (process.env.LESSON_MAC_BROWSERS === '1') {
    it('a Mac WebKit learner exchanges audio and video with Chromium across a signaling reconnect', t => paired(t, true));
}

if (process.env.LESSON_RTC_PACKET_LOSS === '1') {
    it('an unreachable direct route still triggers the original timeout with a redacted reason on both ends',
        t => paired(t, false, 'unreachable'));
    it('sustained 72% datagram loss in an established browser call requests a room-wide fallback', t => paired(t, false, 'severe'));
    it('one-way intermittent datagram loss in a browser voice lesson is reported by the affected learner', t => paired(t, false, 'one-way'));
}
