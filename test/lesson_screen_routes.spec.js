const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const esbuild = require('esbuild');

const code = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '../packages/ui-default/components/lesson/screen_routes.ts')],
    bundle: true, write: false, format: 'cjs', platform: 'browser',
}).outputFiles[0].text;
function fixture(capable) {
    const doc = new JSDOM('<div id="teacher"></div><div id="student"></div>').window.document;
    let now = 0;
    const connections = [], sent = [], changed = [];
    const mod = { exports: {} };
    vm.runInNewContext(code, { module: mod, exports: mod.exports, Date: { now: () => now } });
    const routes = mod.exports.createScreenRoutes({
        doc, publishing: p => p === 'teacher', host: p => doc.querySelector('#' + p),
        blocked() {}, change(p) { changed.push(p); },
        send(m) { sent.push(m); return true; },
        factory(opts) {
            const conn = { opts, tracks: [], received: [], setPeer(id) { this.peer = id; }, setAudioPressure(value) { this.pressure = value; },
                async setTrack(t) { this.tracks.push(t); }, receive(m) { this.received.push(m); }, confirmFrame() { opts.onReady(); },
                dispose() { this.closed = true; opts.onRemoteTrack(null); } };
            connections.push(conn); return conn;
        },
    });
    const configure = (own = 'own') => routes.configure(true, own, []);
    configure(); routes.peer('peer', capable);
    const control = (id, publisher, fields = {}) => routes.receive({ type: 'screen-signal', publisher, screenId: id,
        streamId: 'peer', targetStreamId: 'own', transport: 'trtc', ...fields });
    const tick = ms => { now += ms; routes.tick(); };
    return { routes, control, configure, connections, sent, changed, tick };
}

test('labels each desktop independently with its measured transport including preview and old peers', () => {
    const h = fixture(true), { routes } = h;
    const measure = (p, cloud = () => null, snapshot = () => null) => JSON.parse(JSON.stringify(routes.bandwidth(p, cloud, snapshot)));
    assert.deepEqual(measure('student'), { mode: 'off' });
    routes.peer('peer', true, true);
    const teacher = routes.teacherAction('teacher', true);
    const student = routes.teacherAction('student', true, 'preview');
    routes.start('teacher', {}); routes.start('student', null);
    const [local, remote] = h.connections;
    local.bandwidth = () => 811; remote.bandwidth = () => undefined;
    local.confirmFrame(); remote.confirmFrame();
    assert.deepEqual(measure('teacher'), { mode: 'detail', kbps: 811 });
    assert.deepEqual(measure('student'), { mode: 'preview' });
    remote.bandwidth = () => 0; assert.deepEqual(measure('student'), { mode: 'preview', kbps: 0 });
    h.control(student, 'student', { type: 'screen-transport', transport: 'snapshot' });
    assert.deepEqual(measure('student', () => 999, () => 18), { mode: 'snapshot', kbps: 18 });
    h.control(teacher, 'teacher', { type: 'screen-transport' });
    assert.deepEqual(measure('teacher', dir => dir === 'send' ? 380 : 430), { mode: 'trtc', kbps: 380 });
    routes.reset();
    assert.deepEqual(measure('student', dir => dir === 'receive' ? 407 : null), { mode: 'trtc', kbps: 407 });
    assert.deepEqual(measure('student', () => null, () => undefined), { mode: 'snapshot' });
});

test('desktop waits for peer capability without joining Tencent; a late positive capability cannot undo a selected fallback', () => {
    const h = fixture(undefined);
    const { routes } = h;
    const id = routes.teacherAction('teacher', true);
    routes.start('teacher', { kind: 'video' }); h.tick(2999);
    assert.equal(routes.wantsCloud('teacher'), false); assert.equal(h.connections.length, 0); assert.equal(h.sent.length, 0);
    routes.peer('peer', true); routes.start('teacher', { kind: 'video' });
    assert.equal(h.connections.length, 1); assert.equal(h.connections[0].peer, 'peer');
    h.tick(20000); assert.equal(h.sent.length, 0);
    assert.equal(routes.teacherAction('teacher', true), id);
    const r = fixture(undefined); const first = r.routes.teacherAction('teacher', true); r.routes.start('teacher', {});
    r.tick(3000);
    assert.equal(r.routes.wantsCloud('teacher'), true); assert.equal(r.sent[0].reason, 'unsupported');
    r.routes.peer('peer', true); r.routes.start('teacher', {}); assert.equal(r.connections.length, 0);
    r.control(first, 'teacher', { type: 'screen-transport' }); r.tick(3000); assert.equal(r.sent.length, 1);
    r.routes.teacherAction('teacher', false); const next = r.routes.teacherAction('teacher', true);
    assert.notEqual(next, first); assert.equal(r.routes.wantsCloud('teacher'), false);
});

test('early SDP cannot start a desktop viewer or capture before authorization, including after docking and peer replacement', () => {
    const h = fixture(true);
    h.control('future', 'student', { kind: 'offer', sdp: 'premature' });
    assert.equal(h.connections.length, 0);
    h.routes.teacherNotice('student', true, 'future');
    h.control('future', 'student', { kind: 'offer', sdp: 'held' });
    h.control('future', 'student', { kind: 'ice', streamId: 'replaced-peer' });
    h.control('future', 'student', { kind: 'ice', targetStreamId: 'replaced-own' });
    h.control('older', 'student', { kind: 'ice' });
    assert.equal(h.connections.length, 0);
    h.routes.start('student', null);
    const old = h.connections[0]; assert.deepEqual(old.received.map(m => m.sdp), ['held']);
    h.routes.teacherNotice('student', false);
    assert.ok(old.closed);
    h.routes.teacherNotice('student', true, 'next'); h.routes.start('student', null);
    const next = h.connections[1];
    old.opts.onReady(); old.opts.onFallback('transport-failed');
    h.control('future', 'student', { type: 'screen-transport' });
    assert.equal(h.routes.ready('student'), false); assert.equal(h.routes.wantsCloud('student'), false); assert.equal(h.sent.length, 0);
    h.routes.peer('other', true);
    assert.ok(next.closed); assert.equal(h.routes.ready('student'), false);
    h.configure('own-new'); h.control('next', 'student', { kind: 'ice' });
    assert.equal(h.connections.length, 2);
});

test('Tencent screen fallback is acknowledged per direction while the other screen and classroom AV can continue independently', () => {
    const h = fixture(true);
    const teacher = h.routes.teacherAction('teacher', true); const student = h.routes.teacherAction('student', true);
    h.routes.start('teacher', {}); h.routes.start('student', null);
    const [out, incoming] = h.connections;
    incoming.opts.onReady(); out.opts.onReady();
    incoming.opts.onFallback('video-loss', { lossPct: 19 });
    h.tick(500); assert.equal(h.sent.length, 1);
    h.tick(1500); assert.equal(h.sent.length, 2);
    h.control(student, 'teacher', { type: 'screen-transport' }); // wrong direction
    h.control(teacher, 'student', { type: 'screen-transport' }); // wrong grant
    assert.ok(!out.closed && !incoming.closed);
    h.control(student, 'student', { type: 'screen-transport' });
    assert.ok(incoming.closed && !out.closed);
    assert.ok(h.routes.wantsCloud('student') && !h.routes.wantsCloud('teacher') && h.routes.ready('teacher'));
    h.control(student, 'student', { type: 'screen-transport' }); h.tick(5000);
    assert.equal(h.sent.length, 2);
    h.routes.protectAudio(); assert.equal(out.pressure, true); h.tick(10001); assert.equal(out.pressure, false);
});

test('preview requires both clients to support it and stays on snapshots without spending a Tencent grant', () => {
    const h = fixture(true), { routes } = h;
    assert.equal(routes.teacherAction('student', true, 'preview'), undefined);
    routes.start('student', null); h.tick(20000);
    assert.equal(routes.wantsCloud('student'), false); assert.equal(routes.wantsPreview('student'), false);
    assert.equal(h.connections.length, 0); assert.equal(h.sent.length, 0);
    routes.peer('peer', true, true);
    const id = routes.teacherAction('student', true, 'preview'); assert.ok(id);
    routes.start('student', null); const preview = h.connections[0];
    assert.equal(preview.opts.profile, 'preview'); assert.equal(routes.wantsPreview('student'), true);
    h.control(id, 'student', { type: 'screen-transport', transport: 'trtc' });
    assert.equal(preview.closed, undefined); assert.equal(routes.wantsCloud('student'), false);
    preview.opts.onReady(); assert.equal(routes.ready('student'), true);
    preview.opts.onFallback('transport-failed'); assert.equal(preview.closed, true);
    assert.equal(routes.wantsPreview('student'), false); assert.equal(routes.wantsCloud('student'), false);
    assert.equal(routes.ready('student'), false); assert.equal(h.sent.length, 1);
    h.tick(1600); assert.equal(h.sent.length, 2);
    h.control(id, 'student', { type: 'screen-transport', transport: 'snapshot' }); h.tick(4000);
    assert.equal(h.sent.length, 2);
    routes.start('student', null); assert.equal(h.connections.length, 1);
    assert.equal(routes.teacherAction('student', true, 'preview'), id);
});

test('expanding and docking use fresh student grants; stale packets cannot replace the new route', () => {
    const h = fixture(true), { routes } = h;
    routes.peer('peer', true, true);
    const preview = routes.teacherAction('student', true, 'preview');
    routes.start('student', null);
    const detail = routes.teacherAction('student', true, 'detail');
    assert.ok(h.connections[0].closed); assert.notEqual(preview, detail);
    routes.start('student', null); const hd = h.connections[1];
    h.control(preview, 'student', { type: 'screen-transport', transport: 'snapshot' });
    assert.equal(hd.opts.profile, 'detail'); assert.equal(hd.closed, undefined);
    const docked = routes.teacherAction('student', true, 'preview');
    assert.ok(hd.closed); assert.notEqual(detail, docked); assert.notEqual(preview, docked);
    routes.start('student', null);
    const restored = h.connections[2];
    h.control(detail, 'student', { type: 'screen-transport' });
    assert.equal(restored.closed, undefined); assert.equal(restored.opts.profile, 'preview');
    h.control(docked, 'student', { type: 'screen-transport', transport: 'snapshot' });
    assert.equal(restored.closed, true); assert.equal(routes.wantsCloud('student'), false);
});

test('a legacy classroom restores Tencent detail after a snapshot-only preview', () => {
    const { routes } = fixture(false);
    routes.configure(false, '', []); routes.peer('legacy');
    assert.equal(routes.teacherAction('student', true, 'preview'), undefined);
    assert.equal(routes.wantsCloud('student'), false);
    assert.equal(routes.teacherAction('student', true, 'detail'), undefined);
    assert.equal(routes.wantsCloud('student'), true);
    routes.teacherAction('student', true, 'preview'); assert.equal(routes.wantsCloud('student'), false);
});
