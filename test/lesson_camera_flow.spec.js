const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { transformSync } = require('esbuild');

const filename = path.resolve(__dirname, '../packages/ui-default/components/lesson/camera_flow.ts');
const compiled = transformSync(fs.readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs' }).code;
function classroom() {
    const clock = { monotonic: 0, wall: 1_800_000_000_000 };
    const module = { exports: {} };
    vm.runInNewContext(compiled, { module, exports: module.exports, Date: { now: () => clock.wall } });
    const { LessonCameraFlow } = module.exports;
    const sender = new LessonCameraFlow(() => clock.monotonic); const receiver = new LessonCameraFlow(() => clock.monotonic);
    sender.reset(); receiver.reset();
    let window; let seq = 0;
    const advance = (mono, wall = mono) => { clock.monotonic += mono; clock.wall += wall; };
    const request = (forward = true) => receiver.request((id, level, seen) => {
        window = { id, level, seen };
        if (forward) sender.acceptWindow(id, level, seen);
        return forward;
    });
    const sendFrame = (bytes = 8000) => {
        const picture = sender.nextPicture(); if (!picture) return null;
        const frame = { ticket: picture.ticket, seq: seq++, profile: picture.profile };
        sender.sent(frame.seq, Math.min(bytes, picture.profile.bytes)); return frame;
    };
    const arrive = frame => {
        receiver.arrived(frame.seq, frame.ticket);
        if (!receiver.fresh(frame.ticket)) return false;
        receiver.displayed(frame.ticket); return true;
    };
    return { sender, receiver, clock, advance, request, sendFrame, arrive, window: () => window };
}

it('expires camera requests across tab and system suspension, clock changes, failed sends and connection replacement', () => {
    const f = classroom();
    f.request(); const first = f.window().id;
    const frame = f.sendFrame(); assert.equal(frame.ticket, first);
    f.advance(0, 60_000);
    assert.equal(f.sender.nextPicture(), null);
    assert.equal(f.arrive(frame), false);
    f.advance(250); f.request();
    assert.equal(f.window().seen, 0, 'even an expired frame reports the received prefix, including sequence zero');
    const valid = f.sendFrame(); assert(f.arrive(valid)); assert.equal(f.receiver.fresh(), false);
    f.advance(2000, -60_000);
    assert.equal(f.receiver.fresh(valid.ticket), false, 'a backward clock change does not restore stale pictures');
    assert.equal(f.sender.nextPicture(), null);
    f.request(false); const unsent = f.window().id;
    assert.equal(f.receiver.fresh(unsent), false);
    f.receiver.reset(); f.sender.reset();
    f.request(); assert(f.window().id > unsent); assert.equal(f.window().seen, undefined);
    assert.equal(f.receiver.fresh(first), false);
    assert.equal(f.receiver.fresh(valid.ticket), false);
    assert.equal(f.receiver.fresh(), true, 'a prior negotiated session does not fence out a new legacy peer');
    f.sender.reset();
    assert.equal(f.sender.nextPicture(), null, 'a fresh connection allows a peer to negotiate');
    f.advance(2000);
    assert.equal(f.sender.nextPicture(), undefined, 'an older peer can still receive untagged pictures');
});

it('sustains a 35-minute classroom, lowers camera load during stalls, and restores the picture rate after recovery', () => {
    const f = classroom();
    let inTransit = [];
    function simulate(duration, latency) {
        let peak = 0; let delivered = 0; let expired = 0;
        for (let elapsed = 0; elapsed < duration; elapsed += 20) {
            f.advance(20);
            while (inTransit.length && inTransit[0].at <= f.clock.monotonic) {
                if (f.arrive(inTransit.shift().frame)) delivered++;
                else expired++;
            }
            f.request();
            const frame = f.sendFrame();
            if (frame) { peak = Math.max(peak, frame.profile.width); inTransit.push({ frame, at: f.clock.monotonic + latency }); }
        }
        return { peak, delivered, expired, level: f.window().level };
    }
    const opening = simulate(10 * 60_000, 40);
    assert.equal(opening.peak, 960); assert.equal(opening.level, 3); assert(opening.delivered > 6000);
    const lag = simulate(2 * 60_000, 2000);
    assert(lag.expired > 0); assert.equal(lag.level, 0);
    const slow = simulate(60_000, 2000);
    assert.equal(slow.peak, 320); assert.equal(slow.delivered, 0, 'expired pictures never replace the current display');
    f.advance(20 * 60_000); // Both tabs stop processing network and timers while suspended.
    for (const { frame } of inTransit) assert.equal(f.arrive(frame), false);
    inTransit = [];
    assert.equal(f.sender.nextPicture(), null);
    assert.equal(f.receiver.fresh(), false, 'a negotiated session does not revive untagged frames on wake');
    const recovered = simulate(2 * 60_000, 40);
    assert.equal(recovered.level, 3); assert.equal(recovered.peak, 960); assert(recovered.delivered > 1000);
});

it('bounds unacknowledged large pictures and uses small probes until a newer acknowledgement arrives', () => {
    const f = classroom();
    f.sender.acceptWindow(1, 3);
    assert.equal(f.sendFrame(24000).profile.width, 960);
    f.advance(40); assert.equal(f.sendFrame(24000).profile.width, 960);
    f.advance(200); const probe = f.sendFrame(24000); assert.equal(probe.profile.width, 320);
    f.sender.acceptWindow(2, 3);
    f.advance(100); assert.equal(f.sendFrame(), null);
    f.sender.acceptWindow(1, 3, probe.seq);
    f.advance(100); assert.equal(f.sendFrame(), null, 'an out-of-order window cannot acknowledge newer frames');
    f.sender.acceptWindow(3, 3, probe.seq);
    assert.equal(f.sendFrame().profile.width, 960, 'a current acknowledgement frees the outstanding byte budget');
});

it('charges a sharp desktop slot and its recovery probe only after a real packet is sent', () => {
    const f = classroom();
    f.sender.acceptWindow(1, 3);
    assert(f.sender.nextPicture(true, true), 'first sample can inspect the still frame');
    f.advance(16);
    const updated = f.sender.nextPicture(true, true);
    assert(updated, 'a just-decoded desktop frame can use the very next 16 ms poll');
    f.sender.sent(1, 66000, updated.timing);
    assert.equal(f.sender.nextPicture(true, true), null, 'a successful capture consumes its slot');
    f.advance(240);
    assert(f.sender.nextPicture(true, true), 'a stale unconfirmed window allows a probe');
    f.advance(16);
    const probe = f.sender.nextPicture(true, true);
    assert(probe, 'an empty capture cannot spend the recovery probe');
    f.sender.sent(2, 500, probe.timing);
    f.advance(160);
    assert.equal(f.sender.nextPicture(true, true), null, 'a sent probe does throttle further attempts');
    f.sender.acceptWindow(2, 3, 2);
    let sent = 0;
    for (let tick = 0; tick < 125; tick++) {
        f.advance(16);
        if (tick % 9 === 0) f.sender.acceptWindow(3 + tick, 3, 2 + sent);
        const picture = f.sender.nextPicture(true, true);
        if (picture) f.sender.sent(3 + sent++, 800, picture.timing);
    }
    assert(sent >= 59 && sent <= 61, 'real packets remain capped at 30 fps through 16 ms timer jitter');
    f.advance(48);
    assert(f.sender.nextPicture(true), 'existing camera calls can still reserve before asynchronous encoding');
    assert.equal(f.sender.nextPicture(true), null);
});

it('drops old speech after a slow downlink or system sleep while allowing slightly delayed conversation', () => {
    const f = classroom(); f.request();
    const ticket = f.sender.speechTicket();
    assert.equal(f.receiver.acceptSpeech(ticket), true);
    assert.equal(f.receiver.acceptSpeech(undefined), false, 'untagged old audio cannot enter this negotiated stream');
    f.advance(1200); assert.equal(f.receiver.fresh(ticket), false);
    assert.equal(f.receiver.acceptSpeech(ticket), true, 'short delays may still carry intelligible speech');
    f.advance(0, 3000);
    assert.equal(f.receiver.acceptSpeech(ticket), false);
    assert.equal(f.sender.speechTicket(), null);
    f.advance(300); f.request();
    assert.equal(f.receiver.acceptSpeech(f.sender.speechTicket()), true);
    f.sender.reset(); f.receiver.reset(); assert.equal(f.receiver.acceptSpeech(ticket), false);
    assert.equal(f.receiver.acceptSpeech(undefined), true, 'an old peer in a new session remains compatible');
});

it('switches display profiles with fresh tickets and leaves an unchanged mode running', () => {
    const f = classroom(); f.request();
    const initial = f.sendFrame(); assert(f.arrive(initial));
    const profiles = [
        { width: 320, height: 180, fps: 5, bytes: 3500 },
        { width: 1280, height: 720, fps: 25, bytes: 40000 },
    ];
    f.sender.setProfiles(profiles); f.receiver.setProfiles(profiles);
    assert.equal(f.receiver.fresh(initial.ticket), false);
    f.request(); const next = f.sendFrame();
    assert(next.ticket > initial.ticket); assert.equal(next.profile.width, 1280); assert(f.arrive(next));
    f.receiver.setProfiles(profiles);
    assert(f.receiver.fresh(next.ticket), 'announcing the same view again keeps the current ticket usable');
});

it('keeps detailed 40 KB frames at 25 fps between healthy 160 ms acknowledgements and caps unconfirmed frames after a stall', () => {
    const f = classroom(); let seq = 1; let seen; let fullRate = 0;
    for (let tick = 0; tick < 180; tick++) {
        f.advance(40);
        if (!(tick % 4)) f.sender.acceptWindow(++seq, 3, seen);
        const frame = f.sendFrame(40000);
        if (frame) { seen = frame.seq; if (tick >= 80 && frame.profile.bytes >= 40000) fullRate++; }
    }
    assert(fullRate >= 95, 'at least 95 of the last 100 camera ticks support a detailed frame');
    let unacknowledged = 0;
    for (let tick = 0; tick < 150; tick++) {
        f.advance(40);
        if (!(tick % 4)) f.sender.acceptWindow(++seq, 3, seen);
        if (f.sendFrame(40000)) unacknowledged++;
    }
    assert(unacknowledged < 16, 'a downlink without acknowledgements falls back to occasional small probes');
});

// Both legs run on the same deterministic clock. An acknowledgement is only
// available on a later receiver request, after the picture has actually arrived.
function cameraNetwork() {
    const f = classroom();
    const control = []; const media = []; const decoding = [];
    let seq = 0; let upAvailableAt = 0;
    return (duration, { rtt, bytesPerMs = Infinity, dropMedia = false, frameRatio = .7 }) => {
        let sent = 0; let displayed = 0; let detailed = 0; let probes = 0; let expired = 0;
        let level; const transit = []; let peakQueue = 0;
        for (let elapsed = 0; elapsed < duration; elapsed += 5) {
            f.advance(5); const now = f.clock.monotonic;
            while (control.length && control[0].at <= now) {
                const { id, level: advertised, seen } = control.shift();
                f.sender.acceptWindow(id, advertised, seen);
            }
            while (media.length && media[0].at <= now) {
                const packet = media.shift();
                if (dropMedia) continue;
                f.receiver.arrived(packet.seq, packet.ticket);
                if (f.receiver.fresh(packet.ticket)) decoding.push({ ...packet, at: now + 10 });
                else expired++;
            }
            while (decoding.length && decoding[0].at <= now) {
                const packet = decoding.shift();
                if (!f.receiver.fresh(packet.ticket)) { expired++; continue; }
                f.receiver.displayed(packet.ticket); displayed++; transit.push(now - packet.sentAt);
                if (packet.width === 960) detailed++;
            }
            if (now % 40) continue;
            f.receiver.request((id, advertised, seen) => {
                level = advertised; control.push({ at: now + rtt / 2, id, level: advertised, seen }); return true;
            });
            const picture = f.sender.nextPicture();
            if (!picture) continue;
            const bytes = Math.round(picture.profile.bytes * frameRatio) + 256;
            f.sender.sent(++seq, bytes); sent++; if (picture.profile.width === 320) probes++;
            if (dropMedia) continue;
            upAvailableAt = Math.max(now, upAvailableAt) + bytes / bytesPerMs;
            peakQueue = Math.max(peakQueue, upAvailableAt - now);
            media.push({ seq, width: picture.profile.width, ticket: picture.ticket, sentAt: now, at: upAvailableAt + rtt / 2 });
        }
        transit.sort((a, b) => a - b);
        return { sent, displayed, detailed, probes, expired, level, peakQueue, p95: transit[Math.floor(transit.length * .95)] };
    };
}

it('sustains detailed camera frames on real round trips with confirmation batching', t => {
    for (const rtt of [100, 150, 250]) {
        const network = cameraNetwork(); network(20000, { rtt });
        const steady = network(12000, { rtt });
        t.diagnostic(`RTT ${rtt} ms with a 25 fps source: ${steady.detailed}/${steady.displayed} detailed/displayed camera pictures in 12 s, p95 capture-to-display ${steady.p95} ms`);
        assert.equal(steady.level, 3);
        assert(steady.detailed >= 270, JSON.stringify(steady));
        assert(steady.p95 <= rtt / 2 + 20);
    }
});

it('retains the full resolution for both compact frames and frames approaching the negotiated limit', () => {
    for (const frameRatio of [.12, .98]) {
        const network = cameraNetwork(); const path = { rtt: 250, frameRatio };
        network(20000, path);
        const result = network(12000, path);
        assert(result.detailed >= 270, JSON.stringify({ frameRatio, ...result }));
    }
});

it('bounds unconfirmed camera pictures on a one-way outage and resumes after the receiver acknowledges fresh frames', () => {
    const network = cameraNetwork(); network(20000, { rtt: 150 });
    const failed = network(10000, { rtt: 150, dropMedia: true });
    assert(failed.sent < 24 && failed.probes > 2, JSON.stringify(failed));
    network(16000, { rtt: 150 });
    const recovered = network(4000, { rtt: 150 });
    assert(recovered.detailed > 85, JSON.stringify(recovered));
});

it('recovers the full frame rate when the active path acquires a longer steady round trip', () => {
    const network = cameraNetwork(); network(16000, { rtt: 60 });
    network(20000, { rtt: 250 });
    const moved = network(12000, { rtt: 250 });
    assert.equal(moved.level, 3); assert(moved.detailed >= 270, JSON.stringify(moved));
});

it('reduces camera load when a previously fast path develops a real transmission queue', t => {
    const network = cameraNetwork(); network(20000, { rtt: 150 });
    network(18000, { rtt: 150, bytesPerMs: 96 });
    const slow = network(12000, { rtt: 150, bytesPerMs: 96 });
    t.diagnostic(`768 kbps after a sudden slowdown: ${slow.displayed} pictures in 12 s, p95 capture-to-display ${slow.p95} ms`);
    assert(slow.level < 3 && slow.displayed > 32 && slow.p95 < 650, JSON.stringify(slow));
    network(18000, { rtt: 150 });
    assert(network(5000, { rtt: 150 }).detailed >= 105);
});


it('reports receiver pauses once across heartbeat windows and resets on room or visibility changes', () => {
    const module = { exports: {} };
    vm.runInNewContext(compiled, { module, exports: module.exports });
    const stats = new module.exports.LessonDisplayStats();
    assert.equal(stats.sample(50000), undefined);
    for (let at = 0; at <= 24600; at += 40) stats.frame(at);
    const first = stats.sample(25000);
    assert.equal(first.frames, 616); assert.equal(first.longest, 400); assert.equal(first.stalls, 1);
    stats.frame(25200); stats.frame(25240); stats.frame(25540);
    const next = stats.sample(50000);
    assert.equal(next.stalls, 2, 'the previous window already counted the pause ending at 25.2s');
    assert.equal(next.longest, 24460);
    stats.reset(); stats.frame(80000);
    assert.equal(stats.sample(86000), undefined);
    assert.equal(stats.sample(180000), undefined, 'sleep must not report a multi-minute camera stall');
});
