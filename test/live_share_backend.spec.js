const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { before, beforeEach, after, describe, it } = require('node:test');
const { transformSync } = require('esbuild');
const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '..');
function load(file, dependencies = {}, globals = {}) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, file), 'utf8'), {
        loader: 'ts', format: 'cjs', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code, { module, exports: module.exports, Buffer, URL, Date, process, console,
        require: (name) => dependencies[name] ?? require(name), ...globals });
    return module.exports;
}
const protocol = load('packages/hydrooj/src/lib/live_share.ts');
const boardProtocol = load('packages/hydrooj/src/lib/share_board.ts', { './live_share': protocol, './lesson': load('packages/hydrooj/src/lib/lesson.ts') });
const desktopTrtc = load('packages/hydrooj/src/lib/lesson_trtc.ts', { './lesson': load('packages/hydrooj/src/lib/lesson.ts') });
const testTrtcConfig = { provider: 'trtc', sdkAppId: 12345, secretKey: 'isolated-test-key' };
const broadcastProtocol = load('packages/hydrooj/src/lib/teacher_broadcast.ts', { './live_share': protocol });
const { Router } = load('framework/framework/router.ts');
const errorCode = (code) => (error) => error.code === code;
const PERM = { PERM_VIEW: 1n, PERM_EDIT_DOMAIN: 2n, PERM_ALL: 3n };
const PRIV = { PRIV_USER_PROFILE: 2, PRIV_EDIT_SYSTEM: 1, PRIV_JUDGE: 4 };
let server; let client; let database; let model; let broadcasts; let switches; let handlers; let handlerDependencies; let busListeners; let busEvents; let logins;
let memberships; let accounts; let workspaceStudents; let workspaceMembers;
const rooms = [
    { _id: 'class-a', workspaceId: 'a', domainType: 'oj' },
    { _id: 'class-b', workspaceId: 'a', domainType: 'oj' },
    { _id: 'other', workspaceId: 'b', domainType: 'oj' },
    { _id: 'scratch', workspaceId: 'a', domainType: 'scratch' },
    { _id: 'system', workspaceId: 'tang', domainType: 'oj' },
];
const ws = {
    LEGACY_WORKSPACE_ID: 'tang', isEnabled: () => true, isLegacyOwner: () => false, isPlatformAdmin: (uid) => uid === 99,
    resolveDomainWorkspaceId: (domain) => domain.workspaceId || 'tang',
    get: async (id) => ({ _id: id, status: id === 'disabled' ? 'disabled' : 'active' }),
    getDomains: async (id) => rooms.filter((room) => room.workspaceId === id),
    getMember: async (id, uid) => workspaceMembers.findOne({ workspaceId: id, uid, status: 'active' }),
    getMembers: async (id) => workspaceMembers.find({ workspaceId: id, status: 'active' }).toArray(),
    getAssignedWorkspaceIds: async (uid) => [...new Set([
        ...await workspaceMembers.distinct('workspaceId', { uid, status: 'active' }),
        ...await workspaceStudents.distinct('workspaceId', { uid, status: 'active' }),
    ])],
};
before(async () => {
    server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(server.getUri());
    database = client.db('live_share');
    memberships = database.collection('domain.user'); accounts = database.collection('user');
    workspaceStudents = database.collection('workspace.student'); workspaceMembers = database.collection('workspace.member');
    ws.collStudent = workspaceStudents;
    ws.collMember = workspaceMembers;
    ws.coll = database.collection('workspace');
    await ws.coll.insertMany(['a', 'b'].map(_id => ({ _id, status: 'active' })));
    const db = { collection: (name) => database.collection(name), ensureIndexes: (coll, ...indexes) => coll.createIndexes(indexes) };
    model = load('packages/hydrooj/src/model/live_share.ts', {
        '../lib/live_share': protocol, '../service/db': db, './builtin': { PERM, PRIV, BUILTIN_ROLES: { default: 1n, teacher: 3n } },
        './workspace': ws, './user': { coll: accounts },
        './domain': { collUser: memberships, get: async (id) => rooms.find((room) => room._id === id),
            getDomainUser: async (domainId, account) => {
                const member = await memberships.findOne({ domainId, uid: account._id });
                return { ...member, perm: member?.role === 'teacher' ? 3n : member?.join ? 1n : 0n };
            } },
    });
    await model.apply();
    broadcasts = load('packages/hydrooj/src/model/teacher_broadcast.ts', {
        '../lib/live_share': protocol, '../lib/teacher_broadcast': broadcastProtocol,
        '../service/db': db, './live_share': model,
    });
    await broadcasts.apply();
    switches = load('packages/hydrooj/src/model/live_share_switch.ts', {
        '../lib/live_share': protocol, './live_share': model, './teacher_broadcast': broadcasts,
    });
    const board = load('packages/hydrooj/src/model/share_board.ts', { './live_share': model, '../lib/live_share': protocol });
    handlerDependencies = {
        '../model/domain': { collUser: memberships },
        '../lib/share_board': boardProtocol, '../model/share_board': board,
        '../lib/live_share': protocol, '../model/live_share': model, '../model/workspace': ws, '../model/builtin': { PERM, PRIV },
        '../lib/teacher_broadcast': broadcastProtocol, '../model/teacher_broadcast': broadcasts,
        '../model/live_share_switch': switches,
        '../lib/lesson_trtc': { ...desktopTrtc, readLessonMediaConfig: () => testTrtcConfig },
        '../model/token': { TYPE_SESSION: 0, get: async (id) => logins.get(id) },
        '../service/bus': { parallel: async (name, event) => {
            busEvents.push(event);
            await Promise.all(busListeners.map((listener) => listener.onShareEvent(event)));
        } },
        '../service/server': { Handler: class {}, ConnectionHandler: class {}, subscribe: () => () => {} },
    };
    handlers = load('packages/hydrooj/src/handler/live_share.ts', handlerDependencies);
});
beforeEach(async () => {
    busListeners = []; busEvents = [];
    logins = new Map([2, 3, 10, 11, 12, 99].map((uid) => [`login-${uid}`, { uid, scope: '3', expireAt: new Date(Date.now() + 60000) }]));
    await Promise.all(['live.share.presence', 'live.share.session', 'live.share.grant', 'live.share.occupancy', 'live.broadcast.room',
        'live.share.board', 'live.share.board.viewport', 'domain.user', 'user', 'workspace.student', 'workspace.member']
        .map((name) => database.collection(name).deleteMany({})));
    await accounts.insertMany([2, 3, 10, 11, 12, 99].map((_id) => ({ _id, priv: 2, uname: `user-${_id}` })));
    await workspaceMembers.insertMany([
        { workspaceId: 'a', uid: 2, role: 'teacher', status: 'active' },
        { workspaceId: 'a', uid: 3, role: 'teacher', status: 'active' },
    ]);
    await workspaceStudents.insertMany([10, 11].map((uid) => ({ workspaceId: 'a', uid, status: 'active' })).concat(
        { workspaceId: 'b', uid: 12, status: 'active' }));
    await memberships.insertMany([2, 3, 10, 11].flatMap((uid) => ['class-a', 'class-b'].map((domainId) => ({
        uid, domainId, role: uid < 10 ? 'teacher' : 'default', join: true,
    }))).concat({ uid: 12, domainId: 'other', role: 'default', join: true }));
});
after(async () => { await client?.close(); await server?.stop(); });

async function peer(uid, options = {}) {
    return model.connectPresence({ uid, tabId: `tab-${uid}-testing`, pageId: `page-${uid}-testing`, connectionId: `conn-${uid}-testing`,
        deviceId: `device-${uid}-testing`,
        domainId: 'class-a', workspaceId: 'a', url: '/d/class-a/p/1000', title: '题目', visible: true, canTeach: uid < 10,
        serverId: 'same-server', ...options });
}
function connection(uid, domainId = 'class-a') {
    const sent = []; const closed = [];
    const instance = Object.assign(new handlers.LiveShareConnectionHandler(), {
        user: { _id: uid }, domain: rooms.find((room) => room._id === domainId), session: { _id: `login-${uid}` },
        request: { host: 'school.test', headers: { origin: 'https://school.test' } },
        ctx: { setTimeout() {}, interval() {} }, conn: { bufferedAmount: 0 },
        checkPriv() {}, limitRate: async () => {}, send: (data) => sent.push(data), close: (code, reason) => closed.push({ code, reason }),
    });
    busListeners.push(instance);
    return { instance, sent, closed };
}
async function hello(f, uid, overrides = {}) {
    const url = `/d/${f.instance.domain._id}/p/1000`;
    const pageGrant = await model.issuePageGrant(uid, f.instance.domain._id, url);
    await f.instance.prepare();
    await f.instance.message({ type: 'hello', tabId: `tab-${uid}-testing`, pageId: `page-${uid}-testing`, pageGrant, url,
        title: '题目', visible: true, deviceId: `device-${uid}-testing`, ...overrides });
}
// Wait for the actual delivery queues, not a fixed delay that flakes under browser-test load.
const settle = async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
        const deliveries = busListeners.map((listener) => listener.outgoing);
        await Promise.all(deliveries);
        if (busListeners.every((listener, index) => listener.outgoing === deliveries[index])) return;
    }
    assert.fail('Live-share delivery queues did not settle');
};

it('mirrors legacy learner code read-only and allows editing only the upgraded learner model in the same room', async () => {
    const teacher = connection(2); const student = connection(10);
    await hello(teacher, 2); await hello(student, 10);
    await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
    const { sessionId, pageId } = teacher.sent.find((message) => message.type === 'started');
    const relay = async (from, data) => {
        await from.instance.message({ type: 'relay', sessionId, pageId, kind: 'editor', data: { ...data, pageId } });
        await settle();
    };
    const editorId = 'legacy-editor';
    await relay(student, { type: 'edit:init', editorId, state: 'YQ==', readOnly: false });
    assert.equal(teacher.sent.at(-1).data.readOnly, true);
    await relay(student, { type: 'edit:layout', editorId, readOnly: false });
    assert.equal(teacher.sent.at(-1).data.readOnly, true);
    const update = { type: 'edit:update', editorId, opId: 'teacher-operation', update: 'YQ==' };
    const before = student.sent.length;
    await relay(teacher, update); await relay(teacher, { ...update, studentVersion: 0 });
    assert.equal(teacher.sent.at(-1).code, 'EDITOR_NOT_READY');
    assert.equal(student.sent.length, before, 'neither an old nor a new teacher may overwrite a legacy model');
    await relay(teacher, { ...update, document: 'annotations' });
    assert.equal(student.sent.at(-1).data.document, 'annotations');
    await relay(student, { ...update, opId: 'learner-own-edit' });
    assert.equal(teacher.sent.at(-1).data.opId, 'learner-own-edit');
    await relay(student, { type: 'edit:init', editorId: 'upgraded', state: 'YQ==', studentVersion: 0, readOnly: false });
    assert.equal(teacher.sent.at(-1).data.readOnly, false);
    await relay(teacher, { ...update, studentVersion: 0, editorId: 'upgraded' });
    assert.equal(student.sent.at(-1).data.editorId, 'upgraded');
    await relay(student, { type: 'edit:remove', editorId: 'upgraded' });
    await relay(teacher, { ...update, studentVersion: 0, editorId: 'upgraded' });
    assert.equal(teacher.sent.at(-1).code, 'EDITOR_NOT_READY');
});

describe('retired read-only learner observation', () => {
    async function seedObservation(teacher, student) {
        const room = await model.startSession(teacher, student.uid, student.tabId, () => {});
        // Recreate the data and reservations left behind by a pre-upgrade process.
        await model.sessions.updateOne({ _id: room._id }, { $set: { mode: 'observe' } });
        return { ...room, mode: 'observe' };
    }

    it('rejects legacy observation requests without starting or relaying a session', async () => {
        for (const mode of ['observe', 'broadcast', 'admin', 1, null, {}]) {
            assert.throws(() => protocol.validateShareMessage({ type: 'start', studentUid: 10, mode }));
        }
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10); await settle();
        await teacher.instance.message({ type: 'start', studentUid: 10, mode: 'observe' }); await settle();
        assert.equal(teacher.sent.at(-1).type, 'error');
        assert.equal(await model.sessions.countDocuments({}), 0);
        assert.equal(await model.occupancy.countDocuments({}), 0);
        assert.equal(student.sent.some((message) => message.type === 'share-start'), false);

        // Both the original start packet and an explicit assistance packet still work.
        for (const fields of [{}, { mode: 'assist' }]) {
            await teacher.instance.message({ type: 'start', studentUid: 10, ...fields }); await settle();
            const started = teacher.sent.at(-1);
            assert.equal(started.type, 'started');
            assert.equal(student.sent.at(-1).sessionId, started.sessionId);
            const sync = { type: 'observe:sync', sessionId: started.sessionId, pageId: started.pageId };
            assert.throws(() => protocol.validateShareMessage(sync));
            const received = student.sent.length;
            await teacher.instance.message(sync); await settle();
            assert.equal(teacher.sent.at(-1).type, 'error');
            await student.instance.onShareEvent({ uid: 10, tabId: student.instance.peer.tabId, message: sync });
            assert.equal(student.sent.length, received);
            assert.equal((await model.sessions.findOne({ _id: started.sessionId })).active, true);
            await teacher.instance.message({ type: 'stop', sessionId: started.sessionId }); await settle();
        }
    });

    it('retires existing observation rooms and releases only their reservations at startup', async () => {
        const teacher = await peer(2); const student = await peer(10);
        const old = await seedObservation(teacher, student);
        const otherTeacher = await peer(3); const otherStudent = await peer(11);
        const normal = await model.startSession(otherTeacher, otherStudent.uid, otherStudent.tabId, () => {});
        await model.sessions.updateOne({ _id: normal._id }, { $unset: { mode: '' } }); // Pre-mode assistance.
        assert.equal(await model.occupancy.countDocuments({ roomId: old._id }), 2);
        const reloaded = load('packages/hydrooj/src/model/live_share.ts', {
            '../lib/live_share': protocol, '../service/db': { collection: (name) => database.collection(name),
                ensureIndexes: (collection, ...indexes) => collection.createIndexes(indexes) },
            './builtin': { PERM, PRIV }, './domain': { collUser: memberships }, './workspace': ws, './user': { coll: accounts },
        });
        await reloaded.apply();
        assert.equal(await model.sessions.countDocuments({ _id: old._id, active: true }), 0);
        assert.equal(await model.occupancy.countDocuments({ roomId: old._id }), 0);
        assert.equal(await model.sessions.countDocuments({ _id: normal._id, active: true }), 1);
        assert.equal(await model.occupancy.countDocuments({ roomId: normal._id }), 2);
        const fresh = await model.startSession(teacher, student.uid, student.tabId, () => {});
        assert.notEqual(fresh._id, old._id);
        assert.equal(fresh.mode || 'assist', 'assist');
    });

    it('never reattaches to a stored observation as assistance on reconnect or explicit start', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10); await settle();
        const old = await seedObservation(teacher.instance.peer, student.instance.peer);
        // Simulate a stale row appearing after startup during a mixed-version restart.
        await teacher.instance.cleanup();
        const recovered = connection(2); await hello(recovered, 2); await settle();
        assert.equal(recovered.sent.some((message) => message.type === 'started'), false);
        assert.equal(student.sent.some((message) => message.type === 'share-start'), false);
        const updates = [];
        for (const mode of ['assist', 'broadcast']) {
            await assert.rejects(switches.switchDirection(recovered.instance.peer,
                { sessionId: old._id, mode, requestId: 'retired-switch-' + mode }, (event) => updates.push(event)));
        }
        assert.equal(updates.length, 0);
        await recovered.instance.message({ type: 'start', studentUid: student.instance.peer.uid }); await settle();
        assert.equal(recovered.sent.some((message) => message.type === 'started' && message.sessionId === old._id), false);
        assert.equal(student.sent.some((message) => message.type === 'share-start' && message.sessionId === old._id), false);
        assert.equal(await model.sessions.countDocuments({ _id: old._id, mode: { $ne: 'observe' } }), 0);
    });
});

describe('teacher broadcast protocol and multi-learner isolation', () => {
    const stroke = { strokeId: 'learner-stroke-testing', phase: 'start', sequence: 0, points: [[40, 80]] };
    const draw = (sessionId, pageId, drawing = stroke) => ({ type: 'broadcast:relay', sessionId, pageId, kind: 'drawing', data: drawing });
    async function lesson() {
        const teacher = connection(2); const first = connection(10); const second = connection(11); const outsider = connection(12, 'other');
        for (const [item, uid] of [[teacher, 2], [first, 10], [second, 11], [outsider, 12]]) await hello(item, uid);
        await teacher.instance.message({ type: 'broadcast:start', studentUids: [10, 11] });
        await settle();
        const started = teacher.sent.find((m) => m.type === 'broadcast:started');
        assert.ok(started, JSON.stringify(teacher.sent));
        return { teacher, first, second, outsider, started };
    }
    it('clears student pens for every participant and fences delayed strokes after reopening', async () => {
        const { teacher, first, second, outsider, started } = await lesson();
        const { sessionId, pageId } = started;
        const toggle = (viewerPenVersion) => ({ type: 'broadcast:viewer-pen', sessionId, viewerPenVersion });
        const countInk = (peer) => peer.sent.filter((m) => m.type === 'broadcast:relay' && m.kind === 'drawing').length;
        const ink = draw(sessionId, pageId);
        assert.equal(started.viewerPenVersion, 0);
        await first.instance.message(ink); await settle();
        assert.equal(countInk(teacher), 1); assert.equal(countInk(second), 1);
        await first.instance.message(toggle(0));
        assert.ok(first.sent.some((m) => m.code === 'FORBIDDEN'));
        await teacher.instance.message(toggle(0)); await settle();
        for (const peer of [teacher, first, second]) {
            assert.equal(peer.sent.filter((m) => m.type === 'broadcast:viewer-pen').at(-1).viewerPenVersion, 1);
        }
        assert.equal(outsider.sent.some((m) => m.type === 'broadcast:viewer-pen'), false);
        await teacher.instance.message(toggle(0)); await settle();
        assert.equal((await broadcasts.rooms.findOne({ _id: sessionId })).viewerPenVersion, 1);
        await second.instance.message({ ...ink, viewerPenVersion: 1 });
        await first.instance.message(ink); await settle();
        assert.equal(countInk(teacher), 1); assert.equal(countInk(second), 1);
        await teacher.instance.message(ink); await settle();
        assert.equal(countInk(second), 2);
        await teacher.instance.message(toggle(1)); await settle();
        await second.instance.message(ink); await settle();
        assert.equal(countInk(teacher), 1);
        await second.instance.message({ ...ink, viewerPenVersion: 2 }); await settle();
        assert.equal(countInk(teacher), 2);
        assert.equal(teacher.sent.filter((m) => m.kind === 'drawing').at(-1).viewerPenVersion, 2);
    });
    it('preserves same-read bursts of 24 and 40 small frames while authorization is waiting', async () => {
        const { teacher, first, second, started } = await lesson();
        const processMessage = teacher.instance.processMessage.bind(teacher.instance);
        for (const count of [24, 40]) {
            let release; const held = new Promise((resolve) => { release = resolve; });
            teacher.instance.processMessage = async (payload) => { await held; return processMessage(payload); };
            const sentBefore = first.sent.length;
            const tasks = Array.from({ length: count }, (_, index) => teacher.instance.message({
                type: 'broadcast:relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'editor',
                data: { type: 'edit:init', pageId: started.pageId, editorId: `burst-editor-${count}-${index}`, state: 'YQ==' },
            }));
            assert.equal(teacher.instance.pending, count);
            assert.ok(teacher.instance.pendingBytes > 0 && teacher.instance.pendingBytes < 32 * 1024);
            assert.equal(teacher.sent.some((message) => message.code === 'BACKPRESSURE'), false);
            release(); await Promise.all(tasks); await settle();
            const editors = first.sent.slice(sentBefore).filter((message) => message.kind === 'editor').map((message) => message.data.editorId);
            assert.deepEqual(editors, Array.from({ length: count }, (_, index) => `burst-editor-${count}-${index}`));
            assert.equal(second.sent.filter((message) => message.data?.editorId?.startsWith(`burst-editor-${count}-`)).length, count);
            assert.equal(teacher.instance.pending, 0); assert.equal(teacher.instance.pendingBytes, 0);
        }
        teacher.instance.processMessage = processMessage;
    });
    it('rejects oversized pending-byte bursts and releases the full budget after processing', async () => {
        const teacher = connection(2); let release;
        const held = new Promise((resolve) => { release = resolve; });
        teacher.instance.processMessage = () => held;
        const packet = { type: 'broadcast:relay', sessionId: 'session-testing', pageId: 'page-testing', kind: 'mirror',
            data: { type: 'rrweb-chunk', id: 'byte-budget-test', sequence: 1, index: 0, total: 9, chunk: 'x'.repeat(128 * 1024) } };
        const tasks = Array.from({ length: 9 }, (_, index) => teacher.instance.message({ ...packet, data: { ...packet.data, index } }));
        assert.equal(teacher.instance.pending, 7);
        assert.ok(teacher.instance.pendingBytes <= 1024 * 1024);
        assert.equal(teacher.sent.filter((message) => message.code === 'BACKPRESSURE').length, 2);
        release(); await Promise.all(tasks);
        assert.equal(teacher.instance.pending, 0); assert.equal(teacher.instance.pendingBytes, 0);
        await teacher.instance.message(packet);
        assert.equal(teacher.sent.filter((message) => message.code === 'BACKPRESSURE').length, 2);
    });
    it('releases pending-byte accounting after a rejected relay and connection cleanup', async () => {
        const { teacher, started } = await lesson();
        await teacher.instance.message({ type: 'broadcast:relay', sessionId: started.sessionId, pageId: started.pageId,
            kind: 'mirror', data: { type: 'invalid-mirror' } });
        assert.ok(teacher.sent.some((message) => message.code === 'INVALID_RELAY'));
        assert.equal(teacher.instance.pending, 0); assert.equal(teacher.instance.pendingBytes, 0);
        let release; const held = new Promise((resolve) => { release = resolve; });
        teacher.instance.processMessage = () => held;
        const tasks = Array.from({ length: 24 }, () => teacher.instance.message({ type: 'broadcast:relay',
            sessionId: started.sessionId, pageId: started.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence: 1, event: { type: 4, data: {} } } }));
        await teacher.instance.cleanup(); release(); await Promise.all(tasks);
        assert.equal(teacher.instance.pending, 0); assert.equal(teacher.instance.pendingBytes, 0);
        await teacher.instance.message({ type: 'pulse', visible: true });
        assert.equal(teacher.instance.pendingBytes, 0, 'closed connections must not reserve a new budget');
    });
    it('relays each source snapshot chunk once and fans out only to selected viewer tabs', async () => {
        const { teacher, first, second, outsider, started } = await lesson();
        const before = busEvents.length;
        const packet = { type: 'broadcast:relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'mirror',
            data: { type: 'rrweb-chunk', id: 'snapshot-multicast', sequence: 1, index: 0, total: 1, chunk: 'x'.repeat(128 * 1024) } };
        await teacher.instance.message(packet); await settle();
        const relayed = busEvents.slice(before).filter((event) => event.message.type === 'broadcast:relay');
        assert.equal(relayed.length, 1, 'one source chunk must consume one shared IPC payload');
        assert.deepEqual(Array.from(relayed[0].recipients, (target) => target.uid), [10, 11]);
        for (const viewer of [first, second]) assert.ok(viewer.sent.some((message) => message.data?.id === 'snapshot-multicast'));
        assert.equal(outsider.sent.some((message) => message.data?.id === 'snapshot-multicast'), false);
        assert.equal(teacher.sent.some((message) => message.data?.id === 'snapshot-multicast'), false);
        const wrongTab = connection(10); wrongTab.instance.peer = { ...first.instance.peer, tabId: 'unselected-tab-testing' };
        await wrongTab.instance.onShareEvent(relayed[0]); assert.equal(wrongTab.sent.length, 0);
    });
    it('keeps a thirty-viewer snapshot burst inside the bounded cluster IPC budget', () => {
        const sent = []; const callbacks = [];
        const clustered = load('packages/hydrooj/src/handler/live_share.ts', handlerDependencies, { process: {
            env: { exec_mode: 'cluster_mode' }, connected: true,
            send(message, callback) { sent.push(message); callbacks.push(callback); },
        } });
        const event = { uid: 0, tabId: '', recipients: Array.from({ length: 30 }, (_, i) => ({ uid: 10 + i, tabId: `student-tab-${i}` })),
            message: { type: 'broadcast:relay', sessionId: 'session-testing', pageId: 'page-testing', kind: 'mirror',
                data: { type: 'rrweb-chunk', id: 'large-snapshot', sequence: 1, index: 0, total: 20, chunk: 'x'.repeat(128 * 1024) } } };
        assert.doesNotThrow(() => { for (let i = 0; i < 20; i++) clustered.emitLiveShare({ ...event,
            message: { ...event.message, data: { ...event.message.data, index: i } } }); });
        assert.equal(sent.length, 20);
        assert.ok(sent.reduce((sum, item) => sum + Buffer.byteLength(item.data.payload), 0) < 4 * 1024 * 1024);
        callbacks.forEach((callback) => callback());
    });
    it('rejects executable learner data, persistent notes, unknown fields and oversized audiences', () => {
        broadcastProtocol.validateBroadcastMessage({ type: 'broadcast:start', studentUids: [10, 11] });
        for (const uids of [[], [10, 10], [1], Array.from({ length: 31 }, (_, i) => i + 10)]) {
            assert.throws(() => broadcastProtocol.validateBroadcastMessage({ type: 'broadcast:start', studentUids: uids }));
        }
        assert.throws(() => broadcastProtocol.validateBroadcastMessage({ type: 'broadcast:stop', sessionId: 'session-testing', url: '/manage' }));
        broadcastProtocol.validateBroadcastRelay(false, 'drawing', stroke, 'page-testing');
        for (const extra of [{ role: 'teacher' }, { color: '#9272e5' }]) {
            assert.throws(() => broadcastProtocol.validateBroadcastRelay(false, 'drawing', { ...stroke, ...extra }, 'page-testing'));
        }
        assert.throws(() => broadcastProtocol.validateBroadcastMessage({ ...draw('session-testing', 'page-testing'), senderUid: 2 }));
        for (const kind of ['editor', 'mirror', 'annotation', 'command']) {
            assert.throws(() => broadcastProtocol.validateBroadcastRelay(false, kind, stroke, 'page-testing'), errorCode('FORBIDDEN'));
        }
        for (const phase of ['note', 'delete']) {
            assert.throws(() => broadcastProtocol.validateBroadcastRelay(false, 'drawing', { ...stroke, phase, points: [] }, 'page-testing'), errorCode('FORBIDDEN'));
        }
        assert.notEqual(broadcastProtocol.broadcastDrawing(2, stroke).strokeId, broadcastProtocol.broadcastDrawing(10, stroke).strokeId);
        assert.ok(protocol.shareId(broadcastProtocol.broadcastDrawing(10, { ...stroke, strokeId: 'x'.repeat(96) }).strokeId));
    });
    it('shares a granted teacher page with selected learners only and accepts temporary learner ink only', async () => {
        const { teacher, first, second, outsider, started } = await lesson();
        assert.ok(first.sent.some((m) => m.type === 'broadcast:view'));
        assert.ok(second.sent.some((m) => m.type === 'broadcast:view'));
        assert.equal(outsider.sent.some((m) => m.type.startsWith('broadcast:')), false);
        const mirror = { type: 'broadcast:relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence: 0, event: { type: 4, timestamp: Date.now(), data: { width: 1440, height: 900 } } } };
        await teacher.instance.message(mirror); await settle();
        for (const viewer of [first, second]) assert.ok(viewer.sent.some((m) => m.type === 'broadcast:relay' && m.kind === 'mirror'));
        const before = teacher.sent.length;
        await first.instance.message(draw(started.sessionId, started.pageId)); await settle();
        assert.ok(teacher.sent.slice(before).some((m) => m.type === 'broadcast:relay' && m.senderUid === 10 && m.data.strokeId.startsWith('broadcast-10-')));
        assert.ok(second.sent.some((m) => m.type === 'broadcast:relay' && m.senderUid === 10));
        assert.equal(first.sent.some((m) => m.type === 'broadcast:relay' && m.senderUid === 10), false);
        assert.equal(outsider.sent.some((m) => m.type === 'broadcast:relay'), false);
        for (const packet of [{ ...mirror, kind: 'editor', data: { type: 'edit:update' } },
            draw(started.sessionId, started.pageId, { ...stroke, phase: 'note', points: [] }),
            { type: 'broadcast:stop', sessionId: started.sessionId }]) await first.instance.message(packet);
        assert.ok(first.sent.filter((m) => m.type === 'broadcast:error' && m.code === 'FORBIDDEN').length >= 3);
        await outsider.instance.message(draw(started.sessionId, started.pageId));
        assert.ok(outsider.sent.some((m) => m.type === 'broadcast:error' && m.code === 'ENDED'));
    });
    it('requires the teacher page grant and refuses a foreign workspace audience', async () => {
        const teacher = connection(2); await hello(teacher, 2, { pageGrant: 'not-a-grant' });
        await hello(connection(10), 10);
        await teacher.instance.message({ type: 'broadcast:start', studentUids: [10] });
        assert.ok(teacher.sent.some((m) => m.type === 'broadcast:error' && m.code === 'UNSUPPORTED_PAGE'));
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
        const valid = connection(3); await hello(valid, 3); await hello(connection(12, 'other'), 12);
        await valid.instance.message({ type: 'broadcast:start', studentUids: [12] });
        assert.ok(valid.sent.some((m) => m.type === 'broadcast:error'));
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
    });
    it('keeps all audience membership atomic when assistance and broadcasting start concurrently', async () => {
        const teacher = await peer(2); const other = await peer(3); await peer(10); await peer(11);
        const outcomes = await Promise.allSettled([
            broadcasts.start(teacher, [10, 11], () => {}), model.startSession(other, 10, undefined, () => {}),
        ]);
        assert.equal(outcomes.filter((v) => v.status === 'fulfilled').length, 1);
        assert.equal(outcomes.find((v) => v.status === 'rejected').reason.code, 'BUSY');
        const occupied = await model.occupancy.findOne({ _id: 10 });
        const activeRooms = await broadcasts.rooms.find({ active: true }).toArray();
        const activeAssistance = await model.sessions.find({ active: true }).toArray();
        assert.equal(activeRooms.length + activeAssistance.length, 1);
        assert.equal(occupied.roomId, activeRooms[0]?._id || activeAssistance[0]._id);
        for (const room of activeRooms) await broadcasts.end(room, 'done', () => {});
        for (const room of activeAssistance) await model.endSession(room, 'done', () => {});
        assert.equal(await model.occupancy.countDocuments({}), 0);
    });
    it('follows the teacher page and selected learner browser, rejecting stale pages and unrelated devices', async () => {
        const { teacher, first, started } = await lesson();
        await teacher.instance.cleanup();
        const refreshedTeacher = connection(2);
        await hello(refreshedTeacher, 2, { pageId: 'teacher-new-page-testing' }); await settle();
        const room = await broadcasts.rooms.findOne({ _id: started.sessionId });
        assert.equal(room.pageId, 'teacher-new-page-testing');
        await first.instance.message(draw(started.sessionId, started.pageId));
        assert.ok(first.sent.some((m) => m.type === 'broadcast:error' && m.code === 'STALE_PAGE'));
        const unrelated = await peer(10, { tabId: 'other-device-tab', deviceId: 'other-device-id' });
        assert.equal(await broadcasts.follow(unrelated, () => {}), null);
        const newTab = await peer(10, { tabId: 'selected-browser-new-tab', serverId: refreshedTeacher.instance.peer.serverId });
        await broadcasts.follow(newTab, () => {}, undefined, true);
        const moved = await broadcasts.rooms.findOne({ _id: started.sessionId });
        assert.equal(moved.viewers.find((v) => v.uid === 10).tabId, newTab.tabId);
        assert.equal(broadcasts.role(moved, first.instance.peer), null);
    });
    it('keeps the teacher view in the focused learner window across visible heartbeats and background reconnections', async () => {
        const teacher = connection(2); const learner = connection(10); const background = connection(10);
        const otherTab = 'second-learner-window'; const currentTab = 'tab-10-testing';
        await hello(teacher, 2, { activate: true }); await hello(learner, 10, { activate: true });
        await hello(background, 10, { tabId: otherTab, activate: false });
        await teacher.instance.message({ type: 'broadcast:start', studentUids: [10] }); await settle();
        const room = await broadcasts.rooms.findOne({ teacherUid: 2, active: true });
        const owner = async () => (await broadcasts.rooms.findOne({ _id: room._id })).viewers[0].tabId;
        assert.equal(await owner(), currentTab, 'select the focused learner even when another visible window checked in later');

        await background.instance.cleanup();
        const replacement = connection(10);
        await hello(replacement, 10, { tabId: otherTab, activate: false }); await settle();
        for (const pulse of [ { activate: false }, {} ]) {
            await replacement.instance.message({ type: 'pulse', visible: true, ...pulse }); await settle();
            assert.equal(await owner(), currentTab, 'a background or legacy heartbeat cannot take over a visible owner');
        }
        assert.equal(learner.sent.some((m) => m.type === 'broadcast:ended'), false);
        await replacement.instance.message({ type: 'pulse', visible: true, activate: true }); await settle();
        assert.equal(await owner(), otherTab);
        assert.equal(learner.sent.filter((m) => m.type === 'broadcast:ended' && m.followed).length, 1);
        await learner.instance.message({ type: 'pulse', visible: true, activate: false }); await settle();
        assert.equal(await owner(), otherTab);
        await learner.instance.message({ type: 'pulse', visible: true, activate: true }); await settle();
        assert.equal(await owner(), currentTab);
        const followed = learner.sent.find((m) => m.type === 'broadcast:ended' && m.followed);
        await learner.instance.onShareEvent({ uid: 10, tabId: currentTab, message: followed });
        assert.equal(learner.sent.filter((m) => m.type === 'broadcast:ended').length, 1, 'a late handoff cannot tear down the resumed window');
    });
    it('keeps one broadcast while the teacher opens a new tab and returns, without following private pages or another device', async () => {
        const teacher = await peer(2);
        await peer(10);
        const messages = []; const emit = (event) => messages.push(event);
        const room = await broadcasts.start(teacher, [10], emit);
        await model.pulsePresence(teacher, false);
        const next = await peer(2, { tabId: 'teacher-topic-new-tab', pageId: 'teacher-topic-new-page', url: '/d/class-a/p/1001' });
        const moved = await broadcasts.follow(next, emit);
        assert.equal(moved._id, room._id);
        assert.equal(moved.teacherTabId, next.tabId);
        assert(messages.some((event) => event.tabId === teacher.tabId && event.message.type === 'broadcast:ended' && event.message.followed));
        const otherDevice = await peer(2, { tabId: 'other-teacher-device-tab', deviceId: 'another-teacher-device' });
        assert.equal(await broadcasts.follow(otherDevice, emit), null);
        const privateTab = await peer(2, { tabId: 'private-teacher-tab', url: '' });
        assert.equal(await broadcasts.follow(privateTab, emit), null);
        await model.pulsePresence(next, false);
        await model.pulsePresence(teacher, true);
        const returned = await broadcasts.follow(teacher, emit);
        assert.equal(returned._id, room._id);
        assert.equal(returned.pageId, teacher.pageId);
        assert.deepEqual(returned.studentUids, [10]);
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 1);
    });
    it('accepts only bounded teacher reading focus, never viewer-controlled viewport commands', () => {
        const focus = { type: 'broadcast-focus', x: 100, y: 300, width: 500, height: 40 };
        broadcastProtocol.validateBroadcastRelay(true, 'mirror', focus, 'page-testing');
        assert.throws(() => broadcastProtocol.validateBroadcastRelay(false, 'mirror', focus, 'page-testing'), errorCode('FORBIDDEN'));
        for (const patch of [{ x: -1 }, { x: Infinity }, { y: '20' }, { width: 0 }, { height: 20000 }, { action: 'click' }]) {
            assert.throws(() => broadcastProtocol.validateBroadcastRelay(true, 'mirror', { ...focus, ...patch }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
    });
    it('revokes removed learner access without stopping other learners and ends cleanly for everyone', async () => {
        const { teacher, first, second, started } = await lesson();
        await workspaceStudents.updateOne({ workspaceId: 'a', uid: 10 }, { $set: { status: 'disabled' } });
        teacher.instance.lastBroadcastAuthorization = 0;
        await teacher.instance.checkBroadcast(); await settle();
        const room = await broadcasts.rooms.findOne({ _id: started.sessionId });
        assert.deepEqual([...room.studentUids], [11]);
        assert.ok(first.sent.some((m) => m.type === 'broadcast:ended'));
        assert.equal(await model.occupancy.findOne({ _id: 10 }), null);
        await teacher.instance.message({ type: 'broadcast:stop', sessionId: started.sessionId }); await settle();
        assert.ok(second.sent.some((m) => m.type === 'broadcast:ended'));
        assert.equal((await broadcasts.rooms.findOne({ _id: started.sessionId })).active, false);
        assert.equal(await model.occupancy.countDocuments({}), 0);
    });
    it('never resurrects participant locks when a stop races the refresh heartbeat', async () => {
        const teacher = await peer(2); await peer(10); await peer(11);
        const room = await broadcasts.start(teacher, [10, 11], () => {});
        const original = model.occupancy.updateOne.bind(model.occupancy);
        let ended = false;
        model.occupancy.updateOne = async (...args) => {
            const result = await original(...args);
            if (!ended) { ended = true; await broadcasts.end(room, 'teacher stop', () => {}); }
            return result;
        };
        try { assert.equal(await broadcasts.refresh(room, () => {}), null); }
        finally { model.occupancy.updateOne = original; }
        assert.equal(await model.occupancy.countDocuments({}), 0);
        assert.equal((await broadcasts.rooms.findOne({ _id: room._id })).active, false);
    });
    it('does not overwrite a newer learner tab with an earlier room snapshot', async () => {
        const teacher = await peer(2); await peer(10);
        const old = await broadcasts.start(teacher, [10], () => {});
        const moved = await peer(10, { tabId: 'learner-new-tab-testing' });
        await broadcasts.follow(moved, () => {}, undefined, true);
        const refreshed = await broadcasts.refresh(old, () => {});
        assert.equal(refreshed.viewers[0].tabId, moved.tabId);
        assert.equal((await broadcasts.rooms.findOne({ _id: old._id })).viewers[0].tabId, moved.tabId);
    });
    it('coalesces simultaneous viewer resync requests and ignores snapshots for old pages', async () => {
        const teacher = await peer(2); await peer(10); await peer(11);
        const room = await broadcasts.start(teacher, [10, 11], () => {});
        const sent = []; const now = Date.now();
        await Promise.all(Array.from({ length: 30 }, () => broadcasts.requestSnapshot(room, (event) => sent.push(event), now)));
        assert.equal(sent.length, 1);
        assert.equal(sent[0].uid, 2);
        await broadcasts.requestSnapshot(room, (event) => sent.push(event), now + 999);
        assert.equal(sent.length, 1);
        await broadcasts.requestSnapshot(room, (event) => sent.push(event), now + 1000);
        assert.equal(sent.length, 2);
        await broadcasts.rooms.updateOne({ _id: room._id }, { $set: { pageId: 'new-broadcast-page' } });
        await broadcasts.requestSnapshot(room, (event) => sent.push(event), now + 2000);
        assert.equal(sent.length, 2);
    });
    it('delivers a trailing snapshot for a late-ready viewer instead of losing its resync', async () => {
        const teacher = await peer(2); await peer(10);
        const room = await broadcasts.start(teacher, [10], () => {});
        const sent = [];
        await broadcasts.requestSnapshot(room, (event) => sent.push(event));
        await broadcasts.requestSnapshot(room, (event) => sent.push(event));
        assert.equal(sent.length, 1);
        await new Promise((resolve) => setTimeout(resolve, 1250));
        assert.equal(sent.length, 2);
        await broadcasts.end(room, 'done', () => {});
    });
    it('retries a coalesced snapshot if another request consumed its trailing rate-limit slot', async () => {
        const timers = [];
        const retrying = load('packages/hydrooj/src/model/teacher_broadcast.ts', {
            '../lib/live_share': protocol, '../lib/teacher_broadcast': broadcastProtocol,
            '../service/db': { collection: (name) => database.collection(name) }, './live_share': model,
            timers: { setTimeout(fn) { const timer = { fn, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {} },
        });
        const teacher = await peer(2); await peer(10);
        const room = await broadcasts.start(teacher, [10], () => {}); const sent = [];
        await retrying.requestSnapshot(room, (event) => sent.push(event));
        await retrying.requestSnapshot(room, (event) => sent.push(event));
        assert.equal(sent.length, 1); assert.equal(timers.length, 1);
        await broadcasts.rooms.updateOne({ _id: room._id }, { $set: { lastSnapshotAt: new Date() } });
        await timers.shift().fn();
        assert.equal(sent.length, 1); assert.equal(timers.length, 1, 'a blocked trailing request must remain scheduled');
        await broadcasts.rooms.updateOne({ _id: room._id }, { $set: { lastSnapshotAt: new Date(Date.now() - 1100) } });
        await timers.shift().fn(); assert.equal(sent.length, 2); assert.equal(timers.length, 0);
        await broadcasts.end(room, 'done', () => {});
    });
    it('ends the broadcast after teacher logout and rejects a restricted teacher login', async () => {
        const { teacher, first, second, started } = await lesson();
        logins.delete('login-2'); teacher.instance.lastLoginCheck = 0;
        await teacher.instance.message({ type: 'pulse', visible: true }); await settle();
        assert.ok(teacher.closed.some((v) => v.code === 4003));
        for (const viewer of [first, second]) assert.ok(viewer.sent.some((m) => m.type === 'broadcast:ended'));
        assert.equal((await broadcasts.rooms.findOne({ _id: started.sessionId })).active, false);
        logins.set('login-3', { uid: 3, scope: '1', expireAt: new Date(Date.now() + 60000) });
        await assert.rejects(connection(3).instance.prepare(), errorCode('FORBIDDEN'));
    });
});

describe('assistant desktop sharing', () => {
    let run = 0;
    async function start() {
        const requestId = `desktop-share-${++run}`;
        const teacher = connection(2); const viewer = connection(10); const other = connection(11); const secondTab = connection(10);
        await hello(teacher, 2, { desktop: true, url: '', pageGrant: undefined });
        await hello(viewer, 10, { desktop: true, activate: true });
        await hello(other, 11, { desktop: true }); await hello(secondTab, 10, { tabId: 'different-student-tab' });
        await teacher.instance.message({ type: 'list' }); await settle();
        assert(teacher.sent.find(m => m.type === 'students').students.find(s => s.uid === 10).desktop);
        await teacher.instance.message({ type: 'broadcast:start', mode: 'desktop', studentUids: [10], requestId });
        await settle();
        const started = teacher.sent.find(m => m.type === 'broadcast:desktop-started');
        assert(started, JSON.stringify(teacher.sent.map(({type, code}) => ({type, code}))));
        return { teacher, viewer, other, secondTab, started, requestId };
    }

    function permissions(ticket) {
        const sig = JSON.parse(require('node:zlib').inflateSync(Buffer.from(ticket.privateMapKey
            .replace(/\*/g, '+').replace(/-/g, '/').replace(/_/g, '='), 'base64')));
        const bytes = Buffer.from(sig['TLS.userbuf'], 'base64');
        return bytes.readUInt32BE(3 + bytes.readUInt16BE(1) + 12);
    }

    it('issues personal screen-only credentials to the selected learner and teacher from a private teacher page', async () => {
        const { teacher, viewer, other, secondTab, started, requestId } = await start();
        const view = viewer.sent.find(m => m.type === 'broadcast:desktop-view');
        assert.equal(started.requestId, requestId); assert.deepEqual([...view.studentUids], [10]);
        assert.equal(started.trtc.peerUserId, view.trtc.userId); assert.equal(started.trtc.strRoomId, view.trtc.strRoomId);
        assert.equal(permissions(started.trtc), 67); assert.equal(permissions(view.trtc), 131);
        const room = await broadcasts.rooms.findOne({ _id: started.sessionId });
        assert(!JSON.stringify(room).includes('privateMapKey')); assert(!JSON.stringify(busEvents).includes('privateMapKey'));
        assert.notEqual(started.trtc.strRoomId, desktopTrtc.createLessonTrtcTicket(testTrtcConfig,
            { _id: room._id, studentUid: 10, teacherUid: 2 }, 2).strRoomId);
        for (const unselected of [other, secondTab]) {
            assert(!unselected.sent.some(m => m.trtc));
            await unselected.instance.message({ type: 'broadcast:desktop-ticket', sessionId: room._id });
            assert(!unselected.sent.some(m => m.trtc));
        }
        assert(!viewer.sent.some(m => ['broadcast:view', 'broadcast:resync'].includes(m.type)));
        for (const message of [{ type: 'broadcast:sync', sessionId: room._id, pageId: room.pageId },
            { type: 'broadcast:relay', sessionId: room._id, pageId: room.pageId, kind: 'mirror', data: {} },
            { type: 'switch', sessionId: room._id, mode: 'assist', requestId: 'desktop-switch' }]) {
            await teacher.instance.message(message);
            assert.equal(teacher.sent.at(-1).code, message.type === 'switch' ? 'INVALID_SWITCH' : 'INVALID_BROADCAST');
        }
        await teacher.instance.message({ type: 'broadcast:start', mode: 'desktop', studentUids: [10], requestId });
        await settle();
        assert.equal(teacher.sent.at(-1).sessionId, room._id); assert.equal(await broadcasts.rooms.countDocuments({}), 1);
    });

    it('keeps sharing other applications, renews tickets, restores a viewer socket and ends when the learner closes', async () => {
        const { teacher, viewer, started } = await start();
        await teacher.instance.message({ type: 'pulse', visible: false }); await settle();
        const sessionId = started.sessionId;
        teacher.instance.desktopTicketExpiry = Date.now() + 2000;
        await teacher.instance.checkBroadcast(); await settle();
        assert.equal(teacher.sent.at(-1).type, 'broadcast:desktop-ticket');
        await viewer.instance.cleanup(); const reconnected = connection(10);
        await hello(reconnected, 10, { desktop: true }); await settle();
        assert(reconnected.sent.some(m => m.type === 'broadcast:desktop-view' && m.trtc && m.sessionId === sessionId));
        await reconnected.instance.message({ type: 'broadcast:stop', sessionId }); await settle();
        assert(teacher.sent.some(m => m.type === 'broadcast:ended' && m.sessionId === sessionId));
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
        await reconnected.instance.message({ type: 'broadcast:desktop-ticket', sessionId });
        assert.equal(reconnected.sent.at(-1).code, 'STALE_SESSION');
    });

    function pageExit(body, { uid = 2, login = 'login-' + uid, origin = 'https://school.test' } = {}) {
        const handler = Object.assign(new handlers.DesktopPageExitHandler(), {
            response: { addHeader() {} }, checkPriv() {}, limitRate() {}, user: { _id: uid }, session: { _id: login },
            domain: { _id: 'class-a' }, request: { body, host: 'school.test', headers: { origin } },
        });
        return handler.post();
    }
    const teacherPage = { tabId: 'tab-2-testing', deviceId: 'device-2-testing' };
    it('ends the exact teacher share on page exit even without its WebSocket, preserving every other identity', async () => {
        const { teacher, viewer, started } = await start();
        const body = { ...teacherPage, sessionId: started.sessionId };
        const active = () => broadcasts.rooms.countDocuments({ _id: body.sessionId, active: true });
        await teacher.instance.cleanup(); assert.equal(await active(), 1, 'network disconnect alone does not finish');
        await assert.rejects(pageExit(body, { origin: 'https://different.test' }), errorCode('ORIGIN'));
        await assert.rejects(pageExit(body, { uid: 10 }), errorCode('FORBIDDEN'));
        logins.set('different-login', { ...logins.get('login-2') });
        await pageExit(body, { login: 'different-login' }); await pageExit(body, { uid: 3 });
        await pageExit({ ...body, tabId: 'another-owner-tab' }); await pageExit({ ...body, deviceId: 'another-device-id' });
        assert.equal(await active(), 1);
        await pageExit(body); await pageExit(body); await settle();
        assert.equal(await active(), 0); assert.equal(await model.occupancy.countDocuments({}), 0);
        assert.equal(viewer.sent.filter(m => m.type === 'broadcast:ended' && m.sessionId === body.sessionId).length, 1);
    });

    it('honors a pending exit before and after the same desktop start, including duplicate deliveries', async () => {
        const teacher = connection(2); const viewer = connection(10);
        await hello(teacher, 2, { desktop: true }); await hello(viewer, 10, { desktop: true });
        const request = { type: 'broadcast:start', mode: 'desktop', studentUids: [10], requestId: 'pending-pagehide' };
        await pageExit({ ...teacherPage, requestId: request.requestId });
        await teacher.instance.message(request); await settle();
        assert.equal(teacher.sent.at(-1).code, 'STALE_SESSION'); assert.equal(await model.occupancy.countDocuments({}), 0);
        assert(!viewer.sent.some(m => m.type === 'broadcast:desktop-view'));

        request.requestId = 'start-before-pagehide';
        await teacher.instance.message(request); await settle();
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 1);
        await pageExit({ ...teacherPage, requestId: request.requestId }); await pageExit({ ...teacherPage, requestId: request.requestId });
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
        await assert.rejects(pageExit({ ...teacherPage, requestId: request.requestId, sessionId: 'another-session' }), errorCode('INVALID_MESSAGE'));
    });

    it('coalesces concurrent starts across independent workers without losing the teacher or viewer slot', async () => {
        const teacher = await peer(2, { desktop: true }); await peer(10, { desktop: true }); await peer(11, { desktop: true });
        const requestId = 'same-gesture-in-two-workers';
        const args = [teacher, [10], () => {}, Date.now(), testTrtcConfig.sdkAppId, requestId, broadcasts.desktopLoginHash('login-2')];
        const [first, retry] = await Promise.all([broadcasts.start(...args), broadcasts.start(...args)]);
        assert.equal(first._id, retry._id); assert.equal(await model.occupancy.countDocuments({ roomId: first._id }), 2);
        assert(await model.currentTransport(first));
        await assert.rejects(broadcasts.start(teacher, [11], ...args.slice(2)), errorCode('STALE_SESSION'));
        assert.equal(await model.occupancy.countDocuments({ roomId: first._id }), 2);
        await Promise.all([pageExit({ ...teacherPage, requestId }), pageExit({ ...teacherPage, sessionId: first._id })]);
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
        assert.equal(await model.occupancy.countDocuments({}), 0);
    });

    it('aborts the original and duplicate start if pagehide arrives while acquiring the selected slots', async () => {
        const teacher = await peer(2, { desktop: true }); await peer(10, { desktop: true });
        const req = 'closing-in-flight-gesture';
        // Hold the owner between its first slot and activation. Duplicate starts must not claim their own slots.
        const update = model.occupancy.findOneAndUpdate.bind(model.occupancy);
        let reached, unblock;
        const started = new Promise(resolve => { reached = resolve; }); const resume = new Promise(resolve => { unblock = resolve; });
        model.occupancy.findOneAndUpdate = async (...params) => { reached(); await resume; return update(...params); };
        const args = [teacher, [10], () => {}, Date.now(), testTrtcConfig.sdkAppId, req, broadcasts.desktopLoginHash('login-2')];
        const owner = broadcasts.start(...args); await started;
        const waiting = broadcasts.start(...args); const results = Promise.allSettled([owner, waiting]);
        try { await pageExit({ ...teacherPage, requestId: req }); } finally { unblock(); model.occupancy.findOneAndUpdate = update; }
        for (const outcome of await results) { assert.equal(outcome.status, 'rejected'); assert.equal(outcome.reason.code, 'STALE_SESSION'); }
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0); assert.equal(await model.occupancy.countDocuments({}), 0);
    });

    it('rejects multiple viewers, incompatible old pages and stale learner membership', async () => {
        const teacher = connection(2); const viewer = connection(10);
        await hello(teacher, 2, { desktop: true }); await hello(viewer, 10);
        const request = { type: 'broadcast:start', mode: 'desktop', studentUids: [10], requestId: 'desktop-eligibility' };
        await teacher.instance.message({ ...request, studentUids: [10, 11] });
        assert.equal(teacher.sent.at(-1).code, 'INVALID_BROADCAST');
        await teacher.instance.message(request); assert.equal(teacher.sent.at(-1).code, 'OFFLINE');
        assert.equal(teacher.sent.at(-1).requestId, request.requestId);
        await viewer.instance.message({ type: 'hello', tabId: 'tab-10-testing', deviceId: 'device-10-testing', pageId: 'page-10-testing',
            url: '/d/class-a/p/1000', pageGrant: await model.issuePageGrant(10, 'class-a', '/d/class-a/p/1000'), title: '题目', visible: true, desktop: true });
        await teacher.instance.message(request); await settle();
        const started = teacher.sent.find(m => m.type === 'broadcast:desktop-started');
        await workspaceStudents.updateOne({ uid: 10 }, { $set: { status: 'disabled' } });
        const tickets = viewer.sent.filter(m => m.trtc).length;
        await viewer.instance.message({ type: 'broadcast:desktop-ticket', sessionId: started.sessionId });
        assert.equal(viewer.sent.filter(m => m.trtc).length, tickets);
        await teacher.instance.checkBroadcast(); await settle();
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
    });
});

describe('one logical connection across assistance and broadcast directions', () => {
    async function connected(mode = 'assist', audience = [10]) {
        const teacher = connection(2); const first = connection(10); const second = connection(11);
        await hello(teacher, 2); await hello(first, 10); await hello(second, 11);
        await teacher.instance.message(mode === 'assist' ? { type: 'start', studentUid: audience[0] }
            : { type: 'broadcast:start', studentUids: audience }); await settle();
        const initial = teacher.sent.find((message) => message.type === (mode === 'assist' ? 'started' : 'broadcast:started'));
        assert.ok(initial);
        return { teacher, first, second, initial };
    }
    async function switchTo(teacher, sessionId, mode, requestId, studentUid) {
        await teacher.instance.message({ type: 'switch', sessionId, mode, requestId,
            ...(studentUid === undefined ? {} : { studentUid }) }); await settle();
        const ack = teacher.sent.find((message) => message.type === 'switch:ready' && message.requestId === requestId);
        assert.ok(ack, JSON.stringify(teacher.sent));
        return ack;
    }
    it('validates exact direction-switch fields and correlates invalid control errors', async () => {
        const valid = { type: 'switch', sessionId: 'old-session-testing', requestId: 'switch-request-testing', mode: 'assist', studentUid: 10 };
        assert.doesNotThrow(() => protocol.validateShareMessage(valid));
        for (const patch of [{ mode: 'watch' }, { studentUid: 0 }, { sessionId: 'bad' }, { requestId: null },
            { connectionId: 'forged-connection' }, { mode: 'broadcast' }]) {
            assert.throws(() => protocol.validateShareMessage({ ...valid, ...patch }), errorCode('INVALID_SWITCH'));
        }
        const teacher = connection(2); await hello(teacher, 2);
        await teacher.instance.message({ ...valid, mode: 'watch' });
        assert.equal(teacher.sent.at(-1).operation, 'switch'); assert.equal(teacher.sent.at(-1).requestId, valid.requestId);
    });
    it('round-trips one learner with stable annotation identity, fresh transport IDs and idempotent retries', async () => {
        const { teacher, first, initial } = await connected();
        const firstRequest = { type: 'switch', sessionId: initial.sessionId, mode: 'broadcast', requestId: 'switch-to-broadcast' };
        const shared = await switchTo(teacher, initial.sessionId, 'broadcast', firstRequest.requestId);
        assert.notEqual(shared.sessionId, initial.sessionId); assert.equal(shared.connectionId, initial.connectionId);
        assert.equal(shared.connectionVersion, 1);
        assert.ok(first.sent.some((message) => message.type === 'ended' && message.switched
            && message.connectionId === initial.connectionId && message.connectionVersion === 1));
        assert.ok(first.sent.some((message) => message.type === 'broadcast:view' && message.sessionId === shared.sessionId));
        await teacher.instance.message(firstRequest); await settle();
        assert.equal(teacher.sent.filter((message) => message.type === 'switch:ready').at(-1).sessionId, shared.sessionId);
        assert.equal(await broadcasts.rooms.countDocuments({}), 1, 'retry must not create another transport');
        const assisted = await switchTo(teacher, shared.sessionId, 'assist', 'switch-back-assist');
        assert.notEqual(assisted.sessionId, initial.sessionId); assert.equal(assisted.connectionId, initial.connectionId);
        assert.equal(assisted.connectionVersion, 2);
        assert.ok(first.sent.some((message) => message.type === 'share-start' && message.sessionId === assisted.sessionId));
        const before = first.sent.filter((message) => message.type === 'relay' || message.type === 'broadcast:relay').length;
        const errorCount = teacher.sent.filter((message) => message.type.endsWith('error')).length;
        await teacher.instance.message({ type: 'broadcast:relay', sessionId: shared.sessionId, pageId: 'page-2-testing', kind: 'mirror',
            data: { type: 'rrweb', sequence: 1, event: { type: 4, data: {} } } });
        await teacher.instance.message({ type: 'relay', sessionId: initial.sessionId, pageId: initial.pageId, kind: 'command',
            data: { id: 'old-command-testing', pageId: initial.pageId, nodeId: 1, action: 'click' } }); await settle();
        assert.equal(first.sent.filter((message) => message.type === 'relay' || message.type === 'broadcast:relay').length, before);
        assert.equal(teacher.sent.filter((message) => message.type.endsWith('error')).length, errorCount, 'queued obsolete frames are silently discarded');
        await teacher.instance.message(firstRequest);
        assert.equal(teacher.sent.at(-1).code, 'STALE_SESSION'); assert.equal(teacher.sent.at(-1).operation, 'switch');
        assert.equal(teacher.sent.at(-1).requestId, firstRequest.requestId);
        const slot = await model.occupancy.findOne({ _id: 2 });
        assert.equal(slot.roomId, initial.connectionId); assert.equal(slot.transportId, assisted.sessionId);
    });
    it('pauses other viewers, reserves them, restores the original audience and clears everyone only on disconnect', async () => {
        const { teacher, first, second, initial } = await connected('broadcast', [10, 11]);
        const assisted = await switchTo(teacher, initial.sessionId, 'assist', 'choose-one-learner', 10);
        assert.ok(second.sent.some((message) => message.type === 'broadcast:ended' && message.switched));
        assert.equal(second.sent.some((message) => message.type === 'share-start'), false);
        assert.equal(second.sent.some((message) => message.type === 'connection:ended'), false);
        const room = await model.sessions.findOne({ _id: assisted.sessionId });
        assert.deepEqual(room.returnAudience.map((member) => member.uid), [10, 11]);
        const competing = await peer(3, { serverId: teacher.instance.peer.serverId });
        await assert.rejects(model.startSession(competing, 11, undefined, () => {}), errorCode('BUSY'));
        await first.instance.message({ type: 'relay', sessionId: assisted.sessionId, pageId: room.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence: 1, event: { type: 4, data: {} } } }); await settle();
        assert.ok(teacher.sent.some((message) => message.type === 'relay' && message.sessionId === assisted.sessionId));
        assert.equal(second.sent.some((message) => message.type === 'relay'), false, 'other viewers never see the selected learner page');
        const returned = await switchTo(teacher, assisted.sessionId, 'broadcast', 'restore-original-audience');
        const restored = await broadcasts.rooms.findOne({ _id: returned.sessionId });
        assert.deepEqual(restored.studentUids, [10, 11]);
        for (const viewer of [first, second]) assert.ok(viewer.sent.some((message) => message.type === 'broadcast:view'
            && message.sessionId === returned.sessionId && message.connectionId === initial.connectionId));
        await teacher.instance.message({ type: 'broadcast:stop', sessionId: returned.sessionId }); await settle();
        assert.equal(await model.occupancy.countDocuments({ roomId: initial.connectionId }), 0);
        for (const member of [teacher, first, second]) assert.ok(member.sent.some((message) => message.type === 'connection:ended'
            && message.connectionId === initial.connectionId));
    });
    it('refuses learners, outside viewers and unavailable source pages without damaging the current mode', async () => {
        const { teacher, first, initial } = await connected('broadcast', [10, 11]);
        const request = { type: 'switch', sessionId: initial.sessionId, requestId: 'forbidden-switch', mode: 'assist', studentUid: 12 };
        await teacher.instance.message(request); assert.equal(teacher.sent.at(-1).code, 'INVALID_STUDENT');
        await first.instance.message({ ...request, studentUid: 10 }); assert.equal(first.sent.at(-1).code, 'FORBIDDEN');
        await model.presence.updateOne({ _id: first.instance.peer._id }, { $set: { visible: false } });
        await teacher.instance.message({ ...request, requestId: 'offline-learner-switch', studentUid: 10 });
        assert.equal(teacher.sent.at(-1).code, 'OFFLINE');
        assert.equal((await broadcasts.rooms.findOne({ _id: initial.sessionId })).active, true);
        assert.equal(await model.sessions.countDocuments({ active: true }), 0);
        assert.equal(await model.occupancy.countDocuments({ roomId: initial.connectionId }), 3);
    });
    it('requires a granted teacher page before reversing an assistance connection', async () => {
        const { teacher, initial } = await connected();
        await teacher.instance.message({ type: 'page', pageId: 'private-teacher-page', url: '', title: '', visible: true });
        await teacher.instance.message({ type: 'switch', sessionId: initial.sessionId, requestId: 'private-page-switch', mode: 'broadcast' });
        assert.equal(teacher.sent.at(-1).code, 'UNSUPPORTED_PAGE');
        assert.equal((await model.sessions.findOne({ _id: initial.sessionId })).active, true);
        assert.equal(await broadcasts.rooms.countDocuments({ active: true }), 0);
    });
    it('commits only one concurrent switch and old heartbeat/stop cannot release its reservations', async () => {
        const teacher = await peer(2); await peer(10); await peer(11);
        const old = await broadcasts.start(teacher, [10, 11], () => {});
        const outcomes = await Promise.allSettled([10, 11].map((uid) => switches.switchDirection(teacher,
            { sessionId: old._id, requestId: `concurrent-switch-${uid}`, mode: 'assist', studentUid: uid }, () => {})));
        assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
        const current = outcomes.find((outcome) => outcome.status === 'fulfilled').value;
        assert.equal(await broadcasts.refresh(old, () => {}), null);
        await broadcasts.end(old, 'stale stop', () => {});
        assert.equal(await model.occupancy.countDocuments({ roomId: current.connectionId }), 3);
        assert.equal((await model.occupancy.findOne({ _id: 2 })).transportId, current._id);
        const events = []; await model.endSession(current, 'stop current', (event) => events.push(event));
        assert.equal(await model.occupancy.countDocuments({}), 0);
        assert.deepEqual(events.filter((event) => event.message.type === 'connection:ended').map((event) => event.uid).sort((a, b) => a - b), [2, 10, 11]);
    });
    it('leaves the old direction intact if preparing the target fails and never recreates locks after a racing stop', async () => {
        const teacher = await peer(2); await peer(10);
        const old = await model.startSession(teacher, 10, undefined, () => {});
        const original = broadcasts.rooms.insertOne.bind(broadcasts.rooms);
        const request = { sessionId: old._id, requestId: 'failed-target-switch', mode: 'broadcast' };
        broadcasts.rooms.insertOne = async () => { throw new Error('temporary write failure'); };
        try { await assert.rejects(switches.switchDirection(teacher, request, () => {}), /temporary write failure/); }
        finally { broadcasts.rooms.insertOne = original; }
        assert.equal((await model.sessions.findOne({ _id: old._id })).active, true);
        assert.equal((await model.occupancy.findOne({ _id: 2 })).transportId, old._id);
        assert.equal((await model.occupancy.findOne({ _id: 2 })).switching, undefined);
        broadcasts.rooms.insertOne = async (target) => {
            const result = await original(target); await model.endSession(old, 'stop during prepare', () => {}); return result;
        };
        try { await assert.rejects(switches.switchDirection(teacher, { ...request, requestId: 'stop-race-switch' }, () => {}), errorCode('STALE_SESSION')); }
        finally { broadcasts.rooms.insertOne = original; }
        assert.equal(await broadcasts.rooms.countDocuments({}), 0);
        assert.equal(await model.occupancy.countDocuments({}), 0);
        assert.equal((await model.sessions.findOne({ _id: old._id })).active, false);
    });
    it('restores only still-authorized original viewers after an unselected learner was removed', async () => {
        const teacher = await peer(2); await peer(10); await peer(11);
        const old = await broadcasts.start(teacher, [10, 11], () => {});
        const assist = await switches.switchDirection(teacher, { sessionId: old._id, requestId: 'pick-first-viewer', mode: 'assist', studentUid: 10 }, () => {});
        await workspaceStudents.updateOne({ uid: 11 }, { $set: { status: 'disabled' } });
        const events = [];
        const resumed = await switches.switchDirection(teacher, { sessionId: assist._id, requestId: 'restore-valid-viewers', mode: 'broadcast' }, (event) => events.push(event));
        assert.deepEqual([...resumed.studentUids], [10]);
        assert.equal(await model.occupancy.findOne({ _id: 11 }), null);
        assert.ok(events.some((event) => event.uid === 11 && event.message.type === 'connection:ended'));
        assert.equal(events.some((event) => event.uid === 11 && event.message.type === 'broadcast:view'), false);
    });
});

describe('live share protocol boundaries', () => {
    it('allows a bounded learner edit version only on code snapshots and code updates', () => {
        const fields = { pageId: 'version-page', editorId: 'version-editor' };
        const validate = (role, message) => protocol.validateRelayData(role, 'editor', { ...fields, ...message }, fields.pageId);
        const update = { type: 'edit:update', update: 'YQ==', opId: 'version-edit' };
        for (const role of ['student', 'teacher']) {
            validate(role, update); validate(role, { ...update, studentVersion: 0 });
            for (const value of [-1, 0.5, '1', null, 2 ** 53]) {
                assert.throws(() => validate(role, { ...update, studentVersion: value }), errorCode('INVALID_RELAY'));
            }
            assert.throws(() => validate(role, { ...update, studentVersion: 1, document: 'annotations' }), errorCode('INVALID_RELAY'));
        }
        validate('student', { type: 'edit:init', state: 'YQ==', studentVersion: 5 });
        assert.throws(() => validate('teacher', { type: 'edit:init', state: 'YQ==', studentVersion: 5 }), errorCode('INVALID_RELAY'));
        assert.throws(() => validate('student', { type: 'edit:ack', opId: 'version-edit', studentVersion: 1 }), errorCode('INVALID_RELAY'));
    });
    it('limits IDE controls to the teacher, current page and scoped run identifiers', () => {
        const base = { id: 'ide-command-testing', pageId: 'ide-page-testing', nodeId: 1, action: 'ide', runId: 'ide_run_testing_1234' };
        const validate = (command, patch = {}) => protocol.validateRelayData('teacher', 'command', { ...base,
            ...(['input', 'input-draft'].includes(command.type) && { draftToken: 'draft-lease-1' }), command, ...patch }, base.pageId);
        for (const command of [{ type: 'run' }, { type: 'stop' }, { type: 'input', text: '小明' }, { type: 'input-draft', text: '草稿' },
            { type: 'window', window: 'terminal', patch: { x: 0.4, y: 0.6, width: 640, height: 300, minimized: false } }]) {
            validate(command);
            assert.throws(() => protocol.validateRelayData('student', 'command', { ...base, command }, base.pageId), errorCode('INVALID_RELAY'));
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...base, command }, 'other-page'), errorCode('INVALID_RELAY'));
        }
        validate({ type: 'run' }, { runId: '' });
        for (const token of [null, undefined, '', {}, 'x'.repeat(100)]) {
            assert.throws(() => validate({ type: 'input-draft', text: 'late' }, { draftToken: token }), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => validate({ type: 'run' }, { draftToken: 'draft-lease-1' }), errorCode('INVALID_RELAY'));
        for (const patch of [{ runId: '../other' }, { runId: 'x'.repeat(81) }, { runId: null }, { nodeId: 2 }, { target: 'other' }]) {
            assert.throws(() => validate({ type: 'run' }, patch), errorCode('INVALID_RELAY'));
        }
        for (const command of [{ type: 'eval', code: 'alert(1)' }, { type: 'run', code: 'secret' },
            { type: 'input', text: 'x'.repeat(16001) }, { type: 'input', text: 'a\0b' }, { type: 'input-draft', text: 7 }]) {
            assert.throws(() => validate(command), errorCode('INVALID_RELAY'));
        }
    });
    it('rejects unsafe IDE window geometry and executable turtle event fields', () => {
        const base = { id: 'ide-command-testing', pageId: 'ide-page-testing', nodeId: 1, action: 'ide', runId: 'ide_run_testing_1234' };
        const validate = (command) => protocol.validateRelayData('teacher', 'command', { ...base, command,
            ...(command.event?.type === 'response' && { draftToken: 'draft-lease-1' }) }, base.pageId);
        for (const patch of [{ x: -1 }, { y: 1.1 }, { x: Infinity }, { width: NaN }, { height: 8193 }, { minimized: 'true' },
            { position: 'fixed' }, { style: 'background:url(javascript:alert(1))' }, { __proto__: null, script: 'alert(1)' }]) {
            assert.throws(() => validate({ type: 'window', window: 'graphics', patch }), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => validate({ type: 'window', window: 'other', patch: {} }), errorCode('INVALID_RELAY'));
        assert.throws(() => validate({ type: 'window', window: 'terminal', patch: [] }), errorCode('INVALID_RELAY'));
        for (const event of [{ type: 'click', x: 0, y: 1, button: 1, action: 'drag', target: 2 },
            { type: 'key', key: 'ArrowRight', action: 'down' }, { type: 'close' },
            { type: 'response', id: 2, value: '<img onerror="alert(1)">' }]) validate({ type: 'turtle-event', event });
        for (const event of [{ type: 'eval', code: 'alert(1)' }, { type: 'click', x: 0, y: 1, button: 0 },
            { type: 'click', x: Infinity, y: 1, button: 1 }, { type: 'click', x: 0, y: 1, button: 1, target: -1 },
            { type: 'key', key: 'Enter', action: 'eval' }, { type: 'key', key: 'a'.repeat(65), action: 'down' },
            { type: 'response', id: 1, value: 'a'.repeat(4097) }, { type: 'response', id: 1, value: { script: 'alert(1)' } },
            { type: 'close', onerror: 'alert(1)' }]) assert.throws(() => validate({ type: 'turtle-event', event }), errorCode('INVALID_RELAY'));
    });
    it('bounds chunked IDE display transport and forbids teacher-origin display injection', () => {
        const base = { type: 'ide', sequence: 0, index: 0, total: 1, chunk: 'display-data' };
        protocol.validateRelayData('student', 'mirror', base, 'ide-page-testing');
        protocol.validateRelayData('student', 'mirror', { ...base, chunk: 'a'.repeat(24000), total: 180 }, 'ide-page-testing');
        assert.throws(() => protocol.validateRelayData('teacher', 'mirror', base, 'ide-page-testing'), errorCode('INVALID_RELAY'));
        for (const patch of [{ sequence: -1 }, { sequence: 1.1 }, { total: 181 }, { total: 0 }, { index: 1 }, { index: -1 },
            { chunk: 'a'.repeat(24001) }, { chunk: {} }, { script: 'alert(1)' }]) {
            assert.throws(() => protocol.validateRelayData('student', 'mirror', { ...base, ...patch }, 'ide-page-testing'), errorCode('INVALID_RELAY'));
        }
    });
    it('binds ink content anchors to the initial stroke and bounds all geometry', () => {
        const anchor = { kind: 'dom', mode: 'scroll', nodeId: 42, matrix: [1, 0, 0, 1, -80, -400] };
        const drawing = { strokeId: 'stroke-testing', phase: 'start', sequence: 0, points: [[30, 50]], anchor };
        const base = { id: 'command-testing', pageId: 'page-testing', nodeId: 1, action: 'draw', drawing };
        const validate = (value) => protocol.validateRelayData('teacher', 'command', value, base.pageId);
        for (const valid of [anchor, { ...anchor, mode: 'element' }, { ...anchor, mode: 'svg', frameId: 'frame-testing' },
            { kind: 'editor', mode: 'scroll', editorId: 'editor-testing', matrix: anchor.matrix }]) {
            validate({ ...base, drawing: { ...drawing, anchor: valid } });
        }
        for (const patch of [{ nodeId: 0 }, { nodeId: 1.5 }, { kind: 'code' }, { mode: 'eval' }, { editorId: 'editor-testing' },
            { frameId: '../other' }, { selector: '#secret' }, { matrix: [1, 0, 0, 0, 0, 0] },
            { matrix: [101, 0, 0, 1, 0, 0] }, { matrix: [1, 0, 0, 1, Infinity, 0] }, { matrix: [1, 0, 1] },
            { matrix: [1, 0, 0, 1, 10000001, 0] }]) {
            assert.throws(() => validate({ ...base, drawing: { ...drawing, anchor: { ...anchor, ...patch } } }), errorCode('INVALID_RELAY'));
        }
        for (const phase of ['move', 'end', 'note', 'delete']) {
            assert.throws(() => validate({ ...base, drawing: { ...drawing, phase, sequence: 1 } }), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'command', base, base.pageId), errorCode('INVALID_RELAY'));
    });
    it('accepts platform page views while excluding external URLs and credential-bearing routes', () => {
        for (const value of ['/', '/ide', '/d/class-a/p/1000?tid=contest', '/homework/123/code', '/record/123',
            '/home', '/home/profile', '/home/domain', '/home/messages', '/user/10', '/manage', '/workspace/a',
            '/scratch/editor', '/d/scratch/scratch/works', '/contest/abc/problems', '/contest/abc/scoreboard/html',
            '/discussion?author=10']) assert.ok(protocol.sharePage(value), value);
        for (const value of ['/login', '/logout', '/user/sudo', '/user/tfa', '/user/webauthn', '/register/code',
            '/lostpass/code', '/oauth/test/callback?code=secret', '/d/class-a/home/changeMail/secret-code',
            'https://evil.test/p/1', '//evil.test/p/1', '/p/1?sid=secret', '/p/1?reviewUid=10', '/home?access_token=secret',
            '/home?password=secret', '/p/../account/10', '/p/%2e%2e/account/10', '/d/class-a/p/%5c/private']) {
            assert.equal(protocol.sharePage(value), null, value);
        }
        assert.throws(() => protocol.checkShareOrigin('https://evil.test', 'school.test'), errorCode('ORIGIN'));
        assert.throws(() => protocol.checkShareOrigin(undefined, 'school.test'), errorCode('ORIGIN'));
        protocol.checkShareOrigin('https://school.test', 'school.test');
    });
    it('rejects forged direction, wrong tabs, old pages and expired rooms', () => {
        const session = { _id: 'session-testing', teacherUid: 2, teacherTabId: 'teacher-tab', studentUid: 10,
            studentTabId: 'student-tab', pageId: 'current-page', active: true, expiresAt: new Date(Date.now() + 10000) };
        assert.equal(protocol.authorizeRelay(session, 2, 'teacher-tab', 'current-page', 'editor'), 'teacher');
        for (const args of [[10, 'student-tab', 'current-page', 'command'], [2, 'wrong-tab', 'current-page', 'editor'],
            [11, 'student-tab', 'current-page', 'mirror'], [2, 'teacher-tab', 'current-page', 'mirror']]) {
            assert.throws(() => protocol.authorizeRelay(session, ...args), errorCode('FORBIDDEN'));
        }
        assert.throws(() => protocol.authorizeRelay(session, 2, 'teacher-tab', 'old-page', 'command'), errorCode('STALE_PAGE'));
        assert.throws(() => protocol.authorizeRelay({ ...session, expiresAt: new Date(0) }, 2, 'teacher-tab', 'current-page', 'editor'), errorCode('FORBIDDEN'));
    });
    it('validates bounded temporary ink and binds Scratch commands to the current child frame', () => {
        const base = { id: 'command-testing', pageId: 'page-testing', nodeId: 1 };
        const drawing = { strokeId: 'stroke-testing', phase: 'start', sequence: 0, points: [[30, 50], [60, 80]] };
        const ink = { ...base, action: 'draw', drawing };
        protocol.validateRelayData('teacher', 'command', ink, base.pageId);
        protocol.validateRelayData('teacher', 'command', { ...ink, drawing: { ...drawing, phase: 'end', sequence: 1, points: [] } }, base.pageId);
        const note = { text: '先读入\n再求和', x: 150, y: 220, width: 96, height: 72 };
        const pinned = { ...ink, drawing: { ...drawing, phase: 'note', sequence: 2, points: [], note } };
        protocol.validateRelayData('teacher', 'command', pinned, base.pageId);
        protocol.validateRelayData('teacher', 'command', { ...ink, drawing: { ...drawing, phase: 'delete', sequence: 3, points: [] } }, base.pageId);
        for (const patch of [{ text: 'x'.repeat(1001) }, { text: {} }, { x: -1 }, { y: 10001 }, { width: 35 },
            { width: 961 }, { height: 35 }, { height: 801 }, { x: Infinity }, { html: '<script>run()</script>' }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command',
                { ...pinned, drawing: { ...pinned.drawing, note: { ...note, ...patch } } }, base.pageId), errorCode('INVALID_RELAY'));
        }
        for (const patch of [{ note: undefined }, { note: null }, { note: [] }, { points: [[1, 2]] }, { phase: 'delete' }, { phase: 'end' }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command',
                { ...pinned, drawing: { ...pinned.drawing, ...patch } }, base.pageId), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'command', pinned, base.pageId), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('teacher', 'command', pinned, 'stale-page'), errorCode('INVALID_RELAY'));
        for (const patch of [{ points: [[NaN, 1]] }, { points: [[10001, 0]] }, { points: Array(33).fill([1, 1]) },
            { points: [[1, 2, 3]] }, { points: [] }, { sequence: 1 }, { sequence: 4097 }, { phase: 'eval' },
            { strokeId: '../invalid' }, { html: '<script>run()</script>' }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...ink, drawing: { ...drawing, ...patch } }, base.pageId), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'command', ink, base.pageId), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...ink, target: 'other-node' }, base.pageId), errorCode('INVALID_RELAY'));
        const child = { id: 'child-command', pageId: 'frame-testing', nodeId: 12, action: 'scratch', target: 'node-fingerprint',
            input: { type: 'pointer', phase: 'down', gesture: 'gesture-testing', x: 100, y: 200 } };
        const frame = { ...base, action: 'frame', frameId: 'frame-testing', command: child };
        for (const input of [child.input, { ...child.input, phase: 'move' }, { ...child.input, phase: 'up' },
            { type: 'wheel', x: 100, y: 200, dx: 0, dy: 300 }, { type: 'text', value: '100 步' }, { type: 'key', key: 'Enter' }]) {
            protocol.validateRelayData('teacher', 'command', { ...frame, command: { ...child, input } }, base.pageId);
        }
        for (const patch of [{ pageId: 'other-frame' }, { action: 'frame', command: child }, { action: 'click' }, { nodeId: 0 },
            { target: '' }, { script: 'run()' }, { input: { ...child.input, button: 2 } }, { input: { ...child.input, phase: 'click' } },
            { input: { ...child.input, x: -1 } }, { input: { ...child.input, y: 16385 } },
            { input: { type: 'wheel', x: 1, y: 1, dx: 3001, dy: 0 } }, { input: { type: 'text', value: 'x'.repeat(1001) } },
            { input: { type: 'text', value: 'a', key: 'Enter' } }, { input: { type: 'key', key: 'F12' } }, { input: { type: 'eval' } }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...frame, command: { ...child, ...patch } }, base.pageId), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'command', frame, base.pageId), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('teacher', 'command', frame, 'old-page'), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...frame, frameId: 'other-frame' }, base.pageId), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...frame, action: 'scratch' }, base.pageId), errorCode('INVALID_RELAY'));
    });
    it('rejects destructive commands, editor initialization by teachers and excessive data', () => {
        const command = { id: 'command-testing', pageId: 'page-testing', nodeId: 12, action: 'click' };
        protocol.validateRelayData('teacher', 'command', command, 'page-testing');
        for (const action of ['submit', 'delete', 'save', 'navigate', 'eval']) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...command, action }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('teacher', 'editor', {
            type: 'edit:init', pageId: 'page-testing', editorId: 'editor-testing', state: 'YQ==',
        }, 'page-testing'), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateShareMessage({ type: 'relay', sessionId: 'session-testing', pageId: 'page-testing',
            kind: 'editor', data: { value: 'x'.repeat(384 * 1024) } }), errorCode('MESSAGE_TOO_LARGE'));
        const limit = new protocol.ShareRateLimit(0);
        for (let index = 0; index < 12; index++) limit.accept({ type: 'list' }, 0);
        assert.throws(() => limit.accept({ type: 'list' }, 0), errorCode('RATE_LIMIT'));
        limit.accept({ type: 'list' }, 1000);
    });
    it('isolates code annotation documents from editor layout and limits source initialization to learners', () => {
        const common = { pageId: 'page-testing', editorId: 'editor-testing', document: 'annotations' };
        protocol.validateRelayData('student', 'editor', { ...common, type: 'edit:init', state: 'YQ==' }, common.pageId);
        protocol.validateRelayData('teacher', 'editor', { ...common, type: 'edit:update', update: 'YQ==', opId: 'note-update-1' }, common.pageId);
        protocol.validateRelayData('student', 'editor', { ...common, type: 'edit:ack', opId: 'note-update-1' }, common.pageId);
        for (const change of [{ document: 'code' }, { document: true }, { kind: 'textarea' }, { readOnly: false },
            { rect: { x: 0, y: 0, width: 100, height: 100 } }, { type: 'edit:cursor', anchor: 'YQ==', head: 'YQ==' },
            { type: 'edit:sync' }, { type: 'edit:scroll', scrollTop: 0, scrollLeft: 0, scrollSeq: 1 }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'editor', {
                ...common, type: 'edit:update', update: 'YQ==', ...change,
            }, common.pageId), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('teacher', 'editor', { ...common, type: 'edit:init', state: 'YQ==' }, common.pageId), errorCode('INVALID_RELAY'));
    });
    it('relays editor scrolling and source appearance while rejecting invalid options and directions', () => {
        const step = { type: 'edit:font-step', pageId: 'page-testing', editorId: 'editor-testing', direction: 1 };
        for (const direction of [1, -1]) protocol.validateRelayData('teacher', 'editor', { ...step, direction }, 'page-testing');
        for (const change of [{ direction: 0 }, { direction: 2 }, { direction: '1' }, { editorId: '' }, { pageId: 'old-page' }, { fontSize: 28 }, { update: 'YQ==' }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'editor', { ...step, ...change }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'editor', step, 'page-testing'), errorCode('INVALID_RELAY'));
        const scroll = { type: 'edit:scroll', pageId: 'page-testing', editorId: 'editor-testing', scrollTop: 172.5, scrollLeft: 0, scrollSeq: 3 };
        protocol.validateRelayData('teacher', 'editor', scroll, 'page-testing');
        for (const change of [{ scrollTop: -1 }, { scrollTop: Infinity }, { scrollLeft: '0' }, { scrollSeq: 0 }, { scrollSeq: 0.5 }, { scrollSeq: undefined }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'editor', { ...scroll, ...change }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'editor', scroll, 'page-testing'), errorCode('INVALID_RELAY'));
        const layout = { type: 'edit:layout', pageId: 'page-testing', editorId: 'editor-testing', scrollSeq: 3, fontWheel: true,
            view: { wordWrap: 'bounded', wordWrapColumn: 80, tabSize: 4, insertSpaces: true, glyphMargin: true,
                lineNumbers: 'on', lineNumbersMinChars: 5, lineDecorationsWidth: '2ch', scrollBeyondLastLine: false,
                letterSpacing: 0.5, fontWeight: '500', padding: { top: 4, bottom: 8 },
                minimap: { enabled: true, side: 'right', size: 'proportional', showSlider: 'mouseover', renderCharacters: false, maxColumn: 120, scale: 1 } },
            theme: { base: 'vs-dark', inherit: true, colors: { 'editor.background': '#101020', 'editor.lineHighlightBackground': '#FFFFFF08' },
                rules: [{ token: 'comment', foreground: '808080', fontStyle: 'italic' }, { token: 'text', fontStyle: 'normal' }],
                encodedTokensColors: ['#101020', '#808080'] } };
        protocol.validateRelayData('student', 'editor', layout, 'page-testing');
        protocol.validateRelayData('student', 'editor', { ...layout, view: { tabSize: 64, lineNumbersMinChars: 300, wordWrapColumn: 1073741824 } }, 'page-testing');
        for (const change of [{ view: { tabSize: 0 } }, { view: { wordWrap: 'eval' } }, { view: { minimap: { enabled: 'true' } } },
            { view: { padding: { top: Infinity } } }, { view: { arbitraryCallback: 'run()' } }, { view: { lineDecorationsWidth: 'url(https://invalid)' } },
            { theme: { ...layout.theme, colors: { 'editor.background': 'url(https://invalid)' } } },
            { theme: { ...layout.theme, rules: [{ token: 'comment', fontStyle: 'position:absolute' }] } },
            { theme: { ...layout.theme, rules: Array(4097).fill({ token: 'comment' }) } }]) {
            assert.throws(() => protocol.validateRelayData('student', 'editor', { ...layout, ...change }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('teacher', 'editor', { ...scroll, view: layout.view }, 'page-testing'), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('student', 'editor', { ...layout, type: 'edit:cursor' }, 'page-testing'), errorCode('INVALID_RELAY'));
    });
    it('accepts bounded learner focus geometry only and rejects malformed or excessive snapshots', () => {
        const selection = { noteId: 'note-testing', anchor: 'YQ==', head: 'Yg==', rects: [{ x: 20, y: 30, width: 100, height: 24 }] };
        const focus = { width: 640, height: 320, scrollTop: 0, scrollLeft: 0, revision: 'AA==:12:abcdef:123456', selections: [selection] };
        const message = { type: 'edit:focus', pageId: 'page-testing', editorId: 'editor-testing', focus };
        protocol.validateRelayData('student', 'editor', message, message.pageId);
        protocol.validateRelayData('student', 'editor', { ...message, focus: { ...focus, selections: [] } }, message.pageId);
        protocol.validateRelayData('student', 'editor', { ...message, focus: { ...focus, selections: [{ ...selection, rects: [] }] } }, message.pageId);
        assert.throws(() => protocol.validateRelayData('teacher', 'editor', message, message.pageId), errorCode('INVALID_RELAY'));
        for (const change of [{ width: -1 }, { height: 10001 }, { scrollTop: -1 }, { revision: '' }, { revision: '<script>' },
            { selections: Array.from({ length: 42 }, (_, i) => ({ ...selection, noteId: `n-${i}` })) },
            { selections: [selection, selection] }, { selections: [{ ...selection, anchor: '' }] },
            { selections: [{ ...selection, rects: Array(257).fill(selection.rects[0]) }] },
            { selections: Array.from({ length: 9 }, (_, i) => ({ ...selection, noteId: `n-${i}`, rects: Array(256).fill(selection.rects[0]) })) },
            { selections: [{ ...selection, rects: [{ x: -1, y: 0, width: 20, height: 20 }] }] },
            { selections: [{ ...selection, rects: [{ x: 620, y: 0, width: 40, height: 20 }] }] },
            { selections: [{ ...selection, rects: [{ x: 0, y: 0, width: 0, height: 20 }] }] },
            { selections: [{ ...selection, html: '<script>' }] }]) {
            assert.throws(() => protocol.validateRelayData('student', 'editor', { ...message, focus: { ...focus, ...change } }, message.pageId), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'editor', { ...message, document: 'annotations' }, message.pageId), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('student', 'editor', { ...message, type: 'edit:layout' }, message.pageId), errorCode('INVALID_RELAY'));
    });
    it('allows only learner textarea layout fields and rejects arbitrary styles', () => {
        const textStyle = { wrap: 'soft', fontWeight: '400', fontStyle: 'italic', paddingTop: 18, paddingRight: 24, paddingBottom: 18, paddingLeft: 24,
            borderTopWidth: 2, borderRightWidth: 2, borderBottomWidth: 2, borderLeftWidth: 2,
            scrollbarWidth: 15, scrollbarHeight: 0, letterSpacing: 0.4, wordSpacing: 0, textIndent: 0, tabSize: 4 };
        const message = { type: 'edit:layout', pageId: 'page-testing', editorId: 'editor-testing', textStyle };
        protocol.validateRelayData('student', 'editor', message, message.pageId);
        protocol.validateRelayData('student', 'editor', { ...message, textStyle: { ...textStyle, color: '#D4E6f7' } }, message.pageId);
        assert.throws(() => protocol.validateRelayData('teacher', 'editor', { ...message, type: 'edit:update', update: 'YQ==' }, message.pageId), errorCode('INVALID_RELAY'));
        for (const change of [{ wrap: 'eval' }, { fontWeight: 'url(https://invalid)' }, { fontStyle: 'position:absolute' }, { paddingLeft: -1 },
            { borderLeftWidth: 257 }, { scrollbarWidth: -1 }, { scrollbarHeight: Infinity }, { tabSize: 0 }, { letterSpacing: 2001 },
            { color: 'var(--private)' }, { color: '#ffffff00' }, { color: 'url(https://invalid)' }, { color: ['#123456'] },
            { transform: 'scale(0)' }, { onerror: 'alert(1)' }]) {
            assert.throws(() => protocol.validateRelayData('student', 'editor', { ...message, textStyle: { ...textStyle, ...change } }, message.pageId), errorCode('INVALID_RELAY'));
        }
    });
    it('allows only bounded teacher splitter resizing with an exact command shape', () => {
        const command = { id: 'resize-command-testing', pageId: 'page-testing', nodeId: 42, action: 'resize', target: 'safe-sash-hash', x: 0.5 };
        for (const x of [0, 0.125, 0.5, 1]) protocol.validateRelayData('teacher', 'command', { ...command, x }, 'page-testing');
        assert.throws(() => protocol.validateRelayData('student', 'command', command, 'page-testing'), errorCode('INVALID_RELAY'));
        for (const change of [{ x: -0.01 }, { x: 1.01 }, { x: Infinity }, { x: NaN }, { x: '0.5' }, { x: null }, { x: undefined },
            { target: '' }, { target: undefined }, { target: 'x'.repeat(33) }, { target: 42 }, { y: 0 }, { value: 'script' },
            { html: '<script>run()</script>' }, { onclick: 'run()' }, { action: 'eval' }, { action: 'delete' }, { pageId: 'old-page' }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...command, ...change }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
    });
    it('allows bounded teacher text annotations and clearing, rejecting malformed anchors and executable options', () => {
        const annotation = { startNodeId: 12, endNodeId: 14, startOffset: 2, endOffset: 9,
            quote: '从输出固定内容开始', text: '先看这里', noteOpen: true, offsetX: 18.5, offsetY: -72 };
        const command = { id: 'annotation-command', pageId: 'page-testing', nodeId: 1, action: 'annotate', annotationId: 'note-testing-1', annotation };
        protocol.validateRelayData('teacher', 'command', command, 'page-testing');
        protocol.validateRelayData('teacher', 'command', { ...command, annotation: null }, 'page-testing');
        protocol.validateRelayData('teacher', 'command', { ...command, annotation: { ...annotation, text: '' } }, 'page-testing');
        protocol.validateRelayData('teacher', 'command', { ...command, annotation: { ...annotation, noteOpen: false, text: '' } }, 'page-testing');
        // Existing notes remain valid without dimensions; resized notes use bounded CSS pixels.
        for (const dimensions of [{ width: 36 }, { height: 36 }, { width: 960, height: 800 }, { width: 320.5, height: 180.25 }]) {
            protocol.validateRelayData('teacher', 'command', { ...command, annotation: { ...annotation, ...dimensions } }, 'page-testing');
        }
        // HTML-looking content is permitted as inert note text; no HTML/style fields are accepted.
        protocol.validateRelayData('teacher', 'command', { ...command, annotation: { ...annotation, text: '<img onerror="alert(1)">' } }, 'page-testing');
        for (const change of [
            { startNodeId: 0 }, { endNodeId: -1 }, { startNodeId: '12' }, { endNodeId: 1.5 },
            { startOffset: -1 }, { endOffset: 1_000_001 }, { startOffset: 0.5 },
            { endNodeId: 12, endOffset: 2 }, { endNodeId: 12, endOffset: 1 },
            { quote: '' }, { quote: ' \n ' }, { quote: 'x'.repeat(4001) }, { text: 'x'.repeat(1001) },
            { text: null }, { noteOpen: undefined }, { noteOpen: null }, { noteOpen: 'true' }, { noteOpen: 1 },
            { offsetX: Infinity }, { offsetY: NaN }, { offsetX: '5' }, { offsetY: 10001 },
            { width: 35.99 }, { width: 960.01 }, { height: 35.99 }, { height: 800.01 },
            { width: Infinity }, { width: NaN }, { width: '300' }, { width: null }, { height: -Infinity }, { height: '180' }, { height: false },
            { html: '<script>alert(1)</script>' }, { style: 'position:fixed' }, { onclick: 'run()' },
        ]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', {
                ...command, annotation: { ...annotation, ...change },
            }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        for (const invalidAnnotation of [undefined, [], 'text', 5]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...command, annotation: invalidAnnotation }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        for (const change of [{ target: 'node' }, { value: 'text' }, { x: 1 }, { script: 'run()' }, { pageId: 'old-page' },
            { annotationId: undefined }, { annotationId: '' }, { annotationId: 'short' }, { annotationId: 1 },
            { annotationId: 'note<script>' }, { annotationId: 'x'.repeat(97) }]) {
            assert.throws(() => protocol.validateRelayData('teacher', 'command', { ...command, ...change }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        for (const value of [annotation, null]) {
            assert.throws(() => protocol.validateRelayData('student', 'command', { ...command, annotation: value }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
    });
    it('allows bounded child-frame display packets only from the learner, without nesting or actions', () => {
        const id = '0123456789abcdef0123456789abcdef';
        const packets = [
            { type: 'rrweb', sequence: 1, event: { type: 2, data: { node: {} } } },
            { type: 'rrweb-batch', sequence: 2, events: [{ type: 3, data: {} }] },
            { type: 'rrweb-chunk', sequence: 3, id: 'chunk-id', index: 0, total: 1, chunk: 'part', encoding: 'json' },
        ];
        for (const packet of packets) {
            const data = { type: 'frame', id, packet };
            protocol.validateRelayData('student', 'mirror', data, 'page-testing');
            assert.throws(() => protocol.validateRelayData('teacher', 'mirror', data, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        const removal = { type: 'frame-remove', id };
        protocol.validateRelayData('student', 'mirror', removal, 'page-testing');
        assert.throws(() => protocol.validateRelayData('teacher', 'mirror', removal, 'page-testing'), errorCode('INVALID_RELAY'));
        for (const packet of [{ type: 'frame', id, packet: packets[0] }, removal, { type: 'edit:update', update: 'YQ==' },
            { type: 'command', action: 'click' }, { ...packets[0], sequence: -1 }, { ...packets[1], events: Array(257).fill({}) },
            { ...packets[2], total: 1025 }, { ...packets[2], index: 1 }, { ...packets[2], chunk: 'x'.repeat(128 * 1024 + 1) },
            { ...packets[2], encoding: 'html' }, null, [], 'script']) {
            assert.throws(() => protocol.validateRelayData('student', 'mirror', { type: 'frame', id, packet }, 'page-testing'), errorCode('INVALID_RELAY'));
        }
        for (const invalidId of ['', 'x'.repeat(129), 'frame[secret]', '../frame', 'frame with spaces']) {
            assert.throws(() => protocol.validateRelayData('student', 'mirror', { type: 'frame', id: invalidId, packet: packets[0] },
                'page-testing'), errorCode('INVALID_RELAY'));
        }
        assert.throws(() => protocol.validateRelayData('student', 'mirror', { ...removal, packet: packets[0] }, 'page-testing'), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateRelayData('student', 'mirror', { type: 'frame', id, packet: packets[0], script: 'run()' },
            'page-testing'), errorCode('INVALID_RELAY'));
        assert.throws(() => protocol.validateShareMessage({ type: 'relay', sessionId: 'session-testing', pageId: 'page-testing',
            kind: 'mirror', data: { type: 'frame', id, packet: { ...packets[0], event: { text: 'x'.repeat(384 * 1024) } } } }),
        errorCode('MESSAGE_TOO_LARGE'));
    });
    it('enforces the connection byte budget before JSON parsing while preserving unrestricted routes', async () => {
        const source = fs.readFileSync(path.join(root, 'framework/framework/server.ts'), 'utf8');
        const start = source.indexOf('conn.onmessage = async (e) => {');
        const end = source.indexOf('\n            } else ctx.body = stream;', start);
        assert.ok(start > 0 && end > start);
        const body = source.slice(start, end);
        let parses = 0;
        const factory = loadFromSource(`module.exports = (h, conn, clean) => {
            let lastHeartbeat = 0; const logger = { error() {} }; ${body} return conn.onmessage;
        };`, { JSON: { parse(value) { parses++; return JSON.parse(value); } } });
        const frames = []; const closes = []; let cleaned = 0;
        const h = { maxMessageBytes: 32, message: (frame) => frames.push(frame) };
        const conn = { close: (...args) => closes.push(args), send() {} };
        const onmessage = factory(h, conn, async () => { cleaned++; });
        await onmessage({ data: 'x'.repeat(33) });
        assert.equal(parses, 0); assert.equal(cleaned, 1); assert.equal(closes[0][0], 1009); assert.equal(frames.length, 0);
        await onmessage({ data: '{"value":"ok"}' });
        assert.equal(parses, 1); assert.equal(frames[0].value, 'ok');
        delete h.maxMessageBytes;
        await onmessage({ data: JSON.stringify({ value: 'x'.repeat(1000) }) });
        assert.equal(parses, 2); assert.equal(frames[1].value.length, 1000); assert.equal(closes.length, 1);
    });
});

function loadFromSource(source, globals = {}) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code,
        { module, exports: module.exports, Date, Buffer, ...globals });
    return module.exports;
}

describe('live share durable session broker', () => {
    it('grants bind authorized user, domain and exact page', async () => {
        const token = await model.issuePageGrant(10, 'class-a', '/d/class-a/p/1');
        assert.equal(await model.verifyPageGrant(10, 'class-a', token, '/d/class-a/p/1'), true);
        for (const args of [[11, 'class-a', '/d/class-a/p/1'], [10, 'class-b', '/d/class-a/p/1'], [10, 'class-a', '/d/class-a/p/2']]) {
            assert.equal(await model.verifyPageGrant(args[0], args[1], token, args[2]), false);
        }
        assert.equal(await model.verifyPageGrant(10, 'class-a', token, '/d/class-a/p/1', Date.now() + protocol.LIVE_SHARE_GRANT_MS + 1), false);
        const rootToken = await model.issuePageGrant(10, 'class-a', '/home/profile');
        assert.equal(await model.verifyPageGrant(10, 'class-a', rootToken, '/home/profile'), true);
        assert.equal(await model.verifyPageGrant(10, 'class-b', rootToken, '/home/profile'), false);
        await assert.rejects(model.issuePageGrant(10, 'class-a', '/d/other'), errorCode('UNSUPPORTED_PAGE'));
    });
    it('renews only an unexpired current-page grant after rechecking classroom scope', async () => {
        const now = Date.now();
        const student = await peer(10); const teacher = await peer(2);
        for (const item of [student, teacher]) {
            const token = await model.issuePageGrant(item.uid, item.domainId, item.url, now);
            const renewAt = now + protocol.LIVE_SHARE_GRANT_MS - 1000;
            assert.equal(await model.renewPageGrant(item, token, renewAt), true);
            assert.equal(await model.verifyPageGrant(item.uid, item.domainId, token, item.url, now + protocol.LIVE_SHARE_GRANT_MS + 1000), true);
            assert.equal(await model.renewPageGrant({ ...item, url: '/d/class-a/p/other' }, token, renewAt), false);
            assert.equal(await model.renewPageGrant({ ...item, domainId: 'class-b', url: '/d/class-b/p/1000' }, token, renewAt), false);
            assert.equal(await model.renewPageGrant({ ...item, url: '' }, token, renewAt), false);
            assert.equal(await model.renewPageGrant(item, 'missing-token-testing', renewAt), false);
            assert.equal(await model.renewPageGrant(item, token, renewAt + protocol.LIVE_SHARE_GRANT_MS + 1), false);
        }
        const token = await model.issuePageGrant(10, student.domainId, student.url, now);
        assert.equal(await model.renewPageGrant({ ...student, uid: 11 }, token, now + 1000), false);
        await workspaceStudents.updateOne({ uid: 10 }, { $set: { status: 'disabled' } });
        await assert.rejects(model.renewPageGrant(student, token, now + 1000), errorCode('FORBIDDEN'));
        assert.equal(+(await database.collection('live.share.grant').findOne({ _id: token })).expiresAt, now + protocol.LIVE_SHARE_GRANT_MS);
    });
    it('starts one selected room, resumes idempotently, and switches without affecting another learner', async () => {
        const teacher = await peer(2); await peer(10); await peer(11);
        const events = []; const emit = (event) => events.push(event);
        const session = await model.startSession(teacher, 10, undefined, emit);
        assert.deepEqual(events.map((event) => event.uid).sort((a, b) => a - b), [2, 10]);
        const resumed = await model.startSession(teacher, 10, undefined, emit);
        assert.equal(resumed._id, session._id);
        const next = await model.startSession(teacher, 11, undefined, emit);
        assert.notEqual(next._id, session._id);
        assert.equal((await model.sessions.findOne({ _id: session._id })).active, false);
        assert.equal(await model.sessions.countDocuments({ teacherUid: 2, active: true }), 1);
        assert.equal(events.filter((event) => event.uid === 10 && event.message.type === 'ended').length, 1);
    });
    it('lists only own workspace learners and excludes disabled students without per-student permission queries', async () => {
        await peer(10); await peer(12, { domainId: 'other', workspaceId: 'b' });
        const list = await model.listStudents(2, 'class-a');
        assert.deepEqual(Array.from(list, (entry) => entry.uid).sort((a, b) => a - b), [10, 11]);
        assert.equal(list.find((entry) => entry.uid === 10).online, true);
        await workspaceStudents.updateOne({ uid: 10 }, { $set: { status: 'disabled' } });
        assert.equal((await model.listStudents(2, 'class-a')).some((entry) => entry.uid === 10), false);
    });
    it('enforces exclusive student sharing atomically under concurrent teachers', async () => {
        const one = await peer(2); const two = await peer(3); await peer(10);
        const outcomes = await Promise.allSettled([model.startSession(one, 10, undefined, () => {}), model.startSession(two, 10, undefined, () => {})]);
        assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(await model.sessions.countDocuments({ studentUid: 10, active: true }), 1);
        assert.equal(outcomes.find((result) => result.status === 'rejected').reason.code, 'BUSY');
    });
    it('rejects another workspace, stale presence and independent server instances', async () => {
        const teacher = await peer(2);
        await peer(12, { domainId: 'other', workspaceId: 'b' });
        await assert.rejects(model.startSession(teacher, 12, undefined, () => {}), errorCode('OFFLINE'));
        await peer(10, { serverId: 'other-instance' });
        await assert.rejects(model.startSession(teacher, 10, undefined, () => {}), errorCode('DIFFERENT_SERVER'));
        const student = await peer(10); await model.disconnectPresence(student);
        await assert.rejects(model.startSession(teacher, 10, undefined, () => {}), errorCode('OFFLINE'));
    });
    it('ends on removal/disabled membership without trusting cached teacher privileges', async () => {
        const teacher = await peer(2); await peer(10);
        const session = await model.startSession(teacher, 10, undefined, () => {});
        await memberships.updateOne({ domainId: 'class-a', uid: 10 }, { $set: { join: false, blockedByStudentManagement: true } });
        await assert.rejects(model.refreshSession(session, () => {}), errorCode('FORBIDDEN'));
        assert.equal((await model.sessions.findOne({ _id: session._id })).active, false);
        await memberships.updateOne({ domainId: 'class-a', uid: 10 }, { $set: { join: true, blockedByStudentManagement: false } });
        await workspaceMembers.updateOne({ uid: 2 }, { $set: { status: 'disabled' } });
        await assert.rejects(model.authorizePair(2, 10, 'class-a'), errorCode('FORBIDDEN'));
    });
    it('page reconnection replaces only that tab and rejects old commands', async () => {
        const teacher = await peer(2); const old = await peer(10);
        const session = await model.startSession(teacher, 10, undefined, () => {});
        await peer(10, { pageId: 'new-page-testing', connectionId: 'new-connection-testing', domainId: 'class-b' });
        await model.disconnectPresence(old);
        const next = await model.refreshSession(session, () => {});
        assert.equal(next.pageId, 'new-page-testing');
        assert.equal(next.domainId, 'class-b');
        assert.throws(() => protocol.authorizeRelay(next, 2, teacher.tabId, session.pageId, 'command'), errorCode('STALE_PAGE'));
        assert.equal((await model.livePresence(10, old.tabId)).connected, true);
    });
    it('follows the selected learner\'s foreground tab on the same device and never another learner or device', async () => {
        const teacher = await peer(2); const student = await peer(10);
        const session = await model.startSession(teacher, 10, undefined, () => {});
        const events = []; const emit = (event) => events.push(event);
        const second = await peer(10, { tabId: 'second-tab-testing', pageId: 'second-page-testing', domainId: 'class-b' });
        const followed = await model.followStudentTab(second, emit, undefined, true);
        assert.equal(followed._id, session._id); assert.equal(followed.studentTabId, second.tabId);
        assert.equal(followed.pageId, second.pageId); assert.equal(followed.domainId, 'class-b');
        assert.equal(events.find((event) => event.message.type === 'ended').tabId, student.tabId);
        assert.equal(events.some((event) => event.uid === 2 && event.message.type === 'ended'), false);
        assert.equal(await model.refreshSession(session, emit), null, 'a stale old-tab refresh cannot overwrite the new tab/page');
        assert.equal((await model.sessions.findOne({ _id: session._id })).pageId, second.pageId);
        const otherDevice = await peer(10, { tabId: 'other-device-tab', deviceId: 'other-device-testing' });
        assert.equal(await model.followStudentTab(otherDevice, emit), null);
        const otherStudent = await peer(11, { deviceId: second.deviceId });
        assert.equal(await model.followStudentTab(otherStudent, emit), null);
        await memberships.updateOne({ uid: 10, domainId: 'class-a' }, { $set: { join: false } });
        const removedTab = await peer(10, { tabId: 'removed-domain-tab' });
        await assert.rejects(model.followStudentTab(removedTab, emit, undefined, true), errorCode('FORBIDDEN'));
        assert.equal((await model.sessions.findOne({ _id: session._id })).studentTabId, second.tabId);
    });
    it('lists and follows authorized Scratch and personal pages without leaving the selected workspace or device', async () => {
        await memberships.insertMany([2, 10, 11].map((uid) => ({ uid, domainId: 'scratch', join: true,
            role: uid === 2 ? 'teacher' : 'default' })));
        const teacher = await peer(2);
        const student = await peer(10, { domainId: 'scratch', url: '/d/scratch/scratch/works', title: '我的作品' });
        assert.equal((await model.listStudents(2, 'class-a')).find((entry) => entry.uid === 10).online, true);
        const session = await model.startSession(teacher, 10, undefined, () => {});
        assert.equal(session.domainId, 'scratch');
        const personal = await peer(10, { tabId: 'personal-tab-testing', pageId: 'personal-page-testing',
            domainId: 'class-b', url: '/d/class-b/home/profile', title: '个人中心' });
        const followed = await model.followStudentTab(personal, () => {}, undefined, true);
        assert.equal(followed._id, session._id);
        assert.equal(followed.studentTabId, personal.tabId);
        assert.equal(followed.domainId, 'class-b');
        const otherDevice = await peer(10, { tabId: 'device-two-testing', deviceId: 'other-device-testing', url: '/user/10' });
        assert.equal(await model.followStudentTab(otherDevice, () => {}), null);
        const foreign = await peer(10, { tabId: 'foreign-tab-testing', domainId: 'other', workspaceId: 'b', url: '/d/other/home' });
        await assert.rejects(model.followStudentTab(foreign, () => {}, undefined, true), errorCode('FORBIDDEN'));
        assert.equal((await model.sessions.findOne({ _id: session._id })).studentTabId, personal.tabId);
        assert.equal(student.deviceId, personal.deviceId);
    });
});

describe('live share websocket integration', () => {
    const sharedContestId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const sharedRecordId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const sharedContestPages = [
        [`/contest/${sharedContestId}`, 'contest_detail.html'],
        [`/contest/${sharedContestId}/problems`, 'contest_problemlist.html'],
        [`/p/1000?tid=${sharedContestId}`, 'problem_detail.html'],
        [`/p/1000/submit?tid=${sharedContestId}`, 'problem_submit.html'],
        [`/contest/${sharedContestId}/scoreboard/html`, 'contest_scoreboard.html'],
        [`/record/${sharedRecordId}?tid=${sharedContestId}`, 'record_detail.html'],
    ];
    // This is the state after resolveContestEntry has authorized an all-domain
    // contest: storage/user are source-scoped, but the visible URL is entry-scoped.
    const sharedContestPage = (uid, route, template) => {
        const url = new URL(`/d/class-a${route}`, 'https://school.test');
        url.searchParams.set('entryDomainId', 'class-a');
        const contest = Object.freeze({ docId: sharedContestId, domainId: 'class-b', allDomains: true, pids: [1000] });
        return {
            user: Object.freeze({ _id: uid, perm: 0n, _dudoc: Object.freeze({ join: false }), hasPriv: () => true }),
            domain: rooms[1], contestEntryContext: { domain: rooms[0], contest },
            args: { domainId: 'class-b', entryDomainId: 'class-a', tid: sharedContestId }, session: {},
            UiContext: { domainId: 'class-a', domain: rooms[0] },
            request: { method: 'GET', originalPath: url.pathname, query: Object.fromEntries(url.searchParams) },
            context: { request: { querystring: url.search.slice(1) } },
            response: { status: 200, template, body: { tdoc: contest } },
            url: (_name, options) => `/d/${options.domainId}/live-share/conn`,
        };
    };
    const renderedUrl = (handler) => `${handler.request.originalPath}?${handler.context.request.querystring}`;

    it('grants shared contest pages in their authorized entry classroom without adding source-domain permissions', async () => {
        await memberships.deleteMany({ domainId: 'class-b', uid: { $in: [2, 10] } });
        for (const uid of [2, 10]) {
            for (const [route, template] of sharedContestPages) {
                const page = sharedContestPage(uid, route, template);
                const sourceUser = page.user; const sourceContest = page.response.body.tdoc;
                await handlers.injectLiveShare(page);
                const config = page.UiContext.liveShare;
                assert.ok(config?.pageGrant, `${uid}: ${route}`);
                assert.equal(config.domainId, 'class-a');
                assert.equal(config.socketUrl, '/d/class-a/live-share/conn');
                assert.equal(config.canTeach, uid === 2);
                assert.equal(await model.verifyPageGrant(uid, 'class-a', config.pageGrant, renderedUrl(page)), true);
                assert.equal(await model.verifyPageGrant(uid, 'class-b', config.pageGrant, renderedUrl(page)), false);
                assert.equal(page.domain._id, 'class-b', 'contest storage remains in its source domain');
                assert.equal(page.args.domainId, 'class-b');
                assert.equal(page.user, sourceUser); assert.equal(page.user.perm, 0n);
                assert.equal(page.response.body.tdoc, sourceContest);
            }
        }
        assert.equal(await memberships.countDocuments({ domainId: 'class-b', uid: { $in: [2, 10] } }), 0);
        await assert.rejects(model.studentScope(10, 'class-b'), errorCode('FORBIDDEN'));
        await assert.rejects(model.teacherScope(2, 'class-b'), errorCode('FORBIDDEN'));
    });

    it('keeps the same assisted session and bidirectional relay through shared contest detail, questions, submit, scoreboard and records', async () => {
        await memberships.deleteOne({ domainId: 'class-b', uid: 10 });
        const teacher = connection(2); const student = connection(10); const other = connection(11);
        const initial = sharedContestPage(10, ...sharedContestPages[0]); await handlers.injectLiveShare(initial);
        assert.ok(initial.UiContext.liveShare?.pageGrant);
        await hello(teacher, 2); await hello(student, 10, {
            pageGrant: initial.UiContext.liveShare.pageGrant, url: renderedUrl(initial), title: '周赛',
        }); await hello(other, 11);
        await teacher.instance.message({ type: 'list' });
        assert.equal(teacher.sent.find((message) => message.type === 'students').students.find((entry) => entry.uid === 10).online, true);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const original = teacher.sent.find((message) => message.type === 'started'); assert.ok(original);
        const connectionId = student.instance.peer.connectionId;
        for (let index = 0; index < sharedContestPages.length; index++) {
            const [route, template] = sharedContestPages[index];
            const page = sharedContestPage(10, route, template); await handlers.injectLiveShare(page);
            assert.ok(page.UiContext.liveShare?.pageGrant, route);
            const pageId = `contest-page-${index}-testing`;
            await student.instance.message({ type: 'page', pageId, domainId: page.UiContext.liveShare.domainId,
                pageGrant: page.UiContext.liveShare.pageGrant, url: renderedUrl(page), title: route, visible: true }); await settle();
            const started = teacher.sent.filter((message) => message.type === 'started').at(-1);
            assert.equal(started.sessionId, original.sessionId); assert.equal(started.pageId, pageId);
            assert.equal(started.pageUrl, renderedUrl(page));
            const session = await model.sessions.findOne({ _id: original.sessionId });
            assert.equal(session.domainId, 'class-a'); assert.equal(session.active, true);
            await student.instance.message({ type: 'relay', sessionId: original.sessionId, pageId, kind: 'mirror',
                data: { type: 'rrweb', sequence: index, event: { type: 4, data: { width: 1440, height: 900 } } } }); await settle();
            assert.ok(teacher.sent.some((message) => message.type === 'relay' && message.pageId === pageId && message.kind === 'mirror'));
            await teacher.instance.message({ type: 'relay', sessionId: original.sessionId, pageId, kind: 'command',
                data: { id: `contest-click-${index}`, pageId, nodeId: 1, action: 'click' } }); await settle();
            assert.ok(student.sent.some((message) => message.type === 'relay' && message.data?.id === `contest-click-${index}`));
        }
        assert.equal(student.instance.peer.connectionId, connectionId);
        assert.equal(student.closed.length, 0); assert.equal(teacher.closed.length, 0);
        assert.equal(student.sent.some((message) => message.type === 'error'), false, JSON.stringify(student.sent));
        assert.equal(teacher.sent.some((message) => message.type === 'error'), false, JSON.stringify(teacher.sent));
        assert.equal(other.sent.some((message) => message.type === 'relay'), false);
        await assert.rejects(model.studentScope(10, 'class-b'), errorCode('FORBIDDEN'));
    });

    it('does not trust entry-domain query/UI fields or failed contest responses to grant sharing', async () => {
        await memberships.deleteOne({ domainId: 'class-b', uid: 10 });
        for (const prefix of ['class-a', 'class-b', 'other']) {
            const forged = sharedContestPage(10, `/contest/${sharedContestId}`, 'contest_detail.html');
            delete forged.contestEntryContext;
            forged.request.originalPath = `/d/${prefix}/contest/${sharedContestId}`;
            await handlers.injectLiveShare(forged);
            assert.equal(forged.UiContext.liveShare, undefined, `query/UI cannot authorize ${prefix}`);
        }
        for (const response of [{ status: 403 }, { status: 404 }, { redirect: '/login' }, { template: undefined }]) {
            const page = sharedContestPage(10, `/contest/${sharedContestId}`, 'contest_detail.html');
            Object.assign(page.response, response); await handlers.injectLiveShare(page);
            assert.equal(page.UiContext.liveShare, undefined, JSON.stringify(response));
        }
        const post = sharedContestPage(10, '/p/1000/submit', 'problem_submit.html');
        post.request.method = 'POST'; await handlers.injectLiveShare(post);
        assert.equal(post.UiContext.liveShare, undefined, 'posting a solution cannot grant a new rendered page');
        await memberships.updateOne({ domainId: 'class-a', uid: 10 }, { $set: { join: false } });
        const removed = sharedContestPage(10, `/contest/${sharedContestId}`, 'contest_detail.html');
        await handlers.injectLiveShare(removed);
        assert.equal(removed.UiContext.liveShare, undefined, 'entry membership is still checked freshly');
        assert.equal(await model.grants.countDocuments({ uid: 10 }), 0);
    });

    it('binds global daily quiz pages to an actually joined classroom without granting foreign-domain access', async () => {
        const make = (path = '/daily-quiz', uid = 10) => ({
            user: { _id: uid, hasPriv: () => true }, domain: rooms.find((room) => room._id === 'system'),
            session: {}, UiContext: {}, request: { method: 'GET', originalPath: path },
            context: { request: { querystring: 'return=%2Fd%2Fclass-a%2Fp' } },
            response: { status: 200, template: 'daily_quiz.html' },
            url: (_name, options) => `/d/${options.domainId}/live-share/conn`,
        });
        const quiz = make(); await handlers.injectLiveShare(quiz);
        assert.equal(quiz.UiContext.liveShare.canTeach, false);
        assert.equal(quiz.UiContext.liveShare.socketUrl, '/d/class-a/live-share/conn');
        const url = '/daily-quiz?return=%2Fd%2Fclass-a%2Fp';
        assert.equal(await model.verifyPageGrant(10, 'class-a', quiz.UiContext.liveShare.pageGrant, url), true);
        assert.equal(await model.verifyPageGrant(11, 'class-a', quiz.UiContext.liveShare.pageGrant, url), false);
        assert.equal(await model.verifyPageGrant(10, 'class-b', quiz.UiContext.liveShare.pageGrant, url), false);
        assert.equal(await model.verifyPageGrant(10, 'class-a', quiz.UiContext.liveShare.pageGrant, '/p'), false);
        const quizSocket = connection(10); await quizSocket.instance.prepare();
        await quizSocket.instance.message({ type: 'hello', tabId: 'quiz-tab-testing', pageId: 'quiz-page-testing',
            deviceId: 'quiz-device-testing', pageGrant: quiz.UiContext.liveShare.pageGrant, url, title: '每日问答', visible: true });
        assert.equal(quizSocket.sent.find((message) => message.type === 'ready')?.canTeach, false);
        const teacher = connection(2); await hello(teacher, 2);
        await teacher.instance.message({ type: 'start', studentUid: 10, tabId: 'quiz-tab-testing' });
        await settle();
        assert.ok(teacher.sent.some((message) => message.type === 'started'), 'a teacher can start sharing the quiz tab');
        const explicit = make('/d/system/daily-quiz'); await handlers.injectLiveShare(explicit);
        assert.equal(explicit.UiContext.liveShare, undefined, 'an explicit unjoined domain never falls back');
        const denied = make(); denied.response.status = 403; await handlers.injectLiveShare(denied);
        assert.equal(denied.UiContext.liveShare, undefined, 'an unauthorized HTTP response never gets a page grant');
        await workspaceStudents.updateOne({ uid: 10 }, { $set: { status: 'disabled' } });
        const removed = make(); await handlers.injectLiveShare(removed);
        assert.equal(removed.UiContext.liveShare, undefined, 'disabled students cannot use global-page fallback');
    });

    it('injects a page-bound learner grant only after an authorized rendered GET response', async () => {
        const router = new Router();
        handlers.apply({ Connection: (name, route) => router.ws(route, undefined, name),
            Route(name, route) { assert.equal(name, 'assistant_desktop_stop'); assert.equal(route, '/live-share/desktop-stop'); }, on() {} });
        const make = (uid, path = '/d/class-a/p/1000') => ({
            user: { _id: uid, hasPriv: () => true }, domain: rooms[0], session: {}, UiContext: {},
            request: { method: 'get', originalPath: path }, context: { request: { querystring: 'tid=contest' } },
            response: { status: 200, template: 'problem_detail.html' },
            url: (name, options) => `/d/${options.domainId}${router.url(name)}`,
        });
        const student = make(10); await handlers.injectLiveShare(student);
        assert.equal(student.UiContext.liveShare.canTeach, false);
        assert.equal(student.UiContext.liveShare.socketUrl, '/d/class-a/live-share/conn');
        assert.equal(await model.verifyPageGrant(10, 'class-a', student.UiContext.liveShare.pageGrant,
            '/d/class-a/p/1000?tid=contest'), true);
        const teacher = make(2, '/manage'); await handlers.injectLiveShare(teacher);
        assert.equal(teacher.UiContext.liveShare.canTeach, true);
        assert.equal(await model.verifyPageGrant(2, 'class-a', teacher.UiContext.liveShare.pageGrant, '/manage?tid=contest'), true);
        assert.equal(teacher.UiContext.liveShare.socketUrl, '/d/class-a/live-share/conn');
        for (const path of ['/home', '/home/profile', '/home/domain', '/home/messages', '/user/10',
            '/contest/abc', '/contest/abc/problems', '/contest/abc/scoreboard/html']) {
            const page = make(10, path); await handlers.injectLiveShare(page);
            assert.ok(page.UiContext.liveShare?.pageGrant, path);
            assert.equal(await model.verifyPageGrant(10, 'class-a', page.UiContext.liveShare.pageGrant,
                `${path}?tid=contest`), true, path);
        }
        for (const path of ['/login', '/user/sudo', '/register/secret', '/home/changeMail/secret']) {
            const privatePage = make(10, path); await handlers.injectLiveShare(privatePage);
            assert.equal(privatePage.UiContext.liveShare, undefined);
        }
        const secret = make(10, '/home/security'); secret.context.request.querystring = 'token=private';
        await handlers.injectLiveShare(secret); assert.equal(secret.UiContext.liveShare, undefined);
        const json = make(10, '/home'); delete json.response.template; await handlers.injectLiveShare(json);
        assert.equal(json.UiContext.liveShare, undefined);
        const post = make(10, '/home/profile'); post.request.method = 'post'; await handlers.injectLiveShare(post);
        assert.equal(post.UiContext.liveShare, undefined);
        await memberships.insertMany([2, 10].map((uid) => ({ uid, domainId: 'scratch', join: true,
            role: uid === 2 ? 'teacher' : 'default' })));
        const scratch = make(10, '/d/scratch/scratch/works'); scratch.domain = rooms.find((room) => room._id === 'scratch');
        await handlers.injectLiveShare(scratch); assert.ok(scratch.UiContext.liveShare?.pageGrant);
        assert.equal(scratch.UiContext.liveShare.socketUrl, '/d/scratch/live-share/conn');
        const wrongDomain = make(10, '/d/other/home'); await handlers.injectLiveShare(wrongDomain);
        assert.equal(wrongDomain.UiContext.liveShare, undefined);
        const failed = make(10); failed.response.status = 403; await handlers.injectLiveShare(failed);
        assert.equal(failed.UiContext.liveShare, undefined);
        const sudo = make(2); sudo.session.sudoUid = 2; await handlers.injectLiveShare(sudo);
        assert.equal(sudo.UiContext.liveShare, undefined);
    });
    it('waits for hello, rejects sudo/foreign origins and does not expose a student roster', async () => {
        const teacher = connection(2); await teacher.instance.prepare();
        assert.equal(teacher.sent.length, 0);
        const foreign = connection(2); foreign.instance.request.headers.origin = 'https://wrong.test';
        await assert.rejects(foreign.instance.prepare(), errorCode('ORIGIN'));
        const sudo = connection(2); sudo.instance.session.sudoUid = 2;
        await assert.rejects(sudo.instance.prepare(), errorCode('FORBIDDEN'));
        const student = connection(10); await hello(student, 10);
        await student.instance.message({ type: 'list' });
        assert.equal(student.sent.at(-1).code, 'FORBIDDEN');
    });
    it('changes a granted page and classroom on the same connection while retaining the assistance room', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const old = teacher.sent.find((message) => message.type === 'started');
        const connectionId = student.instance.peer.connectionId;
        const url = '/d/class-b/ide';
        const pageGrant = await model.issuePageGrant(10, 'class-b', url);
        await student.instance.message({ type: 'page', pageId: 'new-ide-page-testing', domainId: 'class-b', pageGrant,
            url, title: '在线 IDE', visible: true }); await settle();
        assert.equal(student.closed.length, 0);
        assert.equal(student.instance.peer.connectionId, connectionId);
        const started = teacher.sent.filter((message) => message.type === 'started').at(-1);
        assert.equal(started.sessionId, old.sessionId);
        assert.equal(started.pageId, 'new-ide-page-testing');
        assert.equal(started.pageUrl, url);
        assert.equal((await model.sessions.findOne({ _id: old.sessionId })).domainId, 'class-b');
        await student.instance.message({ type: 'relay', sessionId: old.sessionId, pageId: old.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence: 1, event: { type: 3, data: {} } } });
        assert.equal(student.sent.at(-1).code, 'STALE_PAGE');
    });
    it('correlates page acknowledgments and temporary failures for safe latest-only retry', async () => {
        const student = connection(10); await hello(student, 10);
        const url = '/d/class-a/ide';
        const pageGrant = await model.issuePageGrant(10, 'class-a', url);
        const payload = { type: 'page', requestId: 'page-request-testing', pageId: 'new-ide-page-testing',
            domainId: 'class-a', pageGrant, url, title: '在线 IDE', visible: true };
        const accept = student.instance.limiter.accept.bind(student.instance.limiter);
        student.instance.limiter.accept = () => { throw new protocol.LiveShareError('RATE_LIMIT', '稍候'); };
        await student.instance.message(payload);
        assert.equal(student.sent.at(-1).code, 'RATE_LIMIT');
        assert.equal(student.sent.at(-1).operation, 'page');
        assert.equal(student.sent.at(-1).requestId, payload.requestId);
        assert.equal(student.instance.peer.pageId, 'page-10-testing');
        student.instance.limiter.accept = accept;
        const process = student.instance.processMessage;
        try {
            student.instance.processMessage = async () => { throw new Error('temporary database failure'); };
            await student.instance.message(payload);
            assert.equal(student.sent.at(-1).code, 'UNAVAILABLE');
            assert.equal(student.sent.at(-1).operation, 'page');
            assert.equal(student.sent.at(-1).requestId, payload.requestId);
        } finally { student.instance.processMessage = process; }
        await student.instance.message(payload);
        assert.equal(student.sent.at(-1).type, 'page-ready');
        assert.equal(student.sent.at(-1).requestId, payload.requestId);
        assert.equal(student.sent.at(-1).pageId, payload.pageId);
        assert.equal(student.closed.length, 0);
        assert.throws(() => protocol.validateShareMessage({ ...payload, requestId: 'invalid id' }), errorCode('INVALID_PAGE'));
    });
    it('heartbeats renew only the current verified page token, throttled hourly and cleared while navigating', async () => {
        const student = connection(10); await hello(student, 10);
        const grants = database.collection('live.share.grant');
        const original = await grants.findOne({ uid: 10 });
        const nearExpiry = new Date(Date.now() + 10000);
        await grants.updateOne({ _id: original._id }, { $set: { expiresAt: nearExpiry } });
        await student.instance.message({ type: 'pulse', visible: true });
        assert.equal(+(await grants.findOne({ _id: original._id })).expiresAt, +nearExpiry);
        student.instance.lastGrantRenewal = 0;
        await student.instance.message({ type: 'pulse', visible: true });
        assert.ok(+(await grants.findOne({ _id: original._id })).expiresAt > Date.now() + protocol.LIVE_SHARE_GRANT_MS - 1000);
        const pageGrant = await model.issuePageGrant(10, 'class-b', '/d/class-b/ide');
        await student.instance.message({ type: 'page', pageId: 'current-page-testing', domainId: 'class-b', pageGrant,
            url: '/d/class-b/ide', title: 'IDE', visible: true });
        await grants.updateMany({ uid: 10 }, { $set: { expiresAt: nearExpiry } });
        student.instance.lastGrantRenewal = 0;
        await student.instance.message({ type: 'pulse', visible: true });
        assert.equal(+(await grants.findOne({ _id: original._id })).expiresAt, +nearExpiry);
        assert.ok(+(await grants.findOne({ _id: pageGrant })).expiresAt > +nearExpiry);
        await student.instance.message({ type: 'page', pageId: 'loading-page-testing', url: '', title: '', visible: true });
        await grants.updateOne({ _id: pageGrant }, { $set: { expiresAt: nearExpiry } });
        student.instance.lastGrantRenewal = 0;
        await student.instance.message({ type: 'pulse', visible: true });
        assert.equal(+(await grants.findOne({ _id: pageGrant })).expiresAt, +nearExpiry);
        assert.equal(student.instance.activePageGrant, undefined);
        assert.equal(student.closed.length, 0);
    });
    it('pauses capture without disconnecting on private/navigation pages and verifies every new page grant', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const old = teacher.sent.find((message) => message.type === 'started');
        await student.instance.message({ type: 'page', pageId: 'private-page-testing', url: '', title: '', visible: true }); await settle();
        assert.equal(student.instance.peer.url, ''); assert.equal(student.instance.peer.visible, false);
        await student.instance.message({ type: 'pulse', visible: true });
        assert.equal(student.instance.peer.visible, false);
        assert.equal(student.closed.length, 0);
        assert.equal((await model.sessions.findOne({ _id: old.sessionId })).active, true);
        await student.instance.message({ type: 'page', pageId: 'forged-page-testing', url: '/d/class-a/manage', title: '管理', visible: true });
        assert.equal(student.sent.at(-1).code, 'UNSUPPORTED_PAGE');
        assert.equal(student.instance.peer.url, '');
        const url = '/d/class-a/home'; const pageGrant = await model.issuePageGrant(10, 'class-a', url);
        await student.instance.message({ type: 'page', pageId: 'resume-page-testing', pageGrant, url, title: '个人中心', visible: true }); await settle();
        assert.equal(teacher.sent.filter((message) => message.type === 'started').at(-1).sessionId, old.sessionId);
        assert.equal(student.instance.peer.visible, true);
    });
    it('keeps a teacher broadcast room across page changes and forbids switching to unauthorized classrooms', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'broadcast:start', studentUids: [10] }); await settle();
        const old = teacher.sent.find((message) => message.type === 'broadcast:started');
        const url = '/d/class-b/contest'; const pageGrant = await model.issuePageGrant(2, 'class-b', url);
        await teacher.instance.message({ type: 'page', domainId: 'class-b', pageId: 'broadcast-page-testing', pageGrant,
            url, title: '比赛', visible: true }); await settle();
        assert.equal(teacher.closed.length, 0);
        const view = student.sent.filter((message) => message.type === 'broadcast:view').at(-1);
        assert.equal(view.sessionId, old.sessionId); assert.equal(view.pageId, 'broadcast-page-testing');
        const forged = await model.issuePageGrant(2, 'other', '/d/other/p/1');
        await teacher.instance.message({ type: 'page', domainId: 'other', pageId: 'forged-page-testing', pageGrant: forged,
            url: '/d/other/p/1', title: '其他课堂', visible: true });
        assert.equal(teacher.sent.at(-1).code, 'FORBIDDEN');
        assert.equal(teacher.instance.peer.domainId, 'class-b');
    });
    it('routes learner events only to the selected teacher and rejects forged direction/session', async () => {
        const teacher = connection(2); const student = connection(10); const other = connection(11);
        await hello(teacher, 2); await hello(student, 10); await hello(other, 11);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const started = teacher.sent.find((message) => message.type === 'started'); assert.ok(started);
        const relay = { type: 'relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence: 1, event: { type: 3, data: {} } } };
        await student.instance.message(relay); await settle();
        assert.equal(teacher.sent.filter((message) => message.type === 'relay').length, 1);
        assert.equal(other.sent.filter((message) => message.type === 'relay').length, 0);
        await other.instance.message(relay); assert.ok(['FORBIDDEN', 'ENDED'].includes(other.sent.at(-1).code));
        await student.instance.message({ ...relay, kind: 'command', data: { id: 'command-testing', pageId: started.pageId, nodeId: 1, action: 'click' } });
        assert.equal(student.sent.at(-1).code, 'FORBIDDEN');
        await student.instance.message({ type: 'stop', sessionId: started.sessionId }); assert.equal(student.sent.at(-1).code, 'FORBIDDEN');
        await teacher.instance.message({ type: 'stop', sessionId: started.sessionId }); await settle();
        assert.equal(teacher.sent.at(-1).type, 'ended'); assert.equal(student.sent.at(-1).type, 'ended');
    });
    it('routes live annotations only to the selected learner and rejects stale pages and learner-authored notes', async () => {
        const teacher = connection(2); const student = connection(10); const other = connection(11);
        await hello(teacher, 2); await hello(student, 10); await hello(other, 11);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const started = teacher.sent.find((message) => message.type === 'started'); assert.ok(started);
        const relay = { type: 'relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'command',
            data: { id: 'annotation-command', pageId: started.pageId, nodeId: 1, action: 'annotate', annotationId: 'note-testing-1', annotation: {
                startNodeId: 2, endNodeId: 2, startOffset: 0, endOffset: 4,
                quote: '重点内容', text: '仔细读这一句', noteOpen: true, offsetX: 24, offsetY: -80,
            } } };
        await teacher.instance.message(relay); await settle();
        assert.equal(student.sent.filter((message) => message.type === 'relay' && message.data?.action === 'annotate').length, 1);
        assert.equal(other.sent.filter((message) => message.type === 'relay').length, 0);
        await teacher.instance.message({ ...relay, data: { ...relay.data, id: 'annotation-command-2', annotationId: 'note-testing-2',
            annotation: { ...relay.data.annotation, text: '第二处重点' } } }); await settle();
        const firstNotes = student.sent.filter((message) => message.type === 'relay' && message.data?.action === 'annotate');
        assert.deepEqual(firstNotes.map((message) => message.data.annotationId), ['note-testing-1', 'note-testing-2']);
        await student.instance.message(relay);
        assert.equal(student.sent.at(-1).code, 'FORBIDDEN');
        await teacher.instance.message({ ...relay, pageId: 'old-page', data: { ...relay.data, pageId: 'old-page' } });
        assert.equal(teacher.sent.at(-1).code, 'STALE_PAGE');
        await teacher.instance.message({ ...relay, data: { ...relay.data, id: 'annotation-cleared', annotation: null } }); await settle();
        const received = student.sent.filter((message) => message.type === 'relay' && message.data?.action === 'annotate');
        assert.equal(received.length, 3); assert.equal(received.at(-1).data.annotation, null);
        assert.equal(received.at(-1).data.annotationId, 'note-testing-1');
        const notes = new Map();
        for (const message of received) {
            if (message.data.annotation === null) notes.delete(message.data.annotationId);
            else notes.set(message.data.annotationId, message.data.annotation);
        }
        assert.deepEqual([...notes.keys()], ['note-testing-2'], 'clearing one annotation leaves the second independently addressed');
        assert.equal(other.sent.filter((message) => message.type === 'relay').length, 0);
    });
    it('does not query Mongo for every relay and resumes a reconnected teacher room', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const started = teacher.sent.find((message) => message.type === 'started');
        const relay = (sequence) => ({ type: 'relay', sessionId: started.sessionId, pageId: started.pageId, kind: 'mirror',
            data: { type: 'rrweb', sequence, event: { type: 3, data: {} } } });
        await student.instance.message(relay(0)); await settle();
        const original = model.sessions.findOne.bind(model.sessions); let reads = 0;
        model.sessions.findOne = (...args) => { reads++; return original(...args); };
        try { for (let seq = 1; seq <= 10; seq++) await student.instance.message(relay(seq)); await settle(); }
        finally { model.sessions.findOne = original; }
        assert.equal(reads, 0, 'healthy relay burst uses the recent authorized room');
        await teacher.instance.cleanup();
        const reconnected = connection(2); await hello(reconnected, 2); await settle();
        assert.equal(reconnected.sent.find((message) => message.type === 'started').sessionId, started.sessionId);
        assert.ok(student.sent.filter((message) => message.type === 'share-start').length >= 2);
    });
    it('closes a paused viewer after the disconnected room and its occupancy have expired', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const { sessionId } = teacher.sent.find((message) => message.type === 'started');
        await student.instance.cleanup(); await settle();
        assert.equal(teacher.sent.at(-1).type, 'paused');
        await model.sessions.updateOne({ _id: sessionId }, { $set: { expiresAt: new Date(0) } });
        await database.collection('live.share.occupancy').deleteMany({ roomId: sessionId });
        await teacher.instance.checkSession(); await settle();
        assert.ok(teacher.sent.some((message) => message.type === 'ended' && message.sessionId === sessionId));
        const reconnected = connection(2); await hello(reconnected, 2); await settle();
        assert.ok(reconnected.sent.some((message) => message.type === 'assist:idle'));
        assert.equal(reconnected.sent.some((message) => message.type === 'started'), false);
    });

    it('discards delayed room notifications for the page a student has left', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const initial = teacher.sent.find((message) => message.type === 'started');
        const url = '/d/class-a/p/1002';
        const pageId = 'new-problem-page';
        const pageGrant = await model.issuePageGrant(10, 'class-a', url);
        await student.instance.message({ type: 'page', pageId, pageGrant, url, title: '下一题', visible: true });
        await settle();
        assert.equal(teacher.sent.at(-1).pageId, pageId);
        const count = teacher.sent.length;
        for (const message of [initial, { type: 'paused', sessionId: initial.sessionId, pageId: initial.pageId }]) {
            await teacher.instance.onShareEvent({ uid: 2, tabId: 'tab-2-testing', message });
        }
        assert.equal(teacher.sent.length, count);
    });

    it('announces a recovered page even if a concurrent relay already refreshed the stored binding', async () => {
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const original = teacher.sent.find((message) => message.type === 'started');
        const url = '/d/class-a/p/1003';
        const pageGrant = await model.issuePageGrant(10, 'class-a', url);
        await model.updatePresencePage(student.instance.peer, { pageId: 'recovered-page-1003', pageGrant, url, title: '下一题', visible: true });
        const session = await model.sessions.findOne({ _id: original.sessionId });
        await model.refreshSession(session, () => {});
        await teacher.instance.checkSession();
        await settle();
        assert.equal(teacher.sent.filter((message) => message.type === 'started').at(-1).pageId, 'recovered-page-1003');
    });

    it('protects the active window against copied tab identities and delayed connection notifications', async () => {
        const { instance, closed } = connection(10);
        await hello({ instance }, 10, { activate: true });
        const duplicate = connection(10);
        await hello(duplicate, 10, { activate: false, pageId: 'different-copied-page' }); await settle();
        assert.equal(duplicate.closed.at(-1)?.code, 4002);
        assert.equal(duplicate.sent.some((m) => m.type === 'ready'), false);
        assert.equal((await model.livePresence(10, instance.peer.tabId)).connectionId, instance.connectionId);
        await instance.onShareEvent({ uid: 10, tabId: instance.peer.tabId,
            message: { type: 'peer-connected', connectionId: 'out-of-date-connection' } });
        assert.equal(closed.length, 0);
        const retry = connection(10);
        await hello(retry, 10, { activate: false, pageId: 'different-copied-page', tabId: 'new-duplicated-tab' }); await settle();
        assert.ok(retry.sent.some((m) => m.type === 'ready'));
        assert.equal(closed.length, 0);
        const reconnect = connection(10);
        await hello(reconnect, 10, { activate: false }); await settle();
        assert.ok(reconnect.sent.some((m) => m.type === 'ready'), 'a passive reconnection of the same document keeps its id');
        assert.equal(closed.at(-1)?.code, 4002);
    });
    it('an old socket cleanup cannot pause its replacement page', async () => {
        const teacher = connection(2); const oldStudent = connection(10);
        await hello(teacher, 2); await hello(oldStudent, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const student = connection(10);
        await hello(student, 10, { pageId: 'new-page-testing' }); await settle();
        const pauses = teacher.sent.filter((message) => message.type === 'paused').length;
        await oldStudent.instance.cleanup(); await settle();
        assert.equal(teacher.sent.filter((message) => message.type === 'paused').length, pauses);
        assert.equal((await model.livePresence(10, 'tab-10-testing')).pageId, 'new-page-testing');
        assert.equal(teacher.sent.filter((message) => message.type === 'started').at(-1).pageId, 'new-page-testing');
    });
    it('ends a long connection after logout or account switching and rejects a restricted session', async () => {
        const limited = connection(2); logins.get('login-2').scope = '1';
        await assert.rejects(limited.instance.prepare(), errorCode('FORBIDDEN'));
        logins.get('login-2').scope = '3';
        const teacher = connection(2); const student = connection(10);
        await hello(teacher, 2); await hello(student, 10);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const started = teacher.sent.find((message) => message.type === 'started');
        logins.get('login-2').uid = 11; teacher.instance.lastLoginCheck = 0;
        await teacher.instance.message({ type: 'list' }); await settle();
        assert.equal((await model.sessions.findOne({ _id: started.sessionId })).active, false);
        assert.ok(teacher.closed.some((entry) => entry.code === 4003));
        assert.equal(student.sent.at(-1).type, 'ended');
    });
});

it('asks the teacher for a passive presence update before a background timer could lose its lease', async () => {
    const teacher = connection(2); const student = connection(10);
    await hello(teacher, 2); await hello(student, 10);
    await teacher.instance.message({ type: 'broadcast:start', studentUids: [10] }); await settle();
    assert.ok(teacher.instance.currentBroadcast);
    const owner = teacher.instance.peer;
    const previousFocus = owner.lastActivatedAt;
    const nearExpiry = new Date(Date.now() + 9000);
    owner.expiresAt = nearExpiry;
    const presence = database.collection('live.share.presence');
    await presence.updateOne({ _id: owner._id }, { $set: { expiresAt: nearExpiry } });

    await teacher.instance.checkSession(); await teacher.instance.checkSession();
    assert.equal(teacher.sent.filter((message) => message.type === 'presence-check').length, 1);
    assert.equal(+(await presence.findOne({ _id: owner._id })).expiresAt, +nearExpiry);

    await teacher.instance.message({ type: 'pulse', visible: true, activate: false }); await settle();
    const renewed = await presence.findOne({ _id: owner._id });
    assert.ok(+renewed.expiresAt > +nearExpiry);
    assert.deepEqual(renewed.lastActivatedAt, previousFocus);
});

if (process.env.LIVE_BROADCAST_WEBKIT === '1') {
    it('keeps a WebKit learner on the selected share across competing visible-window heartbeats', async (t) => {
        await require('./helpers/live_broadcast_webkit_tabs')(t, { model, connection, hello, settle });
    });
}

describe('shared lesson board', () => {
    const item = (id, kind = 'text') => ({
        id, kind, x: 3, y: -1600, width: 120, height: 30,
        ...(kind === 'image' ? { imageId: id } : { color: '#213c86', ...(kind === 'text' && { text: '师生共用演示板' }) }),
    });
    const png = 'data:image/png;base64,' + require('pngjs').PNG.sync.write(new (require('pngjs').PNG)({ width: 5, height: 5 })).toString('base64');
    async function start(group = false) {
        const teacher = connection(2), learner = connection(10), peer = connection(11);
        await hello(teacher, 2); await hello(learner, 10); await hello(peer, 11);
        await teacher.instance.message(group ? { type: 'broadcast:start', studentUids: [10, 11] } : { type: 'start', studentUid: 10 });
        await settle();
        const started = teacher.sent.find(m => m.type === (group ? 'broadcast:started' : 'started'));
        return { teacher, learner, peer, sessionId: started.sessionId };
    }

    function tablet(uid) {
        const sent = [], closed = [];
        let tick;
        const instance = Object.assign(new handlers.BoardCompanionConnectionHandler(), {
            user: { _id: uid, hasPriv: priv => priv === PRIV.PRIV_USER_PROFILE }, domain: rooms[4], session: { _id: `login-${uid}` },
            request: { host: 'school.test', headers: { origin: 'https://school.test' } },
            ctx: { interval(fn) { tick = fn; } }, conn: { bufferedAmount: 0 },
            checkPriv() {}, limitRate: async () => {}, send: message => sent.push(message), close: code => closed.push(code),
        });
        busListeners.push({ onShareEvent: event => instance.onBoardEvent(event), get outgoing() { return instance.queue; } });
        return { instance, sent, closed, tick: async () => { tick(); await instance.queue; } };
    }

    it('relays and saves partially erased strokes as one item with separate subpaths', async () => {
        const { teacher, learner, sessionId } = await start();
        const stroke = { ...item('split-stroke', 'stroke'), points: [[0, 15], [110, 15]] };
        const edit = { type: 'board:edit', sessionId, requestId: 'starting-stroke', base: 0, item: stroke };
        await teacher.instance.message(edit); await settle();

        const clipped = { ...stroke, points: [[0, 15], [35, 15], [75, 15], [110, 15]], breaks: [2] };
        const { id: previewId, ...fragment } = clipped;
        const preview = { type: 'board:preview', sessionId, previewId, item: { ...fragment, editBase: 1 } };
        await learner.instance.message(preview); await settle();
        assert.deepEqual(teacher.sent.at(-1).item.breaks, [2]);
        assert.equal(teacher.sent.at(-1).item.editBase, 1);
        assert.equal((await model.boards.findOne({ _id: sessionId })).revision, 1);

        const change = { ...edit, requestId: 'partial-stroke-edit', base: 1, item: clipped };
        await learner.instance.message(change); await settle();
        assert.deepEqual(JSON.parse(JSON.stringify(teacher.sent.at(-1).item)), { ...clipped, version: 2 });
        await teacher.instance.message({ type: 'board:sync', sessionId });
        assert.deepEqual(JSON.parse(JSON.stringify(teacher.sent.at(-1).items)), [{ ...clipped, version: 2 }]);

        for (const breaks of [[0], [4], [2, 2], [3, 2], [1.5], ['2'], null]) {
            assert.throws(() => boardProtocol.validateBoardMessage({ ...change, item: { ...clipped, breaks } }), errorCode('INVALID_BOARD'));
            assert.throws(() => boardProtocol.validateBoardRealtime({ ...preview, item: { ...preview.item, breaks } }), errorCode('INVALID_BOARD'));
        }
        assert.throws(() => boardProtocol.validateBoardMessage({ ...change, item: { ...item('other-shape', 'rect'), breaks: [1] } }),
            errorCode('INVALID_BOARD'));
        assert.throws(() => boardProtocol.validateBoardMessage({ ...change, item: { ...clipped, editBase: 1 } }), errorCode('INVALID_BOARD'));
        assert.throws(() => boardProtocol.validateBoardRealtime({ ...preview, item: { ...preview.item, editBase: 0 } }), errorCode('INVALID_BOARD'));
        const empty = { ...fragment, points: [], breaks: [] };
        assert.throws(() => boardProtocol.validateBoardRealtime({ ...preview, item: empty }), errorCode('INVALID_BOARD'));
        assert.doesNotThrow(() => boardProtocol.validateBoardRealtime({ ...preview, item: { ...empty, editBase: 1 } }));
        const dense = { ...preview.item, points: Array.from({ length: 256 }, (_, x) => [x, 15]) };
        assert.doesNotThrow(() => boardProtocol.validateBoardRealtime({ ...preview, item: dense }));
        assert.throws(() => boardProtocol.validateBoardRealtime({ ...preview, item: { ...dense, points: [...dense.points, [256, 15]] } }),
            errorCode('INVALID_BOARD'));

        const shape = item('erasable-shape', 'rect');
        await teacher.instance.message({ ...edit, requestId: 'starting-shape', item: shape }); await settle();
        await learner.instance.message({ ...change, requestId: 'partial-shape-edit', item: { ...clipped, id: shape.id } }); await settle();
        assert.equal(teacher.sent.at(-1).item.id, shape.id);
        assert.equal(teacher.sent.at(-1).item.kind, 'stroke');
        await learner.instance.message({ ...change, requestId: 'invalid-change-type', base: 2, item: shape });
        assert.equal(learner.sent.at(-1).code, 'BOARD_CONFLICT');
    });

    it('relays only to board peers and restores signed scroll and shared visibility after switching direction', async () => {
        const { teacher, learner, peer, sessionId } = await start();
        const open = { type: 'board:visibility', sessionId, open: true, presentationId: 'learner-board-open' };
        await learner.instance.message(open); await settle();
        assert.equal(teacher.sent.at(-1).presentationId, open.presentationId);
        assert.ok(learner.sent.some(m => m.acknowledgedPresentationId === open.presentationId));
        const { id: previewId, ...content } = item('teacher-preview');
        const preview = { type: 'board:preview', sessionId, previewId, item: { ...content, text: '' } };
        await teacher.instance.message(preview); await settle();
        assert.equal(learner.sent.at(-1).previewId, previewId);
        assert.equal(learner.sent.at(-1).item.text, '');
        assert.ok(!teacher.sent.some(m => m.previewId === previewId));
        assert.ok(!peer.sent.some(m => m.previewId === previewId));
        assert.equal((await model.boards.findOne({ _id: sessionId })).revision, 0);
        await teacher.instance.message({ ...preview, item: null }); await settle();
        assert.equal(learner.sent.at(-1).item, null);

        const viewport = (top, viewportId) => ({ type: 'board:viewport', sessionId, top, viewportId });
        await teacher.instance.message(viewport(2100, 'teacher-viewport')); await settle();
        assert.equal(learner.sent.at(-1).top, 2100);
        await learner.instance.message(viewport(-600, 'learner-viewport')); await settle();
        assert.equal(teacher.sent.at(-1).viewportVersion, 2);
        assert.equal(teacher.sent.at(-1).viewportId, 'learner-viewport');
        await peer.instance.message(viewport(100, 'unrelated-viewport'));
        assert.equal(peer.sent.at(-1).code, 'FORBIDDEN');
        await teacher.instance.message({ type: 'switch', sessionId, mode: 'broadcast', requestId: 'shared-board-switch' });
        await settle();
        const next = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
        await learner.instance.message({ type: 'board:presentation-sync', sessionId: next });
        assert.equal(learner.sent.at(-1).top, -600);
        assert.equal(learner.sent.at(-1).viewportVersion, 2);
        assert.equal(learner.sent.at(-1).presentationId, open.presentationId);
        await learner.instance.message({ ...open, sessionId: next, open: false, presentationId: 'learner-board-close' });
        await settle();
        assert.equal(teacher.sent.at(-1).presentationId, null);
        await learner.instance.message({ ...open, sessionId: next });
        assert.equal(learner.sent.at(-1).presentationId, null, 'an acknowledgment retry must not reopen the board');
        await teacher.instance.message({ type: 'broadcast:stop', sessionId: next }); await settle();
        assert.equal(await model.boardViewports.countDocuments({ _id: sessionId }), 0);
    });

    it('applies the teacher’s edit switch before an in-flight learner write and blocks learner drafts until allowed again', async () => {
        const { teacher, learner, sessionId } = await start();
        const toggle = (studentCanEdit, permissionId) => ({ type: 'board:permissions', sessionId, studentCanEdit, permissionId });
        const edit = (objectId) => ({ type: 'board:edit', sessionId, requestId: `${objectId}-request`, base: 0, item: item(objectId) });
        const { id: previewId, ...content } = item('learner-preview');
        const preview = { type: 'board:preview', sessionId, previewId, item: content };
        await learner.instance.message(preview); await settle();
        assert.equal(teacher.sent.at(-1).permissionVersion, 0);
        assert.equal(teacher.sent.at(-1).student, true);

        const update = model.boards.findOneAndUpdate;
        let release, writing;
        const gate = new Promise(resolve => { release = resolve; });
        const entered = new Promise(resolve => { writing = resolve; });
        model.boards.findOneAndUpdate = async function (filter, operations, options) {
            if (operations.$inc?.revision) { writing(); await gate; }
            return update.call(this, filter, operations, options);
        };
        try {
            const pending = learner.instance.message(edit('in-flight-learner-edit'));
            await entered;
            await teacher.instance.message(toggle(false, 'teacher-lock-board')); await settle();
            release(); await pending; await settle();
            assert.equal(learner.sent.at(-1).code, 'BOARD_READ_ONLY');
            assert.equal((await model.boards.findOne({ _id: sessionId })).revision, 0);
        } finally { release(); model.boards.findOneAndUpdate = update; }
        assert.ok(teacher.sent.some(m => m.previewId === previewId && m.item === null), 'locking clears unfinished learner work');
        const frameCount = teacher.sent.length;
        await learner.instance.message(preview); await settle();
        assert.equal(teacher.sent.length, frameCount);
        await learner.instance.message(toggle(true, 'learner-unlock-board'));
        assert.equal(learner.sent.at(-1).code, 'FORBIDDEN');
        await teacher.instance.message(edit('teacher-still-edits')); await settle();
        assert.equal(learner.sent.at(-1).item.id, 'teacher-still-edits');
        await teacher.instance.message(toggle(true, 'teacher-unlock-board')); await settle();
        await learner.instance.message(preview); await settle();
        assert.equal(teacher.sent.at(-1).permissionVersion, 2);
        await learner.instance.message(edit('learner-permitted')); await settle();
        assert.equal(teacher.sent.at(-1).item.id, 'learner-permitted');
    });

    it('locks visibility and scrolling for every learner, including old clients, while teacher and tablet can still present', async () => {
        const { teacher, learner, peer, sessionId } = await start(true);
        const pad = tablet(2); await pad.instance.prepare();
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        const show = (open, presentationId) => ({ type: 'board:visibility', sessionId, presentationId, open });
        const viewport = (top) => ({ type: 'board:viewport', sessionId, top });
        const sync = { type: 'board:presentation-sync', sessionId };
        const permission = (studentCanEdit, permissionId) => ({ type: 'board:permissions', sessionId, studentCanEdit, permissionId });
        await learner.instance.message(show(true, 'pupil-show-board'));
        await peer.instance.message(viewport(500)); await settle();
        await teacher.instance.message(permission(false, 'teacher-view-only')); await settle();
        const lock = learner.sent.at(-1);
        assert.equal(lock.type, 'board:permissions');
        assert.equal(lock.studentCanEdit, false);
        assert.equal(lock.permissionVersion, 1);
        assert.equal(lock.presentationId, 'pupil-show-board');
        assert.equal(lock.top, 500);
        assert.equal(lock.viewportVersion, 1);
        const original = await model.boards.findOne({ _id: sessionId });
        for (const participant of [learner, peer]) {
            await participant.instance.message(viewport(-7000));
            await participant.instance.message({ ...viewport(4000), viewportId: 'student-scroll-locked' });
            await participant.instance.message(show(false, 'student-close-locked'));
            assert.equal(participant.sent.at(-1).code, 'BOARD_READ_ONLY');
            assert.equal(participant.sent.at(-1).presentationId, 'student-close-locked');
            await participant.instance.message(sync);
            const state = participant.sent.at(-1);
            assert.equal(state.studentCanEdit, false);
            assert.equal(state.top, 500);
            assert.equal(state.presentationId, 'pupil-show-board');
            assert.equal(state.viewportVersion, 1);
            assert.equal(state.presentationVersion, 1);
        }
        assert.deepEqual(await model.boards.findOne({ _id: sessionId }), original);
        assert.equal(await model.boardViewports.countDocuments({ _id: sessionId }), 0);
        await pad.instance.message(viewport(-920)); await settle();
        assert.equal(learner.sent.at(-1).student, false);
        assert.equal(learner.sent.at(-1).top, -920);
        await pad.instance.message(show(false, 'tablet-close-locked')); await settle();
        assert.equal(peer.sent.at(-1).presentationId, null);
        await peer.instance.message(show(true, 'student-open-locked'));
        assert.equal(peer.sent.at(-1).code, 'BOARD_READ_ONLY');
        await teacher.instance.message(show(true, 'teacher-reopen-locked'));
        const picture = item('readonly-image', 'image');
        await teacher.instance.message({ type: 'board:edit', sessionId, requestId: 'teacher-add-image', base: 0, item: picture, imageData: png });
        await settle();
        await learner.instance.cleanup();
        const rejoined = connection(10); await hello(rejoined, 10); await settle();
        await rejoined.instance.message({ type: 'board:sync', sessionId });
        const snap = rejoined.sent.at(-1);
        assert.equal(snap.type, 'board:state');
        assert.equal(snap.studentCanEdit, false);
        assert.equal(snap.permissionVersion, 1);
        assert.equal(snap.items[0].id, picture.id);
        await rejoined.instance.message({ type: 'board:image', sessionId, imageId: picture.id });
        assert.equal(rejoined.sent.at(-1).imageData, png);
        await rejoined.instance.message(viewport(-4400));
        await rejoined.instance.message(sync);
        assert.equal(rejoined.sent.at(-1).top, -920);
        assert.equal(rejoined.sent.at(-1).presentationId, 'teacher-reopen-locked');
        await pad.instance.message(permission(true, 'tablet-unlock-board')); await settle();
        await rejoined.instance.message(viewport(-620)); await settle();
        assert.equal(teacher.sent.at(-1).student, true);
        assert.equal(teacher.sent.at(-1).permissionVersion, 2);
        assert.equal(teacher.sent.at(-1).top, -620);
        await rejoined.instance.message(show(false, 'learner-close-again')); await settle();
        assert.equal(teacher.sent.at(-1).presentationId, null);
    });

    it('rejects stale in-flight learner scrolls and visibility changes even if a teacher locks and unlocks quickly', async () => {
        const { teacher, learner, peer, sessionId } = await start(true);
        const open = { type: 'board:visibility', sessionId, open: true, presentationId: 'start-board-race' };
        await teacher.instance.message(open);
        await teacher.instance.message({ type: 'board:viewport', top: 620, sessionId }); await settle();
        const update = model.boards.updateOne, modify = model.boards.findOneAndUpdate;
        let scroll, close, release;
        const scrolling = new Promise(resolve => { scroll = resolve; });
        const closing = new Promise(resolve => { close = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        model.boards.updateOne = async function (filter, op, options) {
            if (op.$set?.top === -400) { scroll(); await gate; }
            return update.call(this, filter, op, options);
        };
        model.boards.findOneAndUpdate = async function (filter, op, options) {
            if (op.$inc?.presentationVersion) { close(); await gate; }
            return modify.call(this, filter, op, options);
        };
        try {
            const pending = Promise.all([
                learner.instance.message({ type: 'board:viewport', top: -400, sessionId }),
                peer.instance.message({ ...open, open: false, presentationId: 'peer-racy-close' }),
            ]);
            await Promise.all([scrolling, closing]);
            for (const allowed of [false, true]) {
                await teacher.instance.message({ type: 'board:permissions', sessionId, studentCanEdit: allowed, permissionId: 'race-permission-' + allowed });
            }
            await settle(); release(); await pending; await settle();
            assert.equal(peer.sent.at(-1).code, 'BOARD_READ_ONLY');
            await teacher.instance.message({ type: 'board:presentation-sync', sessionId });
            const final = teacher.sent.at(-1);
            assert.equal(final.permissionVersion, 2);
            assert.equal(final.top, 620);
            assert.equal(final.viewportVersion, 1);
            assert.equal(final.presentationId, open.presentationId);
            assert.equal(final.presentationVersion, 1);
        } finally { release(); model.boards.updateOne = update; model.boards.findOneAndUpdate = modify; }
    });

    it('keeps a pre-upgrade viewport through the lock and the next mode switch without accepting a stale scroll', async () => {
        const { teacher, learner, sessionId } = await start();
        await teacher.instance.message({ type: 'board:visibility', sessionId, open: true, presentationId: 'old-board-open' });
        await model.boards.updateOne({ _id: sessionId }, { $unset: { viewportVersion: '' } });
        await model.boardViewports.insertOne({ _id: sessionId, top: -73, viewportVersion: 12, viewportId: 'legacy-scroll' });
        await teacher.instance.message({ type: 'board:permissions', sessionId, studentCanEdit: false, permissionId: 'legacy-lock' });
        await settle();
        assert.equal(learner.sent.at(-1).top, -73);
        await teacher.instance.message({ type: 'switch', sessionId, mode: 'broadcast', requestId: 'switch-board-lock' });
        await settle();
        const next = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
        const sync = { type: 'board:presentation-sync', sessionId: next };
        await learner.instance.message({ type: 'board:viewport', sessionId: next, top: 750 }); await learner.instance.message(sync);
        assert.equal(learner.sent.at(-1).top, -73);
        assert.equal(learner.sent.at(-1).studentCanEdit, false);
        await teacher.instance.message({ type: 'board:viewport', sessionId: next, top: 200 }); await settle();
        assert.equal(learner.sent.at(-1).viewportVersion, 13);
        assert.equal(learner.sent.at(-1).top, 200);
    });

    it('automatically announces a teacher presentation to exactly its current students and restores it after a direction change', async () => {
        const { teacher, learner, peer, sessionId } = await start(true);
        const outsider = connection(3); await hello(outsider, 3);
        const status = { type: 'board:presentation-sync', sessionId };
        const open = { type: 'board:presentation', sessionId, open: true, presentationId: 'teacher-invitation' };
        await learner.instance.message(status);
        assert.equal(learner.sent.at(-1).presentationId, null);
        assert.equal(await model.boards.countDocuments({}), 0, 'checking an unused room does not create a board');
        await learner.instance.message(open); assert.equal(learner.sent.at(-1).code, 'FORBIDDEN');
        await outsider.instance.message(status); assert.equal(outsider.sent.at(-1).type, 'board:error');
        await teacher.instance.message(open); await settle();
        for (const student of [learner, peer]) {
            assert.equal(student.sent.at(-1).presentationId, open.presentationId);
            assert.equal(student.sent.at(-1).presentationVersion, 1);
        }
        assert.ok(!outsider.sent.some(m => m.type === 'board:presentation'));
        await teacher.instance.message(open); await settle();
        assert.equal(teacher.sent.at(-1).acknowledgedPresentationId, open.presentationId);
        assert.equal(learner.sent.filter(m => m.presentationId === open.presentationId && m.type === 'board:presentation').length, 1);

        await teacher.instance.message({ type: 'switch', sessionId, mode: 'assist', studentUid: 10, requestId: 'board-follow-assist' });
        await settle();
        const next = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
        const rejoined = connection(10); await hello(rejoined, 10); await settle();
        await rejoined.instance.message({ ...status, sessionId: next });
        assert.equal(rejoined.sent.at(-1).presentationId, open.presentationId);
        assert.equal(rejoined.sent.at(-1).presentationVersion, 1);
        await peer.instance.message({ ...status, sessionId: next });
        assert.equal(peer.sent.at(-1).code, 'FORBIDDEN', 'a former broadcast viewer cannot read the new direction');
        await teacher.instance.message({ ...open, sessionId: next, open: false }); await settle();
        assert.equal(rejoined.sent.at(-1).presentationId, null);
        assert.equal(rejoined.sent.at(-1).presentationVersion, 2);
        await teacher.instance.message({ ...open, sessionId: next }); await settle();
        assert.equal(teacher.sent.at(-1).presentationId, null, 'a lost open acknowledgment cannot revive the closed board');
        await teacher.instance.message({ type: 'stop', sessionId: next }); await settle();
        assert.equal(await model.boards.countDocuments({ _id: sessionId }), 0);
    });

    it('pushes desktop opening and closing to the same teacher’s private tablets, with no shared content before joining', async () => {
        const owner = tablet(2), other = tablet(3);
        await owner.instance.prepare(); await other.instance.prepare();
        const { teacher, sessionId } = await start(true);
        assert.equal(owner.sent.at(-1).room.desktopPresentationId, null);
        const pad = tablet(2); await pad.instance.prepare();
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        const present = (instance, presentationId, open, transport = sessionId) => instance.message({
            type: 'board:presentation', sessionId: transport, open, presentationId,
        });
        await present(pad.instance, 'other-tablet-open', true); await settle();
        assert.equal(owner.sent.at(-1).room.desktopPresentationId, null);
        await present(teacher.instance, 'primary-teacher-open', true); await settle();
        const event = owner.sent.at(-1);
        assert.equal(event.room.desktopPresentationId, 'primary-teacher-open');
        assert.equal(event.room.connectionId, sessionId); assert.equal(event.joined, false);
        const late = tablet(2); await late.instance.prepare();
        assert.equal(late.sent.at(-1).room.desktopPresentationId, 'primary-teacher-open');
        // A tablet can receive a desktop invitation while the new direction is still being installed.
        await model.occupancy.updateOne({ _id: 2 }, { $set: { transportId: 'direction-being-installed' } });
        await late.tick();
        assert.equal(late.sent.at(-1).room.desktopPresentationId, 'primary-teacher-open');
        await model.occupancy.updateOne({ _id: 2 }, { $set: { transportId: sessionId } });
        await pad.instance.message({ type: 'board:edit', sessionId, requestId: 'private-test-edit', base: 0, item: item('class-only-item') });
        await settle();
        assert.ok(owner.sent.every(message => message.type === 'companion:status'));
        assert.ok(other.sent.every(message => message.type === 'companion:status' && message.room === null));
        await teacher.instance.message({ type: 'switch', sessionId, mode: 'assist', studentUid: 10, requestId: 'auto-tablet-follow-assist' });
        await settle();
        const next = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
        assert.equal(owner.sent.at(-1).room.sessionId, next);
        assert.equal(owner.sent.at(-1).room.desktopPresentationId, 'primary-teacher-open');
        await present(teacher.instance, 'primary-teacher-open', false, next); await settle();
        assert.equal(owner.sent.at(-1).room.desktopPresentationId, null, 'the other tablet cannot keep the desktop marked open');
        await teacher.instance.message({ type: 'stop', sessionId: next }); await settle();
        assert.equal(owner.sent.at(-1).room, null, 'an idle tablet sees the class end immediately');
    });

    it('tracks the desktop and iPad teacher independently, including delayed closes and repeated opens', async () => {
        const { teacher, learner, sessionId } = await start();
        const pad = tablet(2); await pad.instance.prepare();
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        const set = (instance, presentationId, open) => instance.message({ type: 'board:presentation', sessionId, open, presentationId });
        const first = 'desktop-first', second = 'tablet-second', third = 'desktop-third';
        await set(teacher.instance, first, true);
        await set(pad.instance, second, true); await settle();
        assert.equal(learner.sent.at(-1).presentationId, second);
        await set(pad.instance, second, false); await settle();
        assert.equal(learner.sent.at(-1).presentationId, first, 'the desktop board remains active');
        await set(teacher.instance, third, true); await settle();
        await set(teacher.instance, first, false);
        assert.equal(teacher.sent.at(-1).presentationId, third, 'an older closing tab cannot dismiss the new presentation');
        await set(pad.instance, second, true); await settle();
        assert.equal(pad.sent.at(-1).acknowledgedPresentationId, second);
        assert.equal(pad.sent.at(-1).presentationId, third, 'a closed tablet cannot revive its old presentation after reconnect');
        await set(teacher.instance, third, false); await settle();
        assert.equal(learner.sent.at(-1).presentationId, null);
    });

    it('withdraws the departing tablet presentation only if it still owns the active tablet invitation', async () => {
        const { learner, sessionId } = await start();
        const first = tablet(2), second = tablet(2);
        for (const [index, pad] of [first, second].entries()) {
            await pad.instance.prepare();
            await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
            await pad.instance.message({ type: 'board:presentation', sessionId, presentationId: `tablet-invitation-${index}`, open: true });
            await settle();
        }
        await first.instance.message({ type: 'companion:leave' }); await settle();
        await learner.instance.message({ type: 'board:presentation-sync', sessionId });
        assert.equal(learner.sent.at(-1).presentationId, 'tablet-invitation-1');
        await second.instance.message({ type: 'companion:leave' }); await settle();
        assert.equal(learner.sent.at(-1).presentationId, null);
        assert.equal(second.sent.at(-1).joined, false);
    });

    it('exposes a per-login companion entry on an iPad landing outside the teacher’s active domain only for staff', async () => {
        const page = uid => ({
            user: { _id: uid, hasPriv: priv => priv === PRIV.PRIV_USER_PROFILE }, domain: rooms[4], session: { _id: `login-${uid}` },
            UiContext: {}, request: { method: 'GET', originalPath: '/', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' } },
            context: { request: { querystring: '' } }, response: { status: 200, template: 'domain_main.html' },
            url: name => name === 'board_companion_conn' ? '/live-share/board-companion' : '/live-share/conn',
        });
        const teacher = page(2); await handlers.injectLiveShare(teacher);
        assert.equal(teacher.UiContext.boardCompanionUrl, '/live-share/board-companion');
        assert.match(teacher.UiContext.boardCompanionLogin, /^[0-9a-f]{20}$/);
        const later = page(2); later.session._id += '-relogin'; await handlers.injectLiveShare(later);
        assert.notEqual(later.UiContext.boardCompanionLogin, teacher.UiContext.boardCompanionLogin);
        const student = page(10); await handlers.injectLiveShare(student);
        assert.equal(student.UiContext.boardCompanionUrl, undefined);
        const sudo = page(2); sudo.session.sudoUid = 3; await handlers.injectLiveShare(sudo);
        assert.equal(sudo.UiContext.boardCompanionUrl, undefined);
    });

    it('offers only the signed-in teacher’s active board across domains and keeps an idle tablet separate from the class', async () => {
        const pad = tablet(2); await pad.instance.prepare();
        assert.equal(pad.sent.at(-1).room, null);
        await assert.rejects(tablet(10).instance.prepare(), errorCode('FORBIDDEN'));
        const { teacher, learner, sessionId } = await start();
        await pad.tick();
        assert.equal(pad.sent.at(-1).room.sessionId, sessionId);
        assert.equal(pad.sent.at(-1).joined, false);
        const other = tablet(3); await other.instance.prepare(); assert.equal(other.sent.at(-1).room, null);
        const sync = { type: 'board:sync', sessionId };
        await pad.instance.message(sync); assert.equal(pad.sent.at(-1).code, 'FORBIDDEN');
        await other.instance.message({ type: 'companion:join', connectionId: sessionId });
        assert.equal(other.sent.at(-1).joined, false);
        await other.instance.message(sync); assert.equal(other.sent.at(-1).code, 'FORBIDDEN');
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        assert.equal(pad.sent.at(-1).joined, true);
        assert.equal(await model.presence.countDocuments({ uid: 2 }), 1);
        await pad.instance.message({ type: 'stop', sessionId }); assert.equal(pad.sent.at(-1).code, 'INVALID_BOARD');

        const stroke = { type: 'board:preview', sessionId, strokeId: 'ipad-pencil-trace', color: '#111111', points: [[4, 7], [9, 20]] };
        await teacher.instance.message(stroke); assert.equal(teacher.sent.at(-1).code, 'INVALID_BOARD');
        await pad.instance.message({ ...stroke, points: Array(129).fill([0, 0]) }); assert.equal(pad.sent.at(-1).code, 'INVALID_BOARD');
        await pad.instance.message(stroke); await settle();
        assert.ok(learner.sent.some(m => m.type === 'board:preview' && m.strokeId === stroke.strokeId));
        assert.ok(teacher.sent.some(m => m.type === 'board:preview' && m.strokeId === stroke.strokeId));
        assert.equal(await model.boards.countDocuments({ _id: sessionId }), 0, 'Live pencil movement is transient');
        await pad.instance.message({ type: 'board:edit', sessionId, requestId: 'ipad-edit-one', base: 0, item: item('from-the-ipad') });
        await settle(); assert.equal(learner.sent.at(-1).item.id, 'from-the-ipad');
        await learner.instance.message({ type: 'board:edit', sessionId, requestId: 'pupil-edit-one', base: 0, item: item('from-the-child') });
        await settle(); assert.equal(pad.sent.at(-1).item.id, 'from-the-child');
        assert.ok(!other.sent.some(m => m.item || m.type === 'board:preview'));
        await teacher.instance.message({ type: 'switch', sessionId, mode: 'broadcast', requestId: 'ipad-switch-class' });
        await settle(); // No periodic tablet discovery; the authoritative switch is pushed.
        const switched = pad.sent.at(-1);
        assert.equal(switched.joined, true); assert.equal(switched.room.connectionId, sessionId);
        assert.notEqual(switched.room.sessionId, sessionId);
        await pad.instance.message({ type: 'board:sync', sessionId: switched.room.sessionId });
        assert.equal(pad.sent.at(-1).items.length, 2);
        await teacher.instance.message({ type: 'broadcast:stop', sessionId: switched.room.sessionId }); await settle(); await pad.tick();
        assert.equal(pad.sent.at(-1).room, null); assert.equal(pad.sent.at(-1).joined, false);
    });

    it('returns the replacement transport before rejecting an in-flight tablet edit after a mode switch', async () => {
        const { teacher, sessionId } = await start();
        const pad = tablet(2); await pad.instance.prepare();
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        // Simulate transport notifications lost across workers; the tablet still has its original binding.
        busListeners.pop();
        await teacher.instance.message({ type: 'switch', sessionId, mode: 'broadcast', requestId: 'race-with-tablet' });
        await settle();
        const edit = { type: 'board:edit', sessionId, requestId: 'racing-pencil-edit', base: 0, item: item('racing-tablet-item') };
        await pad.instance.message(edit);
        const [replacement, retry] = pad.sent.slice(-2);
        assert.equal(replacement.type, 'companion:status'); assert.equal(replacement.joined, true);
        assert.equal(replacement.room.connectionId, sessionId); assert.notEqual(replacement.room.sessionId, sessionId);
        assert.equal(retry.code, 'STALE_SESSION');
        await pad.instance.message({ ...edit, sessionId: replacement.room.sessionId });
        await settle();
        const updates = teacher.sent.filter(m => m.type === 'board:changed' && m.requestId === edit.requestId);
        assert.equal(updates.length, 1); assert.equal(updates[0].item.id, edit.item.id);
    });

    it('rechecks a tablet login without ending or taking over the computer lesson', async () => {
        const { teacher, sessionId } = await start();
        const pad = tablet(2);
        const login = 'independent-ipad-login';
        logins.set(login, { ...logins.get('login-2') }); pad.instance.session._id = login;
        await pad.instance.prepare();
        await pad.instance.message({ type: 'companion:join', connectionId: sessionId });
        logins.delete(login);
        await pad.instance.message({ type: 'board:sync', sessionId });
        assert.ok(pad.closed.includes(4003));
        assert.equal((await model.sessions.findOne({ _id: sessionId })).active, true);
        await teacher.instance.message({ type: 'board:sync', sessionId });
        assert.equal(teacher.sent.at(-1).type, 'board:state');
    });

    it('retains both writers across direction changes, serving pasted pixels only to active participants on demand', async () => {
        const { teacher, learner, peer, sessionId } = await start(true);
        const text = item('board-text-one'), picture = item('board-pasted-image', 'image');
        await Promise.all([teacher.instance.message({ type: 'board:edit', sessionId, requestId: 'request-text', base: 0, item: text }),
            learner.instance.message({ type: 'board:edit', sessionId, requestId: 'request-png', base: 0, item: picture, imageData: png })]);
        await settle();
        assert.equal(peer.sent.filter(m => m.type === 'board:changed').length, 2);
        assert.ok(!JSON.stringify(busEvents).includes(png));
        await peer.instance.message({ type: 'board:sync', sessionId });
        assert.equal(peer.sent.at(-1).revision, 2); assert.equal(peer.sent.at(-1).items.length, 2);
        assert.ok(!JSON.stringify(peer.sent.at(-1)).includes(png));
        await peer.instance.message({ type: 'board:image', sessionId, imageId: picture.id });
        assert.equal(peer.sent.at(-1).imageData, png);

        await teacher.instance.message({ type: 'switch', sessionId, mode: 'assist', studentUid: 10, requestId: 'request-to-assist' });
        await settle();
        const next = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
        await learner.instance.message({ type: 'board:sync', sessionId: next });
        assert.equal(learner.sent.at(-1).revision, 2); assert.equal(learner.sent.at(-1).connectionId, sessionId);
        await peer.instance.message({ type: 'board:image', sessionId: next, imageId: picture.id });
        assert.equal(peer.sent.at(-1).type, 'board:error'); assert.equal(peer.sent.at(-1).imageId, picture.id);
        await learner.instance.message({ type: 'board:sync', sessionId }); assert.equal(learner.sent.at(-1).code, 'ENDED');
        await learner.instance.message({ type: 'board:edit', sessionId: next, requestId: 'request-move', base: 1, item: { ...picture, y: 9600 } });
        await settle(); assert.equal(teacher.sent.at(-1).item.y, 9600);
        await teacher.instance.message({ type: 'switch', sessionId: next, mode: 'broadcast', requestId: 'request-to-broadcast' }); await settle();
        const returned = teacher.sent.filter(m => m.type === 'switch:ready').at(-1).sessionId;
        await peer.instance.message({ type: 'board:sync', sessionId: returned });
        assert.equal(peer.sent.at(-1).items.find(i => i.id === picture.id).y, 9600);

        await teacher.instance.message({ type: 'broadcast:stop', sessionId: returned }); await settle();
        assert.equal(await model.boards.countDocuments({ _id: sessionId }), 0);
        await teacher.instance.message({ type: 'start', studentUid: 10 }); await settle();
        const fresh = teacher.sent.filter(m => m.type === 'started').at(-1).sessionId;
        await teacher.instance.message({ type: 'board:sync', sessionId: fresh }); assert.equal(teacher.sent.at(-1).items.length, 0);
        await teacher.instance.message({ type: 'board:image', sessionId: fresh, imageId: picture.id });
        assert.equal(teacher.sent.at(-1).code, 'BOARD_IMAGE_MISSING');
    });

    it('keeps the board across a temporary socket disconnect and a page change while the connection is still active', async () => {
        const { teacher, learner, sessionId } = await start();
        const changes = [{ ...item('board-shape-one', 'rect'), x: 40, y: 10000 },
            { ...item('board-pen-stroke', 'stroke'), points: [[0, 1], [30, 13], [55, 2]] }];
        for (const [n, object] of changes.entries()) {
            await learner.instance.message({ type: 'board:edit', sessionId, requestId: 'reconnect-op-' + n, base: 0, item: object });
        }
        await settle(); await learner.instance.cleanup();
        const rejoined = connection(10);
        await hello(rejoined, 10, { pageId: 'learner-next-page' }); await settle();
        await rejoined.instance.message({ type: 'board:sync', sessionId });
        const state = rejoined.sent.at(-1);
        assert.equal(state.type, 'board:state'); assert.equal(state.revision, 2);
        assert.equal(state.items.find(i => i.kind === 'rect').y, 10000);
        assert.equal(state.items.find(i => i.kind === 'stroke').points.length, 3);
        await teacher.instance.message({ type: 'stop', sessionId }); await settle();
        await rejoined.instance.message({ type: 'board:sync', sessionId });
        assert.equal(rejoined.sent.at(-1).code, 'ENDED');
    });

    it('delivers an edit that commits after a switch to the already-open new board', async () => {
        const { teacher, learner, sessionId } = await start();
        const update = model.boards.findOneAndUpdate;
        let release, commit;
        const waitForWrite = new Promise(resolve => { commit = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        model.boards.findOneAndUpdate = async function (...args) {
            commit(); await gate; return update.apply(this, args);
        };
        try {
            const edit = learner.instance.message({ type: 'board:edit', sessionId, requestId: 'switching-write',
                base: 0, item: item('switching-write-id') });
            await waitForWrite;
            await teacher.instance.message({ type: 'switch', mode: 'broadcast', sessionId, requestId: 'switch-mid-write' });
            await settle();
            const switched = teacher.sent.find(m => m.type === 'switch:ready').sessionId;
            await teacher.instance.message({ type: 'board:sync', sessionId: switched });
            assert.equal(teacher.sent.at(-1).revision, 0);
            release(); await edit; await settle();
            assert.equal(teacher.sent.at(-1).type, 'board:changed'); assert.equal(teacher.sent.at(-1).sessionId, switched);
            assert.equal(teacher.sent.at(-1).revision, 1);
        } finally { release(); model.boards.findOneAndUpdate = update; }
    });

    it('resolves same-object races, cannot resurrect deleted objects, rejects pixels with invalid content and enforces quota', async () => {
        const { teacher, learner, peer, sessionId } = await start();
        const text = item('board-editable');
        const edit = (who, base, newItem, extras = {}) => who.instance.message({
            type: 'board:edit', sessionId, requestId: 'board-edit-fixture', base, item: newItem, ...extras,
        });
        await edit(teacher, 0, text); await settle();
        await Promise.all([edit(teacher, 1, { ...text, text: 'first' }), edit(learner, 1, { ...text, text: 'second' })]); await settle();
        assert.equal([...teacher.sent, ...learner.sent].filter(m => m.code === 'BOARD_CONFLICT').length, 1);
        await peer.instance.message({ type: 'board:sync', sessionId }); assert.equal(peer.sent.at(-1).type, 'board:error');
        await teacher.instance.message({ type: 'board:edit', sessionId, requestId: 'remove-operation', removeId: text.id, base: 2 });
        await settle(); assert.equal(learner.sent.at(-1).removeId, text.id);
        await edit(teacher, 0, text); assert.equal(teacher.sent.at(-1).code, 'BOARD_CONFLICT');
        await edit(teacher, 0, item('board-not-image', 'image'), { imageData: 'data:image/png;base64,PHN2Zy8+' });
        assert.equal(teacher.sent.at(-1).code, 'INVALID_BOARD');
        await edit(teacher, 0, item('board-valid-image', 'image'), { imageData: png }); await settle();
        assert.ok((await model.boards.findOne({ _id: sessionId })).imageBytes > 0);
        await teacher.instance.message({ type: 'board:edit', sessionId, requestId: 'remove-image', removeId: 'board-valid-image', base: 1 });
        await settle(); assert.equal((await model.boards.findOne({ _id: sessionId })).imageBytes, 0);
        await model.boards.updateOne({ _id: sessionId }, { $set: { imageBytes: 8 * 1024 * 1024 } });
        await edit(teacher, 0, item('board-quota-image', 'image'), { imageData: png }); assert.equal(teacher.sent.at(-1).code, 'BOARD_FULL');
    });
});
