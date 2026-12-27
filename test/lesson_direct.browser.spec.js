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

async function startPeer({ teacher, redundantAudio, playAudio }) {
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d');
    let frame = 0;
    function paint() {
        ctx.fillStyle = teacher ? '#943721' : '#266ad0'; ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = 'white'; ctx.fillRect(++frame % 100, 8, 8, 8);
        // A moving checkerboard on half the frame gives the camera-loss fixture meaningful RTP traffic.
        if (window.exerciseCameraLoss && teacher) {
            ctx.fillStyle = '#f6bc7a';
            for (let x = 180; x < 320; x += 12) {
                for (let y = 0; y < 180; y += 12) ctx.fillRect(x + frame % 4, y + frame % 5, 6, 6);
            }
        }
    }
    paint(); setInterval(paint, 50);
    const camera = canvas.captureStream(20).getVideoTracks()[0];
    const audio = new AudioContext();
    await audio.resume();
    const oscillator = audio.createOscillator();
    const output = audio.createMediaStreamDestination(); oscillator.connect(output); oscillator.start();
    const video = document.querySelector('video');
    const remoteAudio = playAudio ? document.createElement('audio') : null;
    if (remoteAudio) document.body.append(remoteAudio);
    window.diagnostics = { fallback: [], quality: [], states: [], audio: null, voiceFeedback: 0 };
    window.testCamera = camera;
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
        constructor(config) { super(config); window.classPeer = this; }
        async getStats(...args) {
            const report = await super.getStats(...args);
            if (diagnostics.cameraLoss) {
                diagnostics.cameraLoss.push([...report.values()].filter(r => r.type === 'inbound-rtp' && r.kind === 'video')
                    .map(r => ({ lost: r.packetsLost, received: r.packetsReceived, decoded: r.framesDecoded })));
            }
            return report;
        }
    };
    window.cameraBudget = () => classPeer.getSenders().find(s => s.track?.kind === 'video')
        .getParameters().encodings[0].maxBitrate ?? null;
    window.engine = Direct.createLessonDirect({
        teacher, iceServers: [], diagnostics: true, pathDiagnostics: true, setupCheckDiagnostics: true,
        voiceProtection: true, cameraLossRelief: true, checkVoiceUplink: true, redundantAudio,
        send(signal) {
            window.attempt = signal.attempt; window.remoteId = signal.targetStreamId;
            if (diagnostics.cameraLoss && signal.cameraLossRelief) diagnostics.cameraLoss.push('requested-camera-relief');
            if (signal.protectVoice) diagnostics.voiceFeedback++;
            void window.deliver(signal); return true;
        },
        onConnection(state) { diagnostics.states.push(state); },
        onQuality(evidence) { diagnostics.quality.push({ ...evidence, sample: engine.diagnosticSample() }); },
        onFallback(reason, evidence) {
            diagnostics.fallback.push({ reason, trigger: evidence?.trigger, setup: evidence?.setup, sample: engine.diagnosticSample() });
        },
        onRemoteTrack(kind, track) {
            if (kind === 'audio') {
                diagnostics.audio = track;
                if (remoteAudio) {
                    remoteAudio.srcObject = track ? new MediaStream([track]) : null;
                    if (track) void remoteAudio.play().catch(() => {});
                }
            }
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

const trialPackets = 320;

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
    let firstCameraTimestamp;
    let teacherAudioPackets = 0;
    const wire = { opus: 0, red: 0 };
    const opusTypes = new Map();
    let audioTypes = new Set();
    let videoTypes = new Set();
    let retransmissionTypes = new Set();
    socket.on('message', (bytes, origin) => {
        const role = originalPorts.indexOf(origin.port);
        if (origin.address !== host || role < 0 || !originalPorts[1 - role]) return;
        received++;
        if (impairedSince) {
            const congested = (Date.now() - impairedSince) % 6000 < 4000;
            const payloadType = bytes[1] & 0x7f;
            const video = role === 0 && bytes[0] >> 6 === 2 && !(bytes[1] >= 192 && bytes[1] <= 223)
                && videoTypes.has(payloadType);
            // Drop contiguous 150-ms spans per 500 ms on the negotiated 90-kHz video clock.
            // This leaves complete frames between bursts, including recovery keyframes.
            if (video && firstCameraTimestamp === undefined) firstCameraTimestamp = bytes.readUInt32BE(4);
            const inCameraBurst = video && ((bytes.readUInt32BE(4) - firstCameraTimestamp) >>> 0) % 45000 < 13500;
            const teacherAudio = role === 0 && bytes[0] >> 6 === 2 && !(bytes[1] >= 192 && bytes[1] <= 223)
                && audioTypes.has(payloadType);
            // Stats may identify the inner Opus codec even when the sender uses RED on the wire.
            if (mode === 'opus-compare' && teacherAudio && teacherAudioPackets < trialPackets) {
                const format = opusTypes.get(payloadType);
                if (format) wire[format]++;
                teacherAudioPackets++;
            }
            const drop = mode === 'opus-compare' ? teacherAudio && teacherAudioPackets % 8 === 4
                : mode === 'audio-only' ? teacherAudio && (++teacherAudioPackets % 10 < 2)
                : mode === 'camera-only' ? video && (retransmissionTypes.has(payloadType) || inCameraBurst)
                : mode === 'one-way' ? role === 0 && congested && (received * 73) % 100 < 35
                : (received * 73) % 100 < 72;
            if (drop) { dropped++; return; }
        }
        socket.send(bytes, originalPorts[1 - role], host);
    });
    return {
        rewrite(role, message) {
            if (message.kind === 'offer' || message.kind === 'answer') {
                if ((mode === 'audio-only' || mode === 'opus-compare') && role === 0) {
                    const audio = message.sdp.split(/(?=^m=)/m).find(section => section.startsWith('m=audio '));
                    if (audio) {
                        audioTypes = new Set(audio.split(/\r?\n/, 1)[0].split(/\s+/).slice(3).map(Number));
                        for (const [, id, format] of audio.matchAll(/^a=rtpmap:(\d+) (opus|red)\/48000\/2/gim)) {
                            opusTypes.set(Number(id), format.toLowerCase());
                        }
                    }
                }
                if (mode === 'camera-only' && role === 0) {
                    const media = message.sdp.split(/(?=^m=)/m).find(section => section.startsWith('m=video '));
                    if (media) {
                        videoTypes = new Set(media.split(/\r?\n/, 1)[0].split(/\s+/).slice(3).map(Number));
                        retransmissionTypes = new Set([...media.matchAll(/^a=rtpmap:(\d+) (?:rtx|ulpfec|flexfec)/gim)]
                            .map(match => Number(match[1])));
                    }
                }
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
        restore() { impairedSince = undefined; },
        get dropped() { return dropped; },
        get audioPackets() { return teacherAudioPackets; },
        wire,
    };
}

async function verifyVoiceBeforeCamera(t, link, pages) {
    const [teacher, student] = pages;
    const original = await Promise.all(pages.map(page => page.evaluate(() => cameraBudget())));
    await teacher.evaluate(() => engine.setCamera(null));
    await student.waitForFunction(() => !document.querySelector('video').srcObject);
    await student.waitForFunction(async () => [...(await classPeer.getStats()).values()].some(row =>
        row.type === 'inbound-rtp' && row.kind === 'audio' && row.totalSamplesReceived > 24000 && row.totalAudioEnergy > 0));
    assert.deepEqual(await Promise.all(pages.map(page => page.evaluate(() => diagnostics.voiceFeedback))), [0, 0]);
    // Only the teacher's audio RTP is impaired. The teacher camera comes back after the learner hears damage.
    link.impair();
    await student.waitForFunction(() => diagnostics.voiceFeedback > 0, null, { timeout: 9000 }).catch(async error => {
        t.diagnostic(JSON.stringify({ dropped: link.dropped, receiver: await student.evaluate(async () => ({
            fallback: diagnostics.fallback, quality: diagnostics.quality,
            audio: [...(await classPeer.getStats()).values()].filter(r => r.type === 'inbound-rtp' && r.kind === 'audio')
                .map(r => ({ packets: r.packetsReceived, lost: r.packetsLost, conceal: r.concealedSamples,
                    silent: r.silentConcealedSamples, samples: r.totalSamplesReceived })),
        })) }));
        throw error;
    });
    link.restore();
    assert(link.dropped > 0);
    await teacher.evaluate(() => engine.setCamera(testCamera));
    await teacher.waitForFunction(() => cameraBudget() === 220000, null, { timeout: 3500 });
    await teacher.waitForFunction(() => engine.diagnosticSample()?.cameraReliefKbps === 220, null, { timeout: 5000 });
    assert.equal(await student.evaluate(() => cameraBudget()), original[1]);
    await student.waitForFunction(() => playback());
    await teacher.waitForFunction(budget => cameraBudget() === budget, original[0], { timeout: 20000 });
    await teacher.waitForFunction(() => engine.diagnosticSample()?.cameraReliefKbps === undefined, null, { timeout: 5000 });
    for (const page of pages) {
        assert.deepEqual(await page.evaluate(() => diagnostics.fallback), []);
        assert(await page.evaluate(() => playback() && !diagnostics.audio.muted));
    }
    t.diagnostic('One-way loss on the audio RTP path requested relief before the teacher camera reopened. Only the teacher encoder was capped and its healthy budget was restored.');
}

async function verifyCameraLoss(t, link, pages) {
    const [teacher, student] = pages;
    const initial = await Promise.all(pages.map(page => page.evaluate(() => cameraBudget())));
    const received = () => Promise.all(pages.map(page => page.evaluate(async () => {
        const inbound = [...(await classPeer.getStats()).values()].filter(r => r.type === 'inbound-rtp');
        return { audio: inbound.find(r => r.kind === 'audio').packetsReceived, video: inbound.find(r => r.kind === 'video').framesDecoded };
    })));
    // A healthy receiver sends camera feedback over the same signaling path, so browser encoder
    // restoration can be verified independently of a decoder's recovery time after real RTP loss.
    await student.evaluate(() => window.deliver({ kind: 'media', attempt, targetStreamId: remoteId,
        audio: true, video: true, cameraLossRelief: true }));
    await teacher.waitForFunction(() => cameraBudget() === 220000, null, { timeout: 3500 });
    assert.equal(await student.evaluate(() => cameraBudget()), initial[1]);
    await teacher.waitForFunction(budget => cameraBudget() === budget, initial[0], { timeout: 20000 });
    for (const page of pages) {
        assert.deepEqual(await page.evaluate(() => diagnostics.fallback), []);
        assert(await page.evaluate(() => playback() && !diagnostics.audio.muted));
    }
    // Impair only actual teacher-to-student video RTP. Forward audio, RTCP and the opposite video.
    const lastSample = await student.evaluate(() => engine.diagnosticSample()?.at);
    await student.waitForFunction(at => engine.diagnosticSample()?.at > at, lastSample);
    const beforeLoss = await received();
    await student.evaluate(() => { diagnostics.cameraLoss = []; });
    link.impair();
    await teacher.waitForFunction(() => cameraBudget() === 220000, null, { timeout: 12000 }).catch(async error => {
        t.diagnostic(JSON.stringify({ dropped: link.dropped,
            receiver: await student.evaluate(() => ({ fallback: diagnostics.fallback, samples: diagnostics.cameraLoss })) }));
        throw error;
    });
    assert(link.dropped > 0);
    assert.equal(await student.evaluate(() => cameraBudget()), initial[1]);
    assert.equal(await student.evaluate(() => diagnostics.fallback.length), 0);
    await student.waitForFunction(() => diagnostics.fallback.length, null, { timeout: 25000 });
    const failure = await student.evaluate(() => diagnostics.fallback[0]);
    assert.equal(failure.trigger, 'video-continuous');
    assert.equal(await teacher.evaluate(() => diagnostics.fallback.length), 0);
    assert(failure.sample.audioSendKbps > 0);
    const afterLoss = await received();
    assert(afterLoss.every((peer, i) => peer.audio > beforeLoss[i].audio), 'both audio receivers progressed during video loss');
    assert(afterLoss[0].video > beforeLoss[0].video, 'the opposite camera kept decoding');
    t.diagnostic('The encoder restored its original budget on a healthy link. Real one-way camera loss then capped only the impaired sender before sustained loss triggered video fallback.');
}

async function verifyAudioExchange(t, pages) {
    const formats = await Promise.all(pages.map(async page => {
        await page.waitForFunction(async () => {
            const rows = [...(await classPeer.getStats()).values()].filter(row => row.kind === 'audio');
            return rows.some(row => row.type === 'inbound-rtp' && row.packetsReceived > 10 && row.totalAudioEnergy > 0)
                && rows.some(row => row.type === 'outbound-rtp' && row.packetsSent > 10);
        }, null, { timeout: 8000 });
        const sdp = await page.evaluate(() => classPeer.localDescription.sdp);
        const audio = sdp.split(/(?=^m=)/m).find(section => section.startsWith('m=audio '));
        const first = audio.split(/\r?\n/, 1)[0].split(/\s+/)[3];
        const opus = audio.match(/^a=rtpmap:(\d+) opus\/48000\/2/im)?.[1];
        const red = audio.match(/^a=rtpmap:(\d+) red\/48000\/2/im)?.[1];
        assert(opus && (first === opus || first === red), 'both peers retain an interoperable Opus codec');
        if (first === red) assert(audio.includes('a=fmtp:' + red + ' ' + opus + '/' + opus), 'RED carries Opus');
        return first === red ? 'red' : 'opus';
    }));
    t.diagnostic('Negotiated audio preferences (teacher, student) with real two-way audio: ' + formats.join(', '));
}

async function measureAudioLoss(t, pages, link, redundantAudio) {
    const snapshot = () => Promise.all(pages.map(page => page.evaluate(async () => {
        const audio = [...(await classPeer.getStats()).values()].filter(row => row.kind === 'audio');
        const inbound = audio.find(row => row.type === 'inbound-rtp');
        const outbound = audio.find(row => row.type === 'outbound-rtp');
        return {
            lost: inbound.packetsLost, received: inbound.packetsReceived, samples: inbound.totalSamplesReceived,
            concealed: inbound.concealedSamples, silent: inbound.silentConcealedSamples, energy: inbound.totalAudioEnergy,
            bytes: outbound.bytesSent, timestamp: outbound.timestamp, fallback: diagnostics.fallback.map(f => f.trigger),
        };
    })));
    const [sender, receiver] = await snapshot();
    link.impair();
    const deadline = Date.now() + 12000;
    while (link.audioPackets < trialPackets && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40));
    link.restore();
    await new Promise(resolve => setTimeout(resolve, 200)); // Let the jitter buffer play the final dropped packet.
    const [teacher, student] = await snapshot();
    const samples = student.samples - receiver.samples;
    const concealed = student.concealed - receiver.concealed;
    const silent = student.silent - receiver.silent;
    const result = {
        wire: link.wire, dropped: link.dropped, lost: student.lost - receiver.lost,
        received: student.received - receiver.received, reverseReceived: teacher.received - sender.received,
        samples, concealed, silent, concealedPct: 100 * (concealed - silent) / samples,
        sendKbps: Math.round(8 * (teacher.bytes - sender.bytes) / (teacher.timestamp - sender.timestamp)),
        receiverFallback: student.fallback,
    };
    t.diagnostic('Teacher to learner, one audio packet dropped in eight: ' + JSON.stringify(result));
    assert.equal(link.dropped, trialPackets / 8);
    assert.equal(link.wire[redundantAudio ? 'red' : 'opus'], trialPackets);
    assert(result.received >= trialPackets * 0.8 && result.reverseReceived >= trialPackets * 0.8);
    assert(student.energy > receiver.energy && teacher.energy > sender.energy && samples > 0);
    assert(result.lost >= link.dropped - 1 && result.sendKbps > 0);
    return result;
}

async function paired(t, withWebKit, lossMode, redundantAudio = false) {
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
        if (lossMode === 'camera-only') await page.evaluate(() => { window.exerciseCameraLoss = true; });
        await page.evaluate(options => {
            document.querySelector('button').onclick = () => { window.started = window.startTestPeer(options); };
        }, { teacher: i === 0, redundantAudio, playAudio: redundantAudio || ['opus-compare', 'audio-only'].includes(lossMode) });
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
    if (redundantAudio || lossMode === 'opus-compare') await verifyAudioExchange(t, pages);
    if (link) {
        await Promise.all(pages.map(page => page.waitForFunction(() => diagnostics.states.includes('connected'))));
        if (lossMode === 'opus-compare') {
            const result = await measureAudioLoss(t, pages, link, redundantAudio);
            assert.deepEqual(errors, []);
            await Promise.all(pages.map(page => page.evaluate(() => engine.dispose())));
            return result;
        }
        if (lossMode === 'camera-only' || lossMode === 'audio-only') {
            if (lossMode === 'audio-only') await verifyVoiceBeforeCamera(t, link, pages);
            else await verifyCameraLoss(t, link, pages);
            assert.deepEqual(errors, []);
            await Promise.all(pages.map(page => page.evaluate(() => engine.dispose())));
            return;
        }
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
    if (redundantAudio) await verifyAudioExchange(t, pages);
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

it('both classroom roles decode the opposite camera and receive audio after reconnecting with fresh owners',
    t => paired(t, false, undefined, true));
it('both calls still exchange media when the initial ICE candidates are lost on join and rejoin',
    t => paired(t, process.env.LESSON_MAC_BROWSERS === '1', 'initial-ice'));
if (process.env.LESSON_MAC_BROWSERS === '1') {
    it('a Mac WebKit learner exchanges audio and video with Chromium across a signaling reconnect',
        t => paired(t, true, undefined, true));
}

if (process.env.LESSON_RTC_PACKET_LOSS === '1') {
    it('Opus RED reduces learner concealment under identical 12.5% one-way audio loss', async t => {
        const ordinary = await paired(t, false, 'opus-compare', false);
        const redundant = await paired(t, false, 'opus-compare', true);
        assert(ordinary.concealedPct > 0 && redundant.concealedPct < ordinary.concealedPct * 0.5,
            'RED should at least halve the share of non-silent concealed samples');
    });
    it('one-way voice damage protects the teacher camera when it opens after receiver feedback',
        t => paired(t, false, 'audio-only'));
    it('one-way camera packet loss reduces only its sender budget, restores it, and preserves the severe fallback',
        t => paired(t, false, 'camera-only'));
    it('an unreachable direct route still triggers the original timeout with a redacted reason on both ends',
        t => paired(t, false, 'unreachable'));
    it('sustained 72% datagram loss in an established browser call requests a room-wide fallback', t => paired(t, false, 'severe'));
    it('one-way intermittent datagram loss in a browser voice lesson is reported by the affected learner', t => paired(t, false, 'one-way'));
}
