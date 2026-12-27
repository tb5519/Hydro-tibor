const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { before, beforeEach, after, describe, it } = require('node:test');
const { transformSync } = require('esbuild');
const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

const root = path.resolve(__dirname, '..');
function load(file, dependencies = {}) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, file), 'utf8'), {
        loader: 'ts', format: 'cjs', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code, { module, exports: module.exports, Buffer, URL, Date, process, console,
        require: (name) => dependencies[name] ?? require(name) });
    return module.exports;
}
const protocol = load('packages/hydrooj/src/lib/lesson.ts');
const trtc = load('packages/hydrooj/src/lib/lesson_trtc.ts', { './lesson': protocol });
let mediaConfig;
const shareProtocol = load('packages/hydrooj/src/lib/live_share.ts');
const PERM = { PERM_VIEW: 1n, PERM_EDIT_DOMAIN: 2n, PERM_ALL: 3n };
const PRIV = { PRIV_USER_PROFILE: 2 };
const code = (expected) => (error) => error.code === expected;
const audio = Buffer.alloc(640, 127).toString('base64');
// Small baseline JPEG SOF fixture. The protocol bounds dimensions before decode.
function jpeg(width = 320, height = 240, padding = 0) {
    const header = Buffer.from([255, 216, 255, 192, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255,
        1, 1, 17, 0, 255, 217]);
    const bytes = Buffer.concat([header.subarray(0, -2), Buffer.alloc(padding), header.subarray(-2)]);
    return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}
const tab = (uid) => `lesson-tab-${uid}-testing`;
const scheduled = (studentUid = 10, offsetMinutes = 60, durationMinutes = 60) => ({
    studentUid, tabId: tab(2), startAt: new Date(Math.ceil(Date.now() / 60000) * 60000 + offsetMinutes * 60000).toISOString(), durationMinutes,
});
const quiet = () => {};
const settle = async () => new Promise((resolve) => setTimeout(resolve, 30));
let server; let client; let database; let model; let handlers; let blocked; let workspaceOverrides; let listeners; let logins; let busCalls;
const share = {
    teacherScope: async (uid, domainId) => {
        if (![2, 3].includes(uid) || !['class-a', 'class-b'].includes(domainId) || blocked.has(uid)) {
            throw new shareProtocol.LiveShareError('FORBIDDEN', '老师权限不可用');
        }
        return { workspaceId: workspaceOverrides.get(uid) || 'a', name: `老师-${uid}` };
    },
    studentScope: async (uid, domainId) => {
        if (![10, 11].includes(uid) || !['class-a', 'class-b'].includes(domainId) || blocked.has(uid)) {
            throw new shareProtocol.LiveShareError('FORBIDDEN', '学员权限不可用');
        }
        return { workspaceId: workspaceOverrides.get(uid) || 'a', name: `学员-${uid}` };
    },
    authorizePair: async (teacherUid, studentUid, domainId) => ({
        teacher: await share.teacherScope(teacherUid, domainId), student: await share.studentScope(studentUid, domainId),
    }),
    listStudents: async () => [10, 11].filter((uid) => !blocked.has(uid)).map((uid) => ({ uid, name: `学员-${uid}`, online: false })),
};
let setupPromise;
async function setupDatabase() {
    setupPromise ||= startDatabase();
    return setupPromise;
}
async function startDatabase() {
    server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(server.getUri()); database = client.db('lesson_tests');
    model = load('packages/hydrooj/src/model/lesson.ts', {
        '../lib/lesson_trtc': { readLessonMediaConfig: () => mediaConfig() },
        '../lib/lesson': protocol, '../lib/training_time': load('packages/hydrooj/src/lib/training_time.ts'),
        '../service/db': { collection: (name) => database.collection(name) }, './live_share': share,
        './builtin': { PERM, PRIV, BUILTIN_ROLES: { default: 1n } },
        './domain': { get: async (_id) => ({ _id, roles: { default: 1n } }), collUser: database.collection('domain.user') },
    });
    await model.apply();
    handlers = load('packages/hydrooj/src/handler/lesson.ts', {
        '../lib/lesson_trtc': { ...trtc, readLessonMediaConfig: (_env, _file, pinned) => mediaConfig(pinned) },
        '../lib/lesson': protocol, '../lib/live_share': shareProtocol, '../model/lesson': model,
        '../model/classflow': {}, '../model/live_share': share,
        '../model/lesson_media_usage': load('packages/hydrooj/src/model/lesson_media_usage.ts', {
            '../service/db': { collection: (name) => database.collection(name) },
        }),
        '../model/builtin': { PERM, PRIV }, '../model/token': { TYPE_SESSION: 0, get: async (id) => logins.get(id) },
        '../model/workspace': { resolveDomainWorkspaceId: () => 'a', getAssignedWorkspaceIds: async () => ['a'],
            getDomains: async () => [{ _id: 'class-a' }] },
        '../service/bus': { parallel: async (name, event) => {
            busCalls.push({ name, event });
            await Promise.all(listeners.map((instance) => instance.onLessonEvent(event)));
        }, broadcast: () => { throw new Error('Media must not enter the durable outbox'); } },
        '../service/server': { Handler: class {}, ConnectionHandler: class {}, subscribe: () => () => {} },
    });
}
beforeEach(async () => {
    mediaConfig = () => ({ provider: 'legacy' });
    blocked = new Set(); workspaceOverrides = new Map(); listeners = []; busCalls = [];
    logins = new Map([2, 3, 10, 11].map((uid) => [`login-${uid}`, { uid, scope: '3', expireAt: new Date(Date.now() + 60000) }]));
    if (!database) return;
    await Promise.all([model.rooms.deleteMany({}), model.members.deleteMany({}), model.bookingSlots.deleteMany({}), model.resumptions.deleteMany({}),
        database.collection('domain.user').deleteMany({}), database.collection('training.class').deleteMany({}),
        database.collection('lesson.attendance.pending').deleteMany({})]);
    await database.collection('domain.user').insertMany([10, 11].map((uid) => ({ domainId: 'class-a', uid, role: 'default', join: true })));
});
after(async () => { await client?.close(); await server?.stop(); });

function connection(uid, options = {}) {
    const sent = []; const closed = []; const timers = [];
    const instance = Object.assign(new handlers.LessonConnectionHandler(), {
        user: { _id: uid }, domain: { _id: options.domainId || 'class-a' }, session: { _id: `login-${uid}` },
        request: { host: 'school.test', headers: { origin: options.origin || 'https://school.test' } },
        ctx: { setTimeout() {}, interval(callback) { timers.push(callback); } }, conn: { bufferedAmount: 0 },
        checkPriv() {}, checkPerm(permission) {
            if ((BigInt(logins.get(this.session._id)?.scope || 0) & permission) !== permission) {
                throw new shareProtocol.LiveShareError('FORBIDDEN', '会话权限不足');
            }
        }, limitRate: async () => {}, send: (data) => sent.push(data), close: (status, reason) => closed.push({ status, reason }),
    });
    listeners.push(instance); return { instance, sent, closed, timers };
}
async function connect(fixture, uid, lessonId, tabId = tab(uid), trtc = false) {
    await fixture.instance.prepare();
    await fixture.instance.message({ type: 'join', lessonId, tabId, ...(trtc && { trtc: true }), ...(trtc === 'hybrid' && { p2p: true }) });
    await settle();
}
async function activePair(trtc = false) {
    const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
    await model.join(10, 'class-a', room._id, tab(10), quiet);
    const teacher = connection(2); const student = connection(10);
    await connect(teacher, 2, room._id, tab(2), trtc); await connect(student, 10, room._id, tab(10), trtc);
    await teacher.instance.message({ type: 'pulse' }); await student.instance.message({ type: 'pulse' }); await settle();
    return { room, teacher, student };
}

describe('lesson bookings and consent with real MongoDB', () => {
    before(setupDatabase);
    it('books an offline learner without joining either participant or creating media records', async () => {
        const lesson = await model.create(2, 'class-a', scheduled(), quiet);
        assert.equal(lesson.status, 'scheduled'); assert.equal(lesson.teacherJoined, false); assert.equal(lesson.studentJoined, false);
        assert.equal(await model.members.countDocuments({}), 0);
        const listing = await model.list(10, 'class-a');
        assert.equal(listing.lessons.length, 1); assert.equal(listing.lessons[0]._id, lesson._id);
        const teacherList = await model.list(2, 'class-a');
        assert.equal(teacherList.students.length, 2); assert.equal(teacherList.students[0].online, false);
    });
    it('rejects impossible dates, missing timezone, past dates and invalid duration before reserving', async () => {
        const year = new Date().getUTCFullYear() + 1;
        for (const value of [
            { ...scheduled(), startAt: `${year}-02-30T10:00:00Z` },
            { ...scheduled(), startAt: `${year}-01-01T10:00` },
            { ...scheduled(), startAt: '2000-01-01T10:00:00Z' },
            { ...scheduled(), durationMinutes: 0 }, { ...scheduled(), durationMinutes: 130.5 },
            { ...scheduled(), durationMinutes: 1441 }, { ...scheduled(), durationMinutes: Number.MAX_SAFE_INTEGER },
            { ...scheduled(), studentUid: '10' }, { ...scheduled(), title: 'line\nbreak' },
        ]) await assert.rejects(model.create(2, 'class-a', value, quiet), code('INVALID_MESSAGE'));
        assert.equal(await model.rooms.countDocuments({}), 0); assert.equal(await model.bookingSlots.countDocuments({}), 0);
    });
    it('creates a 130-minute immediate lesson with the exact ending time', async () => {
        const now = Date.now();
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2), durationMinutes: 130 }, quiet, now);
        assert.equal(room.status, 'active');
        assert.equal(Date.parse(room.startAt), now);
        assert.equal(Date.parse(room.endAt), now + 130 * 60_000);
    });
    it('atomically prevents concurrent overlapping bookings of a student across teachers and domains', async () => {
        const value = scheduled();
        const results = await Promise.allSettled([
            model.create(2, 'class-a', value, quiet), model.create(3, 'class-b', { ...value, tabId: tab(3) }, quiet),
        ]);
        assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
        assert.equal(results.find((item) => item.status === 'rejected').reason.code, 'CONFLICT');
        assert.equal(await model.rooms.countDocuments({}), 1);
        const winner = results.find((item) => item.status === 'fulfilled').value;
        assert.equal(await model.bookingSlots.countDocuments({ lessonId: { $ne: winner._id } }), 0, 'Losing partial reservation is rolled back');
    });
    it('also prevents concurrent double booking of one teacher and permits exact adjacent times', async () => {
        const value = scheduled();
        const results = await Promise.allSettled([model.create(2, 'class-a', value, quiet),
            model.create(2, 'class-a', { ...value, studentUid: 11 }, quiet)]);
        assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
        const first = results.find((item) => item.status === 'fulfilled').value;
        const next = await model.create(2, 'class-a', { ...value, studentUid: 11, startAt: first.endAt }, quiet);
        assert.equal(next.status, 'scheduled');
    });
    it('requires a student click at the booked time even after the teacher enters early', async () => {
        const value = scheduled(); const room = await model.create(2, 'class-a', value, quiet);
        await model.join(2, 'class-a', room._id, tab(2), quiet);
        await assert.rejects(model.join(10, 'class-a', room._id, tab(10), quiet), code('TOO_EARLY'));
        await assert.rejects(model.bind(10, 'class-a', room._id, tab(10), 'connection-testing', 'server-a'), code('TOO_EARLY'));
        const joined = await model.join(10, 'class-a', room._id, tab(10), quiet, Date.parse(value.startAt));
        assert.equal(joined.studentJoined, true);
    });
    it('isolates participants, domain and workspace and rechecks revoked membership', async () => {
        const room = await model.create(2, 'class-a', scheduled(), quiet);
        await assert.rejects(model.authorize(11, 'class-a', room._id), code('NOT_FOUND'));
        await assert.rejects(model.authorize(10, 'class-b', room._id), code('NOT_FOUND'));
        assert.equal((await model.list(11, 'class-a')).lessons.length, 0);
        workspaceOverrides.set(10, 'foreign');
        await assert.rejects(model.authorize(10, 'class-a', room._id), code('FORBIDDEN'));
        assert.equal((await model.list(10, 'class-a')).lessons.length, 0);
        workspaceOverrides.clear(); blocked.add(10);
        await assert.rejects(model.authorize(2, 'class-a', room._id), code('FORBIDDEN'));
        assert.equal((await model.list(2, 'class-a')).lessons.length, 0);
    });
    it('only permits teachers to create or cancel, and cancellation releases all reservations', async () => {
        const value = scheduled(); const room = await model.create(2, 'class-a', value, quiet);
        await assert.rejects(model.create(10, 'class-a', { ...value, studentUid: 11 }, quiet), code('FORBIDDEN'));
        await assert.rejects(model.finish(10, 'class-a', room._id, 'cancelled', quiet), code('FORBIDDEN'));
        await assert.rejects(model.finish(3, 'class-a', room._id, 'cancelled', quiet), code('NOT_FOUND'));
        const cancelled = await model.finish(2, 'class-a', room._id, 'cancelled', quiet);
        assert.equal(cancelled.status, 'cancelled'); assert.equal(await model.bookingSlots.countDocuments({ lessonId: room._id }), 0);
        await assert.rejects(model.join(10, 'class-a', room._id, tab(10), quiet), code('ENDED'));
        await model.create(2, 'class-a', value, quiet);
    });
    it('deducts only confirmed joint native attendance and unions an overlapping external import', async () => {
        const booked = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        const base = Date.now();
        const time = (seconds) => base + seconds * 1000;
        const ledger = database.collection('training.class');
        const { room, peer: teacher } = await model.bind(2, 'class-a', booked._id, tab(2), 'teacher-1', 'server-a', base);
        await model.join(10, 'class-a', booked._id, tab(10), quiet, time(30));
        assert.equal(await ledger.countDocuments(), 0);
        const { peer: student } = await model.bind(10, 'class-a', booked._id, tab(10), 'student-1', 'server-a', time(30));
        await model.pulse(teacher, 'class-a', time(40), time(38));
        await model.pulse(student, 'class-a', time(42), time(41));
        await Promise.all([model.recordAttendance(room, student, teacher, 0), model.recordAttendance(room, student, teacher, 0)]);
        // Server lease renewals alone cannot extend the earlier signal.
        await model.pulse(teacher, 'class-a', time(55), time(38));
        await model.recordAttendance(room, student, teacher, 0);
        const row = await ledger.findOne();
        assert.deepEqual([+row.startAt, +row.endAt, row.durationSeconds], [time(30), time(38), 8]);
        assert.deepEqual([row.uid, row.teacherUid, row.workspaceId, row.domainId, row.lessonId, row.source],
            [10, 2, 'a', 'class-a', room._id, 'lesson']);
        await model.pulse(teacher, 'class-a', time(60), time(60));
        await model.pulse(student, 'class-a', time(60), time(60));
        await model.recordAttendance(room, student, teacher, time(38));
        await model.recordAttendance(room, student, { ...teacher, lastSignalAt: new Date(time(35)) }, 0);
        assert.equal(await ledger.countDocuments(), 1);
        const result = await ledger.findOne();
        assert.equal(result.durationSeconds, 30);
        const clock = load('packages/hydrooj/src/lib/training_time.ts');
        const { mergeLearningTime } = load('packages/hydrooj/src/lib/learning_time.ts', { './training_time': clock });
        const practice = clock.trainingIntervals(time(10), time(70)).map((interval) => ({
            uid: 10, domainId: 'class-a', day: interval.day, seconds: interval.milliseconds / 1000,
            intervals: [{ start: interval.start, end: interval.end, kind: 'problem', pid: 5 }],
        }));
        const external = { ...result, externalId: 'classflow:example', startAt: new Date(time(35)), endAt: new Date(time(65)) };
        const combined = mergeLearningTime(practice, [result, external], base, time(70)).students[0];
        assert.deepEqual([combined.trainingSeconds, combined.classSeconds, combined.seconds], [25, 35, 60]);
    });
    for (const transition of ['end', 'leave', 'resume', 'rebind', 'silence']) {
        it(`preserves confirmed signals across midnight before ${transition}`, async () => {
            const midnight = Date.UTC(new Date().getUTCFullYear() + 1, 0, 7, 16);
            const at = (seconds) => midnight + seconds * 1000;
            const booked = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet, at(-10));
            await model.join(10, 'class-a', booked._id, tab(10), quiet, at(-10));
            const { peer: student } = await model.bind(10, 'class-a', booked._id, tab(10), 's', 'old-process', at(-10));
            const { peer: teacher } = await model.bind(2, 'class-a', booked._id, tab(2), 't', 'old-process', at(-10));
            await model.pulse(student, 'class-a', at(8));
            await model.pulse(teacher, 'class-a', at(12));
            if (transition === 'end') await model.finish(2, 'class-a', booked._id, 'ended', quiet, at(30));
            if (transition === 'leave') await model.leave(10, 'class-a', booked._id, tab(10), quiet, at(30));
            if (transition === 'resume') await model.resume(2, tab(3), quiet, at(100));
            if (transition === 'rebind') await model.bind(2, 'class-a', booked._id, tab(2), 't2', 'new-process', at(30));
            if (transition === 'silence') await model.pulse(teacher, 'class-a', at(61));
            const row = await database.collection('training.class').findOne({ lessonId: booked._id });
            assert.ok(row, 'the already observed pair interval survived the transition');
            assert.deepEqual([+row.startAt, +row.endAt, row.durationSeconds], [at(-10), at(8), 18]);
            const clock = load('packages/hydrooj/src/lib/training_time.ts');
            const { mergeLearningTime } = load('packages/hydrooj/src/lib/learning_time.ts', { './training_time': clock });
            const imported = { ...row, externalId: 'independent', startAt: new Date(at(-4)), endAt: new Date(at(4)) };
            for (const [start, end, seconds] of [[-10, 0, 10], [0, 15, 8]]) {
                assert.equal(mergeLearningTime([], [row, imported], at(start), at(end)).students[0].classSeconds, seconds);
            }
        });
    }
    it('recovers the final interval after a ledger failure even after both leases are deleted', async () => {
        const base = Date.now();
        const { _id } = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet, base);
        await model.join(10, 'class-a', _id, tab(10), quiet, base);
        const { peer: student } = await model.bind(10, 'class-a', _id, tab(10), 's', 'process', base);
        const { peer: teacher } = await model.bind(2, 'class-a', _id, tab(2), 't', 'process', base);
        await model.pulse(student, 'class-a', base + 5500);
        await model.pulse(teacher, 'class-a', base + 6000);
        const ledger = database.collection('training.class');
        await ledger.createIndex({ lessonId: 1 });
        await database.command({ collMod: 'training.class', validator: { temporarilyUnavailable: true } });
        try {
            await model.finish(2, 'class-a', _id, 'ended', quiet);
            assert.equal(await model.members.countDocuments({ lessonId: _id }), 0);
            assert.equal(await ledger.countDocuments({ lessonId: _id }), 0);
            assert.equal(await database.collection('lesson.attendance.pending').countDocuments({ lessonId: _id }), 1);
        } finally {
            await database.command({ collMod: 'training.class', validator: {} });
        }
        await Promise.all([model.retryAttendance(), model.retryAttendance()]);
        assert.equal(await database.collection('lesson.attendance.pending').countDocuments(), 0);
        const rows = await ledger.find({ lessonId: _id }).toArray();
        assert.deepEqual(rows.map((row) => [+row.startAt, +row.endAt, row.durationSeconds]), [[base, base + 5500, 5.5]]);
    });
    it('does not bridge disconnect, silent sleep, or a different classroom media server', async () => {
        const booked = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        const base = Date.now();
        const time = (seconds) => base + seconds * 1000;
        await model.join(10, 'class-a', booked._id, tab(10), quiet, base);
        const { room, peer: student } = await model.bind(10, 'class-a', booked._id, tab(10), 'student', 'server-a', base);
        let { peer: teacher } = await model.bind(2, 'class-a', booked._id, tab(2), 'teacher-1', 'server-a', base);
        const pairPulse = async (s) => {
            await Promise.all([model.pulse(teacher, 'class-a', time(s)), model.pulse(student, 'class-a', time(s))]);
            await model.recordAttendance(room, student, teacher, 0);
        };
        await pairPulse(10);
        await model.disconnect(teacher);
        assert.equal(await model.otherMember(room, 10, time(11)), null);
        teacher = (await model.bind(2, 'class-a', booked._id, tab(2), 'teacher-2', 'server-a', time(20))).peer;
        await pairPulse(25);
        // Both sockets survive a machine sleep longer than the media lease.
        await pairPulse(100);
        await pairPulse(106);
        teacher = (await model.bind(2, 'class-a', booked._id, tab(2), 'teacher-3', 'different-server', time(107))).peer;
        await pairPulse(112);
        await model.finish(2, 'class-a', booked._id, 'ended', quiet, time(200));
        const ledger = await database.collection('training.class').find({ lessonId: room._id }).sort({ startAt: 1 }).toArray();
        assert.deepEqual(ledger.map((row) => [(+row.startAt - base) / 1000, (+row.endAt - base) / 1000]),
            [[0, 10], [20, 25], [100, 106]]);
        assert.equal(ledger.reduce((sum, row) => sum + row.durationSeconds, 0), 21);
    });
    for (const first of [2, 10]) {
        for (const outage of [false, true]) {
            it(`reconciles a multi-connection classroom against per-second evidence, first uid ${first}, outage ${outage}`, async (test) => {
                const base = Date.UTC(new Date().getUTCFullYear() + 1, 0, 7, 16) - 12_000;
                const at = (tick) => base + tick * 1000;
                const second = first === 2 ? 10 : 2;
                const booked = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet, base);
                await model.join(10, 'class-a', booked._id, tab(10), quiet, base);
                const ledger = database.collection('training.class');
                await ledger.createIndex({ lessonId: 1 });
                const bindings = new Map();
                // The independent oracle colors each confirmed second by media server and
                // participant. A bind/leave/recovery never proves the unobserved gap.
                const evidence = new Map([[2, new Set()], [10, new Set()]]);
                let seed = first * 7919 + Number(outage);
                const choose = (max) => {
                    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                    return Math.floor(seed / 2 ** 32 * max);
                };
                let endTick = 85;
                const bind = async (uid, tick, worker) => {
                    const joined = await model.bind(uid, 'class-a', booked._id, tab(uid), `conn-${uid}-${tick}`, worker, at(tick));
                    bindings.set(uid, { ...joined, worker, last: tick });
                };
                const pulse = async (uid, tick) => {
                    const binding = bindings.get(uid);
                    if (tick - binding.last <= 45) {
                        for (let t = binding.last; t < tick; t++) evidence.get(uid).add(`${binding.worker}:${t}`);
                    }
                    binding.last = tick;
                    const room = await model.pulse(binding.peer, 'class-a', at(tick));
                    const other = await model.otherMember(room, uid, at(tick));
                    if (other) {
                        const pair = uid === 2 ? [other, binding.peer] : [binding.peer, other];
                        await Promise.all([model.recordAttendance(room, ...pair, 0), model.recordAttendance(room, ...pair, 0)]);
                    }
                };
                const recover = async (uid, tick, worker) => {
                    await model.resume(uid, tab(uid), quiet, at(tick));
                    await bind(uid, tick, worker);
                };
                const leave = async (uid, tick) => {
                    await model.leave(uid, 'class-a', booked._id, tab(uid), quiet, at(tick));
                    bindings.delete(uid);
                };
                await bind(first, 0, 'a'); await bind(second, 0, 'a');
                if (outage) await database.command({ collMod: 'training.class', validator: { temporarilyUnavailable: true } });
                try {
                    await pulse(first, 2); await pulse(second, 4); await pulse(second, 6);
                    await recover(second, 7, 'b');
                    assert.equal(Object.keys((await model.members.findOne({ _id: first })).retiredPeers).length, 1);
                    await pulse(first, 9);
                    assert.deepEqual(Object.keys((await model.members.findOne({ _id: first })).retiredPeers || {}), []);
                    await pulse(second, 10); await pulse(first, 13);
                    await recover(first, 14, 'b'); await pulse(first, 16); await pulse(second, 19);
                    const retiring = bindings.get(first);
                    await model.disconnect(retiring.peer, retiring.room); bindings.delete(first);
                    await pulse(second, 22); await recover(first, 23, 'b');
                    await Promise.all([pulse(first, 28), pulse(second, 28)]);
                    await pulse(first, 74); await pulse(second, 75);
                    await pulse(second, 77); await pulse(first, 80);
                    await leave(first, 81); await pulse(second, 84);
                    // Fixed seeds explore further interleavings. Timers carry a prior
                    // timestamp, and gaps on either side of the 45-second cutoff recur.
                    for (let step = 0; step < 48; step++) {
                        endTick += [1, 2, 3, 5, 45, 46][choose(6)];
                        const uid = choose(2) ? first : second;
                        const worker = choose(2) ? 'a' : 'b';
                        if (!bindings.has(uid)) {
                            await model.join(uid, 'class-a', booked._id, tab(uid), quiet, at(endTick));
                            await bind(uid, endTick, worker);
                            continue;
                        }
                        const binding = bindings.get(uid);
                        const action = choose(10);
                        if (action === 0) await leave(uid, endTick);
                        else if (action <= 2) await recover(uid, endTick, worker);
                        else if (action === 3) await model.pulse(binding.peer, 'class-a', at(endTick), at(binding.last));
                        else if (action === 4 && bindings.size === 2) await Promise.all([pulse(first, endTick), pulse(second, endTick)]);
                        else await pulse(uid, endTick);
                    }
                    await model.finish(2, 'class-a', booked._id, 'ended', quiet, at(++endTick));
                    await model.finish(2, 'class-a', booked._id, 'ended', quiet, at(++endTick));
                } finally {
                    if (outage) await database.command({ collMod: 'training.class', validator: {} });
                }
                await Promise.all([model.retryAttendance(), model.retryAttendance()]);
                const rows = await ledger.find({ lessonId: booked._id }).toArray();
                const seconds = Array.from({ length: endTick }, (_, t) => t);
                const expected = seconds.map((t) => Number(['a', 'b'].some((worker) => {
                    const key = `${worker}:${t}`;
                    return evidence.get(2).has(key) && evidence.get(10).has(key);
                })));
                test.diagnostic(`Compared ${endTick} seconds, ${expected.reduce((sum, value) => sum + value, 0)} confirmed joint seconds`);
                const actual = seconds.map((t) => rows.filter((row) => +row.startAt <= at(t) && at(t) < +row.endAt).length);
                assert.deepEqual(seconds.filter((t) => actual[t] !== expected[t]), [], 'mismatched seconds');
                const clock = load('packages/hydrooj/src/lib/training_time.ts');
                const { mergeLearningTime } = load('packages/hydrooj/src/lib/learning_time.ts', { './training_time': clock });
                const imported = { ...rows[0], externalId: 'separate-class', startAt: new Date(at(9)), endAt: new Date(at(17)) };
                for (const [begin, end] of [[0, 12], [12, endTick], [0, endTick]]) {
                    const total = seconds.filter((t) => t >= begin && t < end && (expected[t] || (t >= 9 && t < 17))).length;
                    assert.equal(mergeLearningTime([], [...rows, imported], at(begin), at(end)).students[0].classSeconds, total);
                }
            });
        }
    }
    it('requires REST consent before binding and atomically allows only one media tab per user', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await assert.rejects(model.bind(10, 'class-a', room._id, tab(10), 'connection-testing', 'server-a'), code('JOIN_REQUIRED'));
        const results = await Promise.allSettled([model.join(10, 'class-a', room._id, tab(10), quiet),
            model.join(10, 'class-a', room._id, 'another-lesson-tab', quiet)]);
        assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
        assert.equal(results.find((item) => item.status === 'rejected').reason.code, 'BUSY');
        const owner = await model.members.findOne({ _id: 10 });
        const bound = await model.bind(10, 'class-a', room._id, owner.tabId, 'connection-old', 'server-a');
        await model.bind(10, 'class-a', room._id, owner.tabId, 'connection-new', 'server-a');
        await assert.rejects(model.pulse(bound.peer, 'class-a'), code('REPLACED'));
    });
});

describe('lesson live media authorization', () => {
    before(setupDatabase);
    it('matches the official Tencent Node signer and allows both screen directions only in the participant’s own classroom', () => {
        const config = { provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) };
        const room = { _id: 'lesson-test-vector', teacherUid: 2, studentUid: 10 };
        const now = 1796090400000;
        const decode = (wire) => JSON.parse(require('node:zlib').inflateSync(Buffer.from(
            wire.replace(/\*/g, '+').replace(/-/g, '/').replace(/_/g, '='), 'base64')));
        for (const uid of [2, 10]) {
            const ticket = trtc.createLessonTrtcTicket(config, room, uid, now);
            const user = decode(ticket.userSig); const key = decode(ticket.privateMapKey);
            assert.equal(user['TLS.identifier'], ticket.userId); assert.equal(user['TLS.sdkappid'], config.sdkAppId);
            assert.equal(ticket.expiresAt, (user['TLS.time'] + user['TLS.expire']) * 1000);
            if (uid === 2) {
                // Generated by Tencent-RTC/tls-sig-api-v2-node genUserSig and genPrivateMapKeyWithStringRoomID.
                assert.equal(user['TLS.sig'], '5yHElW3b5ayP9QJPuhDSpd8I8K3M821BDvJ83hsAFcQ=');
                assert.equal(key['TLS.sig'], '2w++q4eYaQY9xzAHD6wekMX/UDtVSgXe5SYP7Fed/Vs=');
            }
            const buffer = Buffer.from(key['TLS.userbuf'], 'base64'); const pos = 3 + buffer.readUInt16BE(1);
            assert.equal(buffer[0], 1); assert.equal(buffer.toString('ascii', 3, pos), ticket.userId);
            assert.equal(buffer.readUInt32BE(pos + 8) * 1000, ticket.expiresAt);
            assert.equal(buffer.readUInt32BE(pos + 12), 255);
            assert.equal(buffer.toString('ascii', pos + 22), ticket.strRoomId);
            const other = trtc.createLessonTrtcTicket(config, { ...room, _id: 'different-class' }, uid, now);
            assert.notEqual(other.strRoomId, ticket.strRoomId); assert.notEqual(other.userId, ticket.userId);
        }
        assert.throws(() => trtc.createLessonTrtcTicket(config, room, 11, now), code('FORBIDDEN'));
    });
    it('keeps the original provider until activation and rejects incomplete private TRTC configuration', () => {
        const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lesson-trtc-')); const configFile = path.join(tmp, 'trtc.json');
        try {
            assert.equal(trtc.readLessonMediaConfig({}, configFile).provider, 'legacy');
            assert.throws(() => trtc.readLessonMediaConfig({ ONEBYONE_LESSON_MEDIA_PROVIDER: 'trtc' }, configFile), code('TRTC_CONFIG'));
            fs.writeFileSync(configFile, JSON.stringify({ provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) }));
            assert.equal(trtc.readLessonMediaConfig({}, configFile).sdkAppId, 1400000001);
            assert.equal(trtc.readLessonMediaConfig({ ONEBYONE_LESSON_MEDIA_PROVIDER: 'legacy' }, configFile, 1400000001).provider, 'trtc');
            assert.throws(() => trtc.readLessonMediaConfig({}, configFile, 1400000002), code('TRTC_CONFIG'));
            const urls = env => Array.from(trtc.lessonIceServers(trtc.readLessonMediaConfig(env, configFile)), s => s.urls);
            assert.deepEqual(urls({}), ['stun:stun.cloudflare.com:3478']);
            const settings = JSON.parse(fs.readFileSync(configFile, 'utf8'));
            fs.writeFileSync(configFile, JSON.stringify({ ...settings, stunUrls: ['stun:school.test:3478',
                'stun:[::1]:3478', 'stun:school.test:3478', 'turn:relay.test', 'https://test/', 'stun:bad.test:99999'] }));
            assert.deepEqual(urls({}), ['stun:school.test:3478', 'stun:[::1]:3478']);
            assert.deepEqual(urls({ ONEBYONE_LESSON_STUN_URLS: 'stun:a.test, stun:b.test' }), ['stun:a.test', 'stun:b.test']);
            assert.deepEqual(urls({ ONEBYONE_LESSON_STUN_URLS: 'turn:somewhere.test' }), ['stun:stun.cloudflare.com:3478']);
            fs.writeFileSync(configFile, '{');
            assert.throws(() => trtc.readLessonMediaConfig({}, configFile), code('TRTC_CONFIG'));
            assert.equal(trtc.readLessonMediaConfig({ ONEBYONE_LESSON_MEDIA_PROVIDER: 'legacy' }, configFile).provider, 'legacy');
        } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    });
    it('keeps an existing classroom on its original transport while newly opened rooms adopt Tencent and survive disabling the default', async () => {
        const cloud = { provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) };
        async function mediaReady(roomId, uid, trtcSupported) {
            const { instance, sent } = connection(uid);
            await instance.prepare(); await instance.message({ type: 'join', lessonId: roomId, tabId: tab(uid), trtc: trtcSupported });
            return sent.find(m => m.type === 'ready');
        }
        const { room } = await activePair();
        await model.rooms.updateOne({ _id: room._id }, { $unset: { mediaProvider: '' } }); // Pre-upgrade active classroom.
        mediaConfig = () => cloud;
        assert.equal((await mediaReady(room._id, 10, false)).mediaProvider, 'legacy');
        assert.equal((await mediaReady(room._id, 2, true)).mediaProvider, 'legacy');
        const next = await model.create(3, 'class-a', { studentUid: 11, tabId: tab(3) }, quiet);
        assert.equal((await mediaReady(next._id, 3, true)).mediaProvider, 'trtc');
        const stored = await model.rooms.findOne({ _id: next._id });
        assert.equal(stored.trtcSdkAppId, cloud.sdkAppId); assert(!JSON.stringify(stored).includes(cloud.secretKey));
        mediaConfig = pinned => pinned === cloud.sdkAppId ? cloud : { provider: 'legacy' };
        await model.join(11, 'class-a', next._id, tab(11), quiet);
        const student = await mediaReady(next._id, 11, true);
        const teacher = await mediaReady(next._id, 3, true);
        assert.equal(teacher.trtc.strRoomId, student.trtc.strRoomId); assert.equal(student.trtc.sdkAppId, cloud.sdkAppId);
    });
    it('pins the same transport for concurrent first admissions to a pre-existing calendar booking', async () => {
        const booking = await model.create(2, 'class-a', scheduled(), quiet);
        const start = new Date(booking.startAt).valueOf() + 1000;
        assert.equal((await model.rooms.findOne({ _id: booking._id })).mediaProvider, undefined);
        const cloud = { provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) };
        let selections = 0;
        mediaConfig = () => ++selections % 2 ? cloud : { provider: 'legacy' };
        await Promise.all([2, 10].map(uid => model.join(uid, 'class-a', booking._id, tab(uid), quiet, start)));
        const first = await model.rooms.findOne({ _id: booking._id });
        assert(selections >= 1); assert.equal(first.status, 'active');
        assert.deepEqual([first.mediaProvider, first.trtcSdkAppId],
            first.mediaProvider === 'trtc' ? ['trtc', cloud.sdkAppId] : ['legacy', undefined]);
        mediaConfig = () => { throw new Error('An already started booking must never select again'); };
        await model.join(2, 'class-a', booking._id, tab(2), quiet, start + 1000);
        await model.join(10, 'class-a', booking._id, tab(10), quiet, start + 1000);
        const active = await model.rooms.findOne({ _id: booking._id });
        assert.equal(first.mediaProvider, active.mediaProvider); assert.equal(first.trtcSdkAppId, active.trtcSdkAppId);
    });
    it('only issues Tencent credentials to admitted, current participants and renews them privately', async () => {
        mediaConfig = () => ({ provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) });
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        async function enter(uid, supported = true, tabId = tab(uid)) {
            const fixture = connection(uid); await fixture.instance.prepare();
            await fixture.instance.message({ type: 'join', lessonId: room._id, tabId, trtc: supported });
            return fixture;
        }
        assert((await enter(11)).sent.every(m => !m.trtc), 'unrelated student');
        assert((await enter(10)).sent.some(m => m.code === 'JOIN_REQUIRED'));
        assert((await enter(2, false)).sent.some(m => m.code === 'TRTC_REQUIRED'));
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        assert((await enter(10, true, tab(99))).sent.some(m => m.code === 'REPLACED'));
        const teacher = await enter(2); const student = await enter(10);
        const ready = (f) => f.sent.find(m => m.type === 'ready');
        const a = ready(teacher).trtc; const b = ready(student).trtc;
        assert.equal(ready(teacher).mediaProvider, 'trtc');
        assert.equal(a.strRoomId, b.strRoomId); assert.equal(a.userId, b.peerUserId); assert.equal(b.userId, a.peerUserId);
        assert.notEqual(a.privateMapKey, b.privateMapKey); assert(!JSON.stringify(a).includes(mediaConfig().secretKey));
        await student.instance.message({ type: 'video', lessonId: room._id, seq: 1, data: jpeg() });
        assert(!teacher.sent.some(m => m.type === 'video'));
        student.instance.ticketExpiresAt = 0;
        await student.instance.message({ type: 'pulse' });
        assert.equal(student.sent.filter(m => m.type === 'trtc-ticket').length, 1);
        await student.instance.message({ type: 'pulse' });
        assert.equal(student.sent.filter(m => m.type === 'trtc-ticket').length, 1);
        assert(busCalls.every(call => !JSON.stringify(call).includes('userSig')), 'tickets never enter a cross-worker event');
        blocked.add(10); student.instance.ticketExpiresAt = 0;
        await student.instance.message({ type: 'pulse' });
        assert.equal(student.sent.filter(m => m.type === 'trtc-ticket').length, 1);
        assert(student.sent.some(m => m.code === 'FORBIDDEN'));
        blocked.delete(10);
        mediaConfig = () => { throw new protocol.LessonError('TRTC_CONFIG', '尚未配置'); };
        const empty = await enter(2);
        assert(empty.sent.some(m => m.code === 'TRTC_CONFIG')); assert(!ready(empty));
    });
    it('routes camera windows with acknowledgements and tagged pictures only between the currently bound classroom peers', async () => {
        const { room, teacher, student } = await activePair();
        for (const fixture of [teacher, student]) assert.equal(fixture.sent.find(m => m.type === 'ready').cameraFlow, true);
        const other = await model.create(3, 'class-a', { studentUid: 11, tabId: tab(3) }, quiet);
        await model.join(11, 'class-a', other._id, tab(11), quiet);
        const outsider = connection(11); await connect(outsider, 11, other._id);
        const request = { type: 'camera-window', lessonId: room._id, seq: 1, level: 3, seen: 0 };
        const frame = { type: 'video', lessonId: room._id, seq: 5, data: jpeg(), ticket: 1 };
        const camera = fixture => fixture.sent.filter(message => ['camera-window', 'video'].includes(message.type));
        await teacher.instance.message(request); await student.instance.message(frame); await settle();
        assert.deepEqual(camera(student).map(m => [m.type, m.seen, m.level, m.uid]), [['camera-window', 0, 3, 2]]);
        assert.deepEqual(camera(teacher).map(m => [m.type, m.seq, m.ticket, m.uid]), [['video', 5, 1, 10]]);
        assert(camera(teacher)[0].streamId && camera(student)[0].streamId);
        const events = busCalls.map(call => call.event).filter(e => ['camera-window', 'video'].includes(e.message.type));
        for (const event of events) {
            const receiver = event.uid === 10 ? student : teacher;
            for (const values of [
                { uid: 11 }, { lessonId: other._id }, { connectionId: undefined }, { connectionId: 'retired-connection' },
                { sentAt: Date.now() - 3000 }, { sentAt: Date.now() + 3000 },
                { message: { ...event.message, lessonId: other._id } }, { message: { ...event.message, uid: 11 } },
                { message: { ...event.message, streamId: 'retired-source' } },
            ]) await receiver.instance.onLessonEvent({ ...event, ...values });
        }
        await outsider.instance.message({ ...request, seq: 20 });
        await teacher.instance.message({ ...frame, lessonId: other._id, seq: 900 });
        await student.instance.message({ ...frame, seq: 5 });
        await settle();
        assert.equal(camera(teacher).length, 1); assert.equal(camera(student).length, 1); assert.equal(camera(outsider).length, 0);

        const previous = { 2: teacher, 10: student }; const current = { ...previous };
        for (const uid of [2, 10]) {
            const nextTab = `replacement-camera-tab-${uid}`;
            await model.resume(uid, nextTab, handlers.emitLesson); await settle();
            current[uid] = connection(uid); await connect(current[uid], uid, room._id, nextTab);
            await current[2].instance.message({ type: 'pulse' }); await current[10].instance.message({ type: 'pulse' }); await settle();
            for (const event of events) await current[event.uid].instance.onLessonEvent(event);
            await previous[uid].instance.message({ ...request, seq: 99 });
            await previous[uid].instance.message({ ...frame, seq: 99 });
            await settle(); assert.equal(camera(current[uid]).length, 0);
        }
        await current[2].instance.message(request); await current[10].instance.message({ ...frame, seq: 0 }); await settle();
        assert.deepEqual(camera(current[10]).map(m => [m.seq, m.seen]), [[1, 0]]);
        assert.deepEqual(camera(current[2]).map(m => [m.seq, m.ticket]), [[0, 1]]);
        assert.equal(camera(previous[10]).length, 1); assert.equal(camera(previous[2]).length, 1);
    });
    it('drops tagged video ahead of speech on slow downlinks, then resumes only new pictures and camera requests', async () => {
        const { room, teacher, student } = await activePair();
        const send = message => teacher.instance.message({ lessonId: room._id, ...message });
        const video = seq => send({ type: 'video', seq, ticket: 1, data: jpeg() });
        student.instance.conn.bufferedAmount = 12 * 1024;
        await video(1); await send({ type: 'audio', seq: 1, data: audio });
        await send({ type: 'camera-window', seq: 1, level: 0, seen: 2 }); await settle();
        assert(!student.sent.some(m => m.type === 'video'));
        assert(student.sent.some(m => m.type === 'audio' && m.seq === 1));
        assert(student.sent.some(m => m.type === 'camera-window' && m.seen === 2));
        student.instance.conn.bufferedAmount = 32 * 1024;
        await new Promise(resolve => setTimeout(resolve, 135));
        await send({ type: 'audio', seq: 2, data: audio }); await send({ type: 'camera-window', seq: 2, level: 1 });
        await video(2); await settle();
        student.instance.conn.bufferedAmount = 0;
        await new Promise(resolve => setTimeout(resolve, 135));
        await video(3); await send({ type: 'camera-window', seq: 3, level: 2 }); await settle();
        await new Promise(resolve => setTimeout(resolve, 135));
        await send({ type: 'camera-window', seq: 2, level: 3, seen: 999 }); await settle();
        assert.deepEqual(student.sent.filter(m => m.type === 'video').map(m => m.seq), [3]);
        assert.deepEqual(student.sent.filter(m => m.type === 'audio').map(m => m.seq), [1]);
        assert.deepEqual(student.sent.filter(m => m.type === 'camera-window').map(m => m.seq), [1, 3]);
    });
    it('rejects forged origins, logged-out tokens and impersonation before joining', async () => {
        await assert.rejects(connection(2, { origin: 'https://attacker.test' }).instance.prepare(), code('ORIGIN'));
        logins.delete('login-2');
        await assert.rejects(connection(2).instance.prepare(), code('FORBIDDEN'));
        const sudo = connection(10); sudo.instance.session.sudoUid = 2;
        await assert.rejects(sudo.instance.prepare(), code('FORBIDDEN'));
    });
    it('a guessed room ID cannot bypass explicit REST join', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        const student = connection(10); await connect(student, 10, room._id);
        assert(student.closed.length); assert.equal(student.sent.at(-1).code, 'JOIN_REQUIRED');
        assert(!student.sent.some((item) => item.type === 'ready'));
    });
    it('writes native attendance through client pulses even with both cameras and microphones off', async () => {
        const { room, teacher, student } = await activePair();
        await teacher.instance.message({ type: 'pulse' });
        await student.instance.message({ type: 'pulse' });
        const rows = await database.collection('training.class').find({ lessonId: room._id }).toArray();
        assert.equal(rows.length, 1);
        assert.ok(rows[0].durationSeconds > 0);
        assert.equal(rows[0].uid, 10);
    });
    it('checkpoints attendance when the teacher sends the final heartbeat', async () => {
        const { room, teacher, student } = await activePair();
        await student.instance.message({ type: 'pulse' });
        const confirmedThrough = +student.instance.peer.lastSignalAt;
        await settle();
        await teacher.instance.message({ type: 'pulse' });
        const row = await database.collection('training.class').findOne({ lessonId: room._id });
        assert.equal(+row.endAt, confirmedThrough);
    });
    it('flushes the last received frames when both sockets close between heartbeat checks', async () => {
        const { room, teacher, student } = await activePair();
        await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() });
        const confirmedThrough = teacher.instance.lastActivity;
        await settle();
        await student.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() });
        await Promise.all([teacher.instance.cleanup(), student.instance.cleanup()]);
        const row = await database.collection('training.class').findOne({ lessonId: room._id });
        assert.equal(+row.endAt, confirmedThrough);
    });
    it('ignores media from a different classroom when computing the last activity', async () => {
        const { teacher, student } = await activePair();
        const previous = teacher.instance.lastActivity;
        await teacher.instance.message({ type: 'video', lessonId: 'different-classroom', seq: 0, data: jpeg() });
        assert.equal(teacher.instance.lastActivity, previous);
        await Promise.all([teacher.instance.cleanup(), student.instance.cleanup()]);
    });
    it('relays only current participant frames, drops stale/oversized routing and never persists media', async () => {
        const { room, teacher, student } = await activePair();
        const frame = { type: 'video', lessonId: room._id, seq: 0, data: jpeg() };
        await teacher.instance.message(frame); await settle();
        assert(student.sent.some((item) => item.type === 'video' && item.uid === 2 && item.data === frame.data));
        const received = student.sent.filter((item) => item.type === 'video').length;
        await teacher.instance.message(frame); await teacher.instance.message({ ...frame, lessonId: 'different-room', seq: 1 });
        await teacher.instance.message({ ...frame, seq: 2, uid: 11 }); await settle();
        assert.equal(student.sent.filter((item) => item.type === 'video').length, received);
        await student.instance.message({ type: 'audio', lessonId: room._id, seq: 0, data: audio }); await settle();
        assert(teacher.sent.some((item) => item.type === 'audio' && item.uid === 10));
        for (const name of ['lesson.room', 'lesson.member', 'lesson.booking.slot']) {
            const stored = JSON.stringify(await database.collection(name).find({}).toArray());
            assert(!stored.includes(frame.data)); assert(!stored.includes(audio));
        }
        assert(busCalls.every((item) => item.name === 'lesson/event'));
    });
    it('relays larger 720p pictures without weakening microphone backpressure', async () => {
        const { room, teacher, student } = await activePair();
        const data = jpeg(1280, 720, 90000);
        assert(data.length > 64 * 1024 && data.length < protocol.LESSON_VIDEO_MAX_LENGTH);
        assert.equal(teacher.instance.maxMessageBytes, protocol.LESSON_MAX_MESSAGE_BYTES);
        student.instance.conn.bufferedAmount = 80 * 1024;
        await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data }); await settle();
        assert(student.sent.some((item) => item.type === 'video' && item.data === data));
        student.instance.conn.bufferedAmount = 20 * 1024;
        await teacher.instance.message({ type: 'audio', lessonId: room._id, seq: 0, data: audio }); await settle();
        assert(!student.sent.some((item) => item.type === 'audio'), 'The original 16 KiB audio backpressure still applies');
        student.instance.conn.bufferedAmount = 0;
        await teacher.instance.message({ type: 'audio', lessonId: room._id, seq: 1, data: audio }); await settle();
        assert(student.sent.some((item) => item.type === 'audio'));
    });
    it('applies receiver backpressure and packet age limits without queuing old video', async () => {
        const { room, teacher, student } = await activePair();
        student.instance.conn.bufferedAmount = 600 * 1024;
        await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() }); await settle();
        assert(!student.sent.some((item) => item.type === 'video'));
        student.instance.conn.bufferedAmount = 0;
        const sender = await model.members.findOne({ _id: 2 }); const receiver = await model.members.findOne({ _id: 10 });
        await student.instance.onLessonEvent({ uid: 10, lessonId: room._id, connectionId: receiver.connectionId,
            sentAt: Date.now() - 2000, message: { type: 'video', lessonId: room._id, seq: 1, uid: 2, streamId: sender.connectionId, data: jpeg() } });
        assert(!student.sent.some((item) => item.type === 'video'));
    });
    it('leaving removes the media owner and stops relay to the original student socket', async () => {
        const { room, teacher, student } = await activePair();
        await model.leave(10, 'class-a', room._id, tab(10), handlers.emitLesson); await settle();
        await teacher.instance.message({ type: 'pulse' }); await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() });
        await settle();
        assert(!student.sent.some((item) => item.type === 'video')); assert(student.closed.length);
        assert(teacher.sent.some((item) => item.type === 'peer' && item.online === false));
    });
    it('teacher ending the class stops media immediately on both sockets', async () => {
        const { room, teacher, student } = await activePair();
        await model.finish(2, 'class-a', room._id, 'ended', handlers.emitLesson); await settle();
        assert(teacher.sent.some((item) => item.type === 'ended')); assert(student.sent.some((item) => item.type === 'ended'));
        await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() }); await settle();
        assert(!student.sent.some((item) => item.type === 'video')); assert.equal(await model.members.countDocuments({}), 0);
    });
    it('permission revocation prevents outgoing media before the next renewal and closes the socket', async () => {
        const { room, teacher, student } = await activePair();
        blocked.add(2); teacher.instance.onUserPermissionsChanged();
        await teacher.instance.message({ type: 'video', lessonId: room._id, seq: 0, data: jpeg() }); await settle();
        assert(!student.sent.some((item) => item.type === 'video'));
        await teacher.timers[0](); assert(teacher.closed.length);
        await student.timers[0](); assert(student.closed.length);
    });
});


function resumeHttp(uid, body = { tabId: tab(uid) }, currentDomain = 'class-b') {
    const headers = new Map();
    const instance = Object.assign(new handlers.LessonResumeHandler(), {
        user: { _id: uid }, domain: { _id: currentDomain }, session: { _id: 'login-' + uid },
        request: { method: 'POST', body, host: 'school.test', headers: { origin: 'https://school.test' } },
        response: { status: 200, addHeader(key, value) { headers.set(key, value); } },
        checkPriv() {}, checkPerm() { throw new Error('Resume must not check the current page domain role'); },
        limitRate: async () => {},
        url(name, parameters = {}) {
            return '/d/' + parameters.domainId + '/' + (name === 'lesson_conn' ? 'lesson/conn' : name === 'lesson_resume' ? 'lesson/resume' : 'lesson');
        },
    });
    return { instance, headers };
}

async function runResumeHttp(fixture) {
    await fixture.instance.prepare(); await fixture.instance.post(); return fixture.instance.response.body;
}

describe('direct classroom audio and video', () => {
    before(setupDatabase);
    beforeEach(() => { mediaConfig = () => ({ provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) }); });
    const ready = side => side.sent.find(m => m.type === 'ready');
    const signals = side => side.sent.filter(m => m.type === 'av-signal');
    const offer = (room, side) => ({ type: 'av-signal', kind: 'offer', sdp: 'v=0\r\na=test\r\n', attempt: 'try1',
        lessonId: room._id, targetStreamId: ready(side).ownStreamId });
    it('routes SDP, trickle ICE and mute state to the currently admitted peer and fences stale sockets', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(ready(teacher).avTransport, 'direct'); assert.equal(ready(student).avTransport, 'direct');
        assert(ready(teacher).trtc && ready(student).trtc, 'detail screen can join its separate cloud stream');
        assert(ready(teacher).iceServers.some(server => server.urls.startsWith('stun:')));
        const sdp = offer(room, student);
        await teacher.instance.message(sdp);
        const { sdp: _sdp, ...base } = sdp;
        await teacher.instance.message({ ...base, kind: 'ice', candidate: { candidate: 'candidate:testing', sdpMid: '0' } });
        await teacher.instance.message({ ...base, kind: 'media', audio: true, video: false });
        await student.instance.message({ ...offer(room, teacher), kind: 'answer' });
        await student.instance.message({ ...base, targetStreamId: ready(teacher).ownStreamId, kind: 'media',
            audio: false, video: false, checkVoiceUplink: true });
        await student.instance.message(offer(room, teacher));
        await teacher.instance.message({ ...sdp, targetStreamId: 'other-connection' });
        await teacher.instance.message({ ...sdp, lessonId: 'other-lesson' });
        await settle();
        assert.deepEqual(signals(student).map(m => m.kind), ['offer', 'ice', 'media']);
        assert.deepEqual(signals(teacher).map(m => m.kind), ['answer', 'media']);
        assert.equal(signals(teacher)[1].checkVoiceUplink, true);
        assert.equal(signals(student)[0].streamId, ready(teacher).ownStreamId);
        const replacement = connection(10); await connect(replacement, 10, room._id, tab(10), 'hybrid');
        assert.equal(ready(replacement).avTransport, 'direct');
        await teacher.instance.message(sdp);
        await teacher.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: ready(student).ownStreamId });
        await settle();
        assert.equal((await model.rooms.findOne({ _id: room._id })).avTransport, 'direct');
        assert.equal(signals(replacement).length, 0);
        await teacher.instance.message(offer(room, replacement)); await settle();
        assert.equal(signals(replacement).length, 1);
    });
    it('sends teacher desktop visibility only to the paired student and fences replaced connections', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const control = (to, sharing) => ({ type: 'teacher-screen', sharing, lessonId: room._id, targetStreamId: ready(to).ownStreamId });
        const states = side => side.sent.filter(m => m.type === 'teacher-screen');
        assert.equal(ready(student).teacherScreen, true);
        await teacher.instance.message(control(student, true));
        await student.instance.message(control(teacher, true));
        await teacher.instance.message({ ...control(student, false), lessonId: 'unrelated-lesson' });
        await teacher.instance.message(control(student, false)); await settle();
        assert.deepEqual(states(student).map(m => m.sharing), [true, false]);
        assert.equal(states(teacher).length, 0);
        const old = control(student, true);
        const replacement = connection(10); await connect(replacement, 10, room._id, tab(10), 'hybrid');
        await teacher.instance.message(old); await settle(); assert.equal(states(replacement).length, 0);
        await teacher.instance.message(control(replacement, true)); await settle();
        assert.equal(states(replacement).length, 1);
    });
    function incidents(lessonId) {
        const { platformLessonDiagnostics } = load('packages/hydrooj/src/model/platform_lesson_diagnostics.ts', {
            '../error': {}, '../lib/platform_lesson_usage': { REPORT_ZONE: 'Asia/Shanghai' }, './lesson': model,
            './lesson_media_usage': load('packages/hydrooj/src/model/lesson_media_usage.ts', {
                '../service/db': { collection: (name) => database.collection(name) },
            }),
        });
        return platformLessonDiagnostics(0, Date.now() + 1000, { traceLesson: lessonId });
    }
    it('shows first Tencent AV reports per endpoint from the handoff decision without treating them as audio downtime', async () => {
        const { room } = await activePair('hybrid');
        const usage = database.collection('lesson.media.usage');
        const decision = Date.now() - 60000;
        const at = ms => new Date(decision + ms);
        const span = (uid, from, to, extra = {}) => ({
            lessonId: room._id, uid, startAt: at(from), endAt: at(to), trtcAv: true, ...extra,
        });
        await model.rooms.updateOne({ _id: room._id }, { $set: { avFallback: {
            at: at(0), role: 'student', reason: 'quality', diagnostics: { at: at(-3500) },
        } } });
        await usage.insertMany([
            span(2, -10000, 0), span(10, 1000, 6000, { trtcScreen: true, trtcAv: false }),
            span(2, 100, 5100, { lessonId: 'unrelated' }), span(11, 500, 5500),
        ]);
        const observation = async () => (await incidents(room._id)).observation;
        assert.equal(await observation(), '尚无腾讯音视频通道上报');
        await usage.insertMany([span(10, 17000, 22000), span(10, 3400, 9000)]);
        assert.match(await observation(), /^学员端已上报腾讯音视频通道.*老师端未上报.*学员端 3\.4 秒.*无法据此判断静音时长/);
        await usage.insertOne(span(2, 1200, 6200));
        assert.match(await observation(), /^老师端、学员端已上报腾讯音视频通道.*老师端 1\.2 秒.*学员端 3\.4 秒/);
        await usage.insertOne(span(2, -1200, 1000));
        assert.match(await observation(), /老师端记录跨越切换时刻，时差未知.*学员端 3\.4 秒/);
        await usage.insertOne(span(10, 0, 3200));
        assert.match(await observation(), /学员端 0\.0 秒/);
    });
    it('records only recognized audio receiver codecs on voice samples and handoffs, keeping older messages valid', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(ready(student).redundantAudio, true);
        const targetStreamId = ready(teacher).ownStreamId;
        const quality = audioCodec => ({ type: 'pulse', quality: { targetStreamId,
            evidence: { trigger: 'sample', concealPct: 13, audioCodec } } });
        const handoff = (trigger, audioCodec) => ({ type: 'av-fallback', lessonId: room._id, targetStreamId,
            reason: 'quality', evidence: { trigger, concealPct: 20, audioCodec } });
        for (const invalid of ['audio/red', 'RED', 'id-123', 0, null, {}, ['red']]) {
            assert.throws(() => protocol.validateLessonMessage(quality(invalid)), code('INVALID_MESSAGE'));
            assert.throws(() => protocol.validateLessonMessage(handoff('audio-stalled', invalid)), code('INVALID_MESSAGE'));
        }
        assert.throws(() => protocol.validateLessonMessage(handoff('video-continuous', 'red')), code('INVALID_MESSAGE'));
        protocol.validateLessonMessage(JSON.parse(JSON.stringify(quality())));
        protocol.validateLessonMessage(JSON.parse(JSON.stringify(handoff('audio-intermittent'))));
        await student.instance.message(quality('red'));
        await settle();
        await student.instance.message(handoff('audio-continuous', 'opus'));
        await settle();
        const { samples } = await incidents(room._id);
        assert.match(samples.find(s => s.label === '音视频直连采样').metrics.join(' '), /接收编码 RED.*声音补偿率峰值 13%/);
        assert.match(samples.find(s => s.label === '主音视频切换腾讯').metrics.join(' '), /接收编码 Opus.*声音补偿率峰值 20%/);
    });
    it('preserves zero and positive incoming checks in main and student screen incident details, leaving old samples unknown', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        for (const side of [teacher, student]) {
            assert.equal(ready(side).setupCheckIncoming, true);
            await side.instance.message({ type: 'pulse', screenDirect: true });
            await settle();
        }
        const lessonId = room._id;
        const screenId = 'student-screen-timeout';
        await teacher.instance.message({ type: 'screen-view', lessonId, watching: true, mode: 'detail', screenId });
        await settle();
        const { requestId } = student.sent.filter(m => m.type === 'screen-view').at(-1);
        await student.instance.message({ type: 'screen-state', lessonId, state: 'sharing', requestId });
        await settle();
        const setup = received => ({ stage: 'checking-path', localCandidates: 'mapped', remoteCandidates: 'mapped', elapsedMs: 12000,
            checks: { atMs: 11000, measured: 4, sent: 3, answered: 0, received } });
        await teacher.instance.message({ type: 'screen-fallback', lessonId, screenId, publisher: 'student',
            targetStreamId: ready(student).ownStreamId, reason: 'connect-timeout', setup: setup(2) });
        await settle();
        await student.instance.message({ type: 'av-fallback', lessonId, targetStreamId: ready(teacher).ownStreamId,
            reason: 'timeout', evidence: { trigger: 'connect-timeout', setup: setup(0) } });
        await settle();
        const screens = database.collection('lesson.screen.fallback');
        assert.deepEqual((await screens.findOne({ lessonId })).setup, setup(2));
        assert.deepEqual((await model.rooms.findOne({ _id: lessonId })).avFallback.evidence.setup, setup(0));
        const { samples } = await incidents(lessonId);
        assert.match(samples.find(s => s.label === '主音视频切换腾讯').metrics.join(' '), /0 条收到过对端发来的探测/);
        assert.match(samples.find(s => s.label === '学员屏幕切换腾讯').metrics.join(' '), /2 条收到过对端发来的探测/);
        await screens.updateOne({ lessonId }, { $unset: { 'setup.checks.received': '' } });
        const old = (await incidents(lessonId)).samples.find(s => s.label === '学员屏幕切换腾讯').metrics.join(' ');
        assert.match(old, /3 条发过探测，0 条收到过应答/);
        assert.doesNotMatch(old, /收到过对端发来的探测/);
    });
    it('routes the two authenticated desktop sessions independently and persists only the first fallback cause per session', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(ready(student).screenDirect, true);
        const send = (side, msg) => side.instance.message({ lessonId: room._id, ...msg });
        const received = (side, type) => side.sent.filter(message => message.type === type);
        for (const side of [teacher, student]) { await side.instance.message({ type: 'pulse', screenDirect: true }); await settle(); }
        assert.equal(received(teacher, 'peer').at(-1).screenDirect, true);
        assert.equal(received(student, 'peer').at(-1).screenDirect, true);
        const base = (target, publisher, screenId) => ({ lessonId: room._id, targetStreamId: ready(target).ownStreamId, publisher, screenId });
        const hdOffer = (target, publisher, id) => ({ ...base(target, publisher, id), type: 'screen-signal', attempt: 'try01',
            kind: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' });
        const teacherOffer = hdOffer(student, 'teacher', 'teacher-desktop-one');
        const studentOffer = hdOffer(teacher, 'student', 'learner-desktop-one');
        const teach = { type: 'teacher-screen', targetStreamId: ready(student).ownStreamId, sharing: true, screenId: teacherOffer.screenId };
        const view = { type: 'screen-view', watching: true, mode: 'detail', screenId: studentOffer.screenId };
        await send(teacher, teacherOffer);
        await send(teacher, teach); await settle();
        await send(teacher, teacherOffer); await send(student, { ...teacherOffer, targetStreamId: ready(teacher).ownStreamId });
        await send(teacher, view); await settle();
        await send(student, studentOffer);
        assert.equal(received(teacher, 'screen-signal').length, 0, 'learner capture requires consent for this viewing request');
        await send(student, { type: 'screen-state', state: 'sharing', requestId: received(student, 'screen-view').at(-1).requestId }); await settle();
        await send(student, studentOffer); await settle();
        assert.equal(received(teacher, 'screen-signal').length, 1);
        assert.equal(received(student, 'screen-signal').length, 1);
        const fallback = { type: 'screen-fallback', reason: 'video-loss', lossPct: 18, jitterMs: 27, badMs: 10000,
            width: 1280, height: 720, captureWidth: 1920, captureHeight: 1080, rttMs: 300, limitation: 'bandwidth', fps: 2 };
        await Promise.all([send(teacher, { ...base(student, 'teacher', teacherOffer.screenId), ...fallback }),
            send(student, { ...base(teacher, 'teacher', teacherOffer.screenId), ...fallback, lossPct: 30 })]); await settle();
        const coll = database.collection('lesson.screen.fallback');
        const rows = await coll.find({ lessonId: room._id }).toArray(); assert.equal(rows.length, 1);
        for (const side of [teacher, student]) {
            const grant = received(side, 'screen-transport').at(-1);
            assert.equal(grant.transport, 'trtc'); assert.equal(grant.publisher, 'teacher'); assert.equal(grant.screenId, teacherOffer.screenId);
            assert.equal(grant.targetStreamId, ready(side).ownStreamId);
        }
        assert.equal(rows[0].reason, 'video-loss'); assert.equal(rows[0].at instanceof Date, true);
        for (const key of ['width', 'height', 'captureWidth', 'captureHeight', 'rttMs', 'limitation', 'fps']) assert.equal(rows[0][key], fallback[key]);
        assert.equal(rows[0].lossPct, rows[0].role === 'teacher' ? 18 : 30);
        assert.equal((await model.rooms.findOne({ _id: room._id })).avTransport, 'direct');
        await send(teacher, teacherOffer);
        await send(student, studentOffer);
        await send(teacher, { type: 'av-fallback', reason: 'timeout', targetStreamId: ready(student).ownStreamId }); await settle();
        await send(student, studentOffer); await settle();
        assert.equal(received(student, 'screen-signal').length, 1, 'teacher desktop stays on cloud');
        assert.equal(received(teacher, 'screen-signal').length, 3, 'student desktop survives both other route changes');
        await send(teacher, { type: 'screen-view', watching: true, mode: 'preview', snapshots: true }); await settle();
        await send(student, studentOffer);
        await send(teacher, { ...base(student, 'student', studentOffer.screenId), ...fallback });
        await send(teacher, { ...teach, screenId: 'new-teacher-desktop' }); await settle();
        await send(teacher, teacherOffer); await send(teacher, { ...teacherOffer, screenId: 'new-teacher-desktop' }); await settle();
        assert.equal(received(teacher, 'screen-signal').length, 3);
        assert.equal(received(student, 'screen-signal').length, 2);
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 1);
        const replacement = connection(10); await connect(replacement, 10, room._id, tab(10), 'hybrid');
        await send(teacher, { ...teacherOffer, screenId: 'new-teacher-desktop' });
        assert.equal(received(replacement, 'screen-signal').length, 0);
        assert.equal(received(teacher, 'peer').at(-1).screenDirect, false);
    });
    it('negotiates camera-docked screen previews with consent and falls back only to snapshots', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const received = (side, type) => side.sent.filter(message => message.type === type);
        const send = async (side, msg) => { await side.instance.message({ lessonId: room._id, ...msg }); await settle(); };
        const direct = async (side, preview) => {
            await side.instance.message({ type: 'pulse', screenDirect: true, ...(preview && { screenPreviewDirect: true }) });
            await settle();
        };
        const offer = (id) => ({ type: 'screen-signal', publisher: 'student', screenId: id, targetStreamId: ready(teacher).ownStreamId,
            attempt: 'preview1', kind: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' });
        const fallback = (id) => ({ type: 'screen-fallback', publisher: 'student', screenId: id, targetStreamId: ready(student).ownStreamId, reason: 'video-loss' });
        const preview = { type: 'screen-view', watching: true, mode: 'preview', snapshots: true, screenId: 'preview-first' };
        const detail = { type: 'screen-view', watching: true, mode: 'detail', screenId: 'detail-second' };
        const coll = database.collection('lesson.screen.fallback');
        assert.equal(ready(student).screenPreviewDirect, true);
        await direct(teacher, true); await direct(student, false);
        assert.equal(received(teacher, 'peer').at(-1).screenPreviewDirect, false);
        await send(teacher, preview);
        const grant = { type: 'screen-state', state: 'sharing', snapshots: true, requestId: received(student, 'screen-view').at(-1).requestId };
        await send(student, grant);
        await send(student, offer(preview.screenId)); await send(teacher, fallback(preview.screenId));
        assert.equal(received(teacher, 'screen-signal').length, 0);
        assert.equal(received(student, 'screen-transport').length, 0, 'a client supporting only full-size direct screens keeps its JPEG preview');
        await send(student, { type: 'screen-snapshot', seq: 1, data: jpeg() });
        assert.equal(received(teacher, 'screen-snapshot').length, 1);
        await send(teacher, { type: 'screen-view', watching: false });
        await direct(student, true);
        assert.equal(received(teacher, 'peer').at(-1).screenPreviewDirect, true);
        await send(teacher, preview);
        await send(student, grant); // Consent from the previous request.
        await send(student, offer(preview.screenId));
        assert.equal(received(teacher, 'screen-signal').length, 0);
        await send(student, { ...grant, requestId: received(student, 'screen-view').at(-1).requestId });
        await send(student, offer(preview.screenId));
        assert.equal(received(teacher, 'screen-signal').at(-1).screenId, preview.screenId);
        const deliver = student.instance.onLessonEvent.bind(student.instance);
        student.instance.onLessonEvent = (event) => event.message.type === 'screen-transport' ? Promise.resolve() : deliver(event);
        await send(teacher, fallback(preview.screenId));
        assert.equal(received(teacher, 'screen-transport').at(-1).transport, 'snapshot');
        assert.equal(received(student, 'screen-transport').length, 0);
        await send(teacher, preview); // A normal view heartbeat repairs the lost handoff.
        assert.equal(received(student, 'screen-transport').at(-1).transport, 'snapshot');
        student.instance.onLessonEvent = deliver;
        await send(student, offer(preview.screenId));
        assert.equal(received(teacher, 'screen-signal').length, 1);
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0);
        await send(teacher, detail);
        await send(teacher, fallback(preview.screenId)); await send(student, offer(detail.screenId));
        assert.equal(received(teacher, 'screen-signal').at(-1).screenId, detail.screenId);
        assert.equal(received(student, 'screen-transport').length, 1, 'stale preview fallback cannot degrade an expanded screen');
        await send(teacher, { ...preview, screenId: 'preview-third' });
        await send(teacher, fallback(detail.screenId)); await send(student, offer('preview-third'));
        assert.equal(received(teacher, 'screen-signal').at(-1).screenId, 'preview-third');
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0, 'a late HD failure cannot send a new preview to Tencent');
        await send(teacher, { type: 'screen-view', watching: false });
        const previous = received(teacher, 'screen-signal').length;
        await send(student, offer('preview-third'));
        assert.equal(received(teacher, 'screen-signal').length, previous);
    });
    it('records an older teacher desktop as compatibility only after authorized cloud media and handshake grace', async t => {
        const { room, teacher, student } = await activePair('hybrid');
        const realNow = Date.now; let now = realNow(); Date.now = () => now; t.after(() => { Date.now = realNow; });
        const coll = database.collection('lesson.screen.fallback');
        const send = (side, msg) => side.instance.message({ lessonId: room._id, ...msg });
        const idle = { directAv: true, trtcAv: false, trtcScreen: false, trtcJoined: false, trtcCameraPixels: 0, trtcScreenPixels: 0 };
        await teacher.instance.message({ type: 'pulse', usage: { ...idle, trtcScreen: true, trtcJoined: true, trtcScreenPixels: 1280 * 720 } });
        await send(teacher, { type: 'teacher-screen', sharing: true, targetStreamId: ready(student).ownStreamId });
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0);
        await teacher.instance.message({ type: 'pulse', usage: { ...idle, trtcScreen: true, trtcJoined: true, trtcScreenPixels: 1280 * 720 } });
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0, 'a newly joined browser can still advertise direct screen');
        now += 5000;
        await teacher.instance.message({ type: 'pulse', usage: { ...idle, trtcScreen: true, trtcJoined: true, trtcScreenPixels: 1280 * 720 } });
        await settle();
        const row = await coll.findOne({ lessonId: room._id });
        assert.equal(row.reason, 'unsupported'); assert.equal(row.publisher, 'teacher'); assert.equal(row.uid, 2);
        assert.equal((await model.rooms.findOne({ _id: room._id })).avTransport, 'direct');
    });
    it('preserves an old learner’s cloud detail view and attributes its compatibility route once', async t => {
        const { room, teacher } = await activePair('hybrid');
        await teacher.instance.message({ type: 'pulse', screenDirect: true }); await settle();
        const legacy = connection(10); await connect(legacy, 10, room._id, tab(10), true);
        const realNow = Date.now; let now = realNow(); Date.now = () => now; t.after(() => { Date.now = realNow; });
        const id = 'view-legacy-detail';
        const send = (side, msg) => side.instance.message({ lessonId: room._id, ...msg });
        await send(teacher, { type: 'screen-view', watching: true, mode: 'detail', screenId: id }); await settle();
        assert(legacy.sent.some(m => m.type === 'screen-view' && m.mode === 'detail'));
        const fallback = { type: 'screen-fallback', publisher: 'student', screenId: id, targetStreamId: legacy.instance.connectionId, reason: 'unsupported' };
        await send(teacher, fallback);
        const coll = database.collection('lesson.screen.fallback');
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0);
        await send(legacy, { type: 'screen-state', state: 'sharing' }); await settle();
        now += 5000;
        await send(teacher, fallback); await send(teacher, fallback); await settle();
        const reports = await coll.find({ lessonId: room._id }).toArray();
        assert.equal(reports.length, 1); assert.equal(reports[0].publisher, 'student');
        assert.equal(reports[0].role, 'teacher'); assert.equal(reports[0].reason, 'unsupported');
        assert(teacher.sent.some(m => m.type === 'screen-transport' && m.screenId === id));
        assert(legacy.sent.every(m => m.type !== 'screen-signal' && m.type !== 'screen-transport'));
    });
    it('meters received direct desktop independently of voice and recovers a missed desktop route notification', async t => {
        const { room, teacher, student } = await activePair('hybrid');
        for (const side of [teacher, student]) { await side.instance.message({ type: 'pulse', screenDirect: true }); await settle(); }
        const realNow = Date.now;
        const start = realNow(); let at = start;
        Date.now = () => at; t.after(() => { Date.now = realNow; });
        const screenId = 'meter-teacher-screen';
        await teacher.instance.message({ type: 'teacher-screen', lessonId: room._id, targetStreamId: ready(student).ownStreamId, sharing: true, screenId });
        await settle();
        const usage = { directAv: true, trtcAv: false, trtcScreen: false, trtcJoined: false, trtcCameraPixels: 0, trtcScreenPixels: 0,
            directTeacherScreen: true, directStudentScreen: true }; // No grant for a student screen.
        for (let n = 1; n <= 2; n++) { at = start + n * 5000; await student.instance.message({ type: 'pulse', usage }); }
        const span = await database.collection('lesson.media.usage').findOne({ lessonId: room._id });
        assert.deepEqual([span.uid, span.directTeacherScreen, span.directStudentScreen, span.trtcScreen, span.directAv, +span.endAt - +span.startAt],
            [10, true, false, false, true, 5000]);
        // Persisted by the peer process while IPC was unavailable. Only this screen should change on the next heartbeat.
        const _id = [room._id, ready(teacher).ownStreamId, ready(student).ownStreamId, 'teacher', screenId].join(':');
        await database.collection('lesson.screen.fallback').insertOne({ _id, lessonId: room._id, publisher: 'teacher', screenId, reason: 'disconnected' });
        at += 5000;
        for (const side of [teacher, student]) {
            await side.instance.message({ type: 'pulse', usage });
            await settle();
            const transport = side.sent.filter(m => m.type === 'screen-transport').at(-1);
            assert.equal(transport?.reason, 'disconnected'); assert.equal(transport?.screenId, screenId);
            assert.equal(transport?.targetStreamId, ready(side).ownStreamId);
        }
        at += 5000; await student.instance.message({ type: 'pulse', usage });
        at += 5000; await student.instance.message({ type: 'pulse', usage });
        const last = await database.collection('lesson.media.usage').find({ lessonId: room._id, uid: 10 }).sort({ startAt: -1 }).limit(1).next();
        assert.deepEqual([last.directTeacherScreen, last.trtcScreen, last.directAv], [false, false, true]);
    });
    it('commits simultaneous fallback once for both roles, keeps it through reconnect, then starts the next class direct', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const fallback = side => ({ type: 'av-fallback', lessonId: room._id, targetStreamId: ready(side).ownStreamId,
            reason: 'quality', evidence: { trigger: 'audio-intermittent', lossPct: side === student ? 15 : 28, badMs: 8000, windowMs: 22000 } });
        await Promise.all([teacher.instance.message(fallback(student)), student.instance.message(fallback(teacher))]); await settle();
        const stored = await model.rooms.findOne({ _id: room._id });
        assert.equal(stored.avTransport, 'trtc');
        assert.equal(stored.avFallback.reason, 'quality');
        assert(stored.avFallback.at instanceof Date);
        assert([2, 10].includes(stored.avFallback.uid));
        const teacherWon = stored.avFallback.uid === 2;
        assert.equal(stored.avFallback.role, teacherWon ? 'teacher' : 'student');
        assert.deepEqual(stored.avFallback.evidence, fallback(teacherWon ? student : teacher).evidence);
        assert.equal(busCalls.filter(call => call.event.message.type === 'av-transport').length, 2);
        for (const side of [teacher, student]) assert(side.sent.some(m => m.type === 'av-transport' && m.avTransport === 'trtc'));
        const replacement = connection(2); await connect(replacement, 2, room._id, tab(2), 'hybrid');
        assert.equal(ready(replacement).avTransport, 'trtc');
        await replacement.instance.message(offer(room, student)); await settle();
        assert.equal(signals(student).length, 0);
        await replacement.instance.message({ ...fallback(student), reason: 'timeout', evidence: { trigger: 'disconnected' } });
        assert.deepEqual((await model.rooms.findOne({ _id: room._id })).avFallback, stored.avFallback);
        await model.finish(2, 'class-a', room._id, 'ended', handlers.emitLesson);
        const next = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        assert.equal((await model.rooms.findOne({ _id: next._id })).avTransport, 'direct');
    });
    it('records only authenticated receiver quality and keeps the worst sample in a bounded interval', async t => {
        const { room, teacher, student } = await activePair('hybrid');
        assert(ready(student).avDiagnostics);
        const realNow = Date.now;
        let now = Math.ceil(realNow() / 30000) * 30000;
        Date.now = () => now;
        t.after(() => { Date.now = realNow; });
        const coll = database.collection('lesson.media.quality');
        const targetStreamId = ready(teacher).ownStreamId;
        const beat = async (source, percentage, target = targetStreamId) => {
            await source.instance.message({ type: 'pulse', quality: { targetStreamId: target,
                evidence: { trigger: 'sample', lossPct: percentage, windowMs: 2000 } } });
            await settle();
        };
        await beat(connection(11), 91);
        await beat(student, 55, 'retired-lease');
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0);
        await beat(student, 2);
        now += 5000; await beat(student, 24);
        now += 5000; await beat(student, 0);
        const rows = await coll.find({ lessonId: room._id }).toArray();
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].role, rows[0].uid, rows[0].evidence.lossPct], ['student', 10, 24]);
        assert.equal(+rows[0].at, now - 5000);
        assert.equal((await model.rooms.findOne({ _id: room._id })).avTransport, 'direct');
        await student.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId, reason: 'arbitrary old client string' });
        assert.equal((await model.rooms.findOne({ _id: room._id })).avFallback.reason, 'unspecified');
        await settle();
        now += 5000; await beat(student, 99);
        assert.equal((await coll.findOne({ lessonId: room._id })).evidence.lossPct, 24);
    });
    it('correlates authenticated endpoint metrics with the receiver incident, including a closer late heartbeat', async t => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(ready(teacher).audioDiagnostics, true);
        const tId = ready(teacher).ownStreamId, sId = ready(student).ownStreamId;
        const coll = database.collection('lesson.media.quality');
        const realNow = Date.now;
        let now = Math.ceil(realNow() / 30000) * 30000;
        Date.now = () => now; t.after(() => { Date.now = realNow; });
        const start = now;
        const teacherMetrics = { targetStreamId: sId, ageMs: 0, rttMs: 74, audioSendKbps: 30,
            teacherScreen: { mode: 'detail', kbps: 1700 }, studentScreen: { mode: 'preview', kbps: 200 } };
        await teacher.instance.message({ type: 'pulse', endpoint: teacherMetrics });
        assert.equal(await coll.countDocuments({ lessonId: room._id }), 0);
        now += 4000;
        const receiver = { targetStreamId: tId, ageMs: 1250, rttMs: 117, teacherScreen: { mode: 'detail', kbps: 1400 } };
        await student.instance.message({ type: 'pulse', quality: { targetStreamId: tId, ageMs: 1250,
            evidence: { trigger: 'sample', concealPct: 11 }, endpoint: receiver } });
        await settle();
        const read = () => coll.findOne({ lessonId: room._id });
        const first = await read();
        assert.deepEqual([first.role, +first.diagnostics.at, +first.diagnostics.student.at, first.diagnostics.student.rttMs,
            first.diagnostics.teacher.audioSendKbps, first.diagnostics.teacher.rttMs, first.diagnostics.teacher.studentScreen.kbps],
        ['student', start + 2750, start + 2750, 117, 30, 74, 200]);
        now += 1000;
        await teacher.instance.message({ type: 'pulse', endpoint: { ...teacherMetrics, targetStreamId: 'retired-socket', ageMs: 2250, audioSendKbps: 999 } });
        assert.equal((await read()).diagnostics.teacher.audioSendKbps, 30);
        await teacher.instance.message({ type: 'pulse', endpoint: { ...teacherMetrics, ageMs: 2250, audioSendKbps: 23 } });
        await settle();
        assert.equal((await read()).diagnostics.teacher.audioSendKbps, 23);
        assert.equal(+((await read()).diagnostics.teacher.at), start + 2750);
        assert(!teacher.sent.concat(student.sent).some(m => m.type === 'endpoint-reading' || m.diagnostics));
        // A more severe incident supersedes the same 30-second bucket. Do not
        // attach data older than six seconds or repopulate it with a late IPC.
        now += 12000;
        await student.instance.message({ type: 'pulse', quality: { targetStreamId: tId, ageMs: 0,
            evidence: { trigger: 'sample', concealPct: 40 } } });
        await settle();
        const second = await read();
        assert.equal(second.evidence.concealPct, 40);
        assert.equal(second.diagnostics.teacher, undefined);
        assert.equal(second.diagnostics.student, undefined);
        assert.notEqual(second.diagnostics.id, first.diagnostics.id);
        assert.equal((await model.rooms.findOne({ _id: room._id })).avTransport, 'direct');
    });
    it('preserves both screens and endpoint RTT on an audio fallback before the direct session is torn down', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const tId = ready(teacher).ownStreamId, sId = ready(student).ownStreamId;
        await teacher.instance.message({ type: 'pulse', endpoint: { ageMs: 10, targetStreamId: sId, rttMs: 240, audioSendKbps: 11,
            teacherScreen: { mode: 'trtc' }, studentScreen: { mode: 'snapshot', kbps: 74 } } });
        await student.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: tId, reason: 'quality', ageMs: 400,
            evidence: { trigger: 'audio-stalled', badMs: 8000, windowMs: 24000 },
            endpoint: { targetStreamId: tId, ageMs: 420, rttMs: 201 } });
        await settle();
        const result = await model.rooms.findOne({ _id: room._id });
        assert.equal(result.avTransport, 'trtc');
        const { diagnostics } = result.avFallback;
        assert.deepEqual([result.avFallback.role, diagnostics.student.rttMs, diagnostics.teacher.rttMs, diagnostics.teacher.audioSendKbps,
            diagnostics.teacher.teacherScreen.mode, diagnostics.teacher.teacherScreen.kbps, diagnostics.teacher.studentScreen.kbps],
        ['student', 201, 240, 11, 'trtc', undefined, 74]);
        assert(!teacher.sent.concat(student.sent).some(m => m.type === 'endpoint-reading' || m.diagnostics));
    });
    it('correlates camera loss with the exact sender and receiving teacher before switching to Tencent', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(ready(teacher).videoDiagnostics, true);
        assert.equal(ready(student).cameraReliefDiagnostics, true);
        assert.equal(ready(student).checkVoiceUplink, true);
        const tId = ready(teacher).ownStreamId, sId = ready(student).ownStreamId;
        await student.instance.message({ type: 'pulse', endpoint: { ageMs: 0, targetStreamId: tId, cameraSendKbps: 182, cameraReliefKbps: 220, rttMs: 51 } });
        await student.instance.message({ type: 'pulse', endpoint: { ageMs: 0, targetStreamId: 'retired-teacher', cameraSendKbps: 999 } });
        await teacher.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: sId, reason: 'quality', ageMs: 100,
            evidence: { trigger: 'video-continuous', lossPct: 12 },
            endpoint: { ageMs: 120, targetStreamId: sId, audioSendKbps: 25, rttMs: 97, studentScreen: { mode: 'preview', kbps: 78 } } });
        await settle();
        const result = await model.rooms.findOne({ _id: room._id });
        assert.equal(result.avTransport, 'trtc');
        const { diagnostics, role } = result.avFallback;
        assert.equal(diagnostics.student.cameraReliefKbps, 220);
        assert.equal(diagnostics.teacher.cameraReliefKbps, undefined);
        assert.deepEqual([role, diagnostics.student.cameraSendKbps, diagnostics.student.rttMs, diagnostics.teacher.audioSendKbps,
            diagnostics.teacher.rttMs, diagnostics.teacher.studentScreen.kbps], ['teacher', 182, 51, 25, 97, 78]);
        assert(!teacher.sent.concat(student.sent).some(m => m.type === 'endpoint-reading' || m.diagnostics));
    });
    it('honors a legacy camera fallback without assigning a sample to an unknown incident time', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        await student.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: ready(teacher).ownStreamId,
            reason: 'quality', evidence: { trigger: 'video-missing' } });
        const result = await model.rooms.findOne({ _id: room._id });
        assert.equal(result.avTransport, 'trtc');
        assert.equal(result.avFallback.evidence.trigger, 'video-missing');
        assert.equal(result.avFallback.diagnostics, undefined);
    });
    it('can fill a fallback with a late pre-switch pulse but does not attach post-switch measurements', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const tId = ready(teacher).ownStreamId, sId = ready(student).ownStreamId;
        await student.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: tId, reason: 'quality', ageMs: 300,
            evidence: { trigger: 'audio-continuous' } });
        await settle();
        async function diagnostics() { return (await model.rooms.findOne({ _id: room._id })).avFallback.diagnostics; }
        assert.equal((await diagnostics()).teacher, undefined);
        const pulse = ageMs => teacher.instance.message({ type: 'pulse', endpoint: { ageMs, targetStreamId: sId, audioSendKbps: 20 } });
        await pulse(0); await settle();
        assert.equal((await diagnostics()).teacher, undefined);
        await pulse(500); await settle();
        assert.equal((await diagnostics()).teacher.audioSendKbps, 20);
    });
    it('keeps fallback available to a stale reporter without correlating it to a current sample', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const tId = ready(teacher).ownStreamId;
        await student.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: tId, reason: 'quality', ageMs: 60000,
            evidence: { trigger: 'audio-continuous' }, endpoint: { targetStreamId: tId, ageMs: 0, rttMs: 10 } });
        const result = await model.rooms.findOne({ _id: room._id });
        assert.equal(result.avTransport, 'trtc');
        assert.equal(result.avFallback.evidence.trigger, 'audio-continuous');
        assert.equal(result.avFallback.diagnostics, undefined);
    });
    it('an older Tencent-only browser latches cloud and older active rooms retain their original provider', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const teacher = connection(2); await connect(teacher, 2, room._id, tab(2), 'hybrid');
        assert.equal(ready(teacher).avTransport, 'direct');
        const student = connection(10); await connect(student, 10, room._id, tab(10), true);
        assert(ready(student).trtc);
        assert(teacher.sent.some(m => m.type === 'av-transport' && m.avTransport === 'trtc'));
        const { avFallback } = await model.rooms.findOne({ _id: room._id });
        assert.deepEqual([avFallback.role, avFallback.uid, avFallback.reason], ['student', 10, 'compatibility']);
        await model.rooms.updateOne({ _id: room._id }, { $unset: { avTransport: '' } }); // Pre-upgrade room.
        const fresh = connection(10); await connect(fresh, 10, room._id, tab(10), 'hybrid');
        assert.equal(ready(fresh).avTransport, 'trtc');
    });
    it('reconciles a lost fallback announcement without restarting either browser', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        const stored = await model.rooms.findOne({ _id: room._id });
        await model.switchAvToTrtc(stored, quiet, room.teacherUid, 'timeout'); // Simulate a missed cross-process notification.
        assert(!teacher.sent.some(m => m.type === 'av-transport'));
        await Promise.all([teacher.instance.message({ type: 'pulse' }), student.instance.message({ type: 'pulse' })]);
        for (const side of [teacher, student]) assert(side.sent.some(m => m.type === 'av-transport' && m.avTransport === 'trtc'));
        await teacher.instance.message(offer(room, student)); await settle();
        assert.equal(signals(student).length, 0);
    });
});

describe('learner whole-screen media authorization', () => {
    before(setupDatabase);
    it('relays only opted-in TRTC preview JPEGs and fences snapshots when either side changes modes or revokes consent', async () => {
        mediaConfig = () => ({ provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) });
        const { room, teacher, student } = await activePair(true);
        assert(teacher.sent.find(m => m.type === 'ready').screenSnapshots);
        const send = (peer, message) => peer.instance.message({ lessonId: room._id, ...message });
        const shot = seq => ({ type: 'screen-snapshot', seq, data: jpeg(480, 270) });
        const view = { type: 'screen-view', watching: true, mode: 'preview', snapshots: true };
        const grant = { type: 'screen-state', state: 'sharing', snapshots: true };
        const pictures = peer => peer.sent.filter(m => m.type === 'screen-snapshot');
        await send(student, grant);
        await send(student, shot(0));
        await send(teacher, { type: 'screen-view', watching: true, mode: 'preview' }); // Older teacher.
        await send(student, shot(1));
        await send(student, { type: 'screen-state', state: 'sharing' }); // Older student.
        await send(teacher, view);
        await send(student, shot(2));
        assert.equal(pictures(teacher).length, 0);
        await send(student, grant);
        await send(teacher, shot(0));
        await send(student, shot(3));
        await send(student, shot(4));
        await send(student, { ...shot(5), type: 'screen' });
        assert.deepEqual(pictures(teacher).map(m => m.seq), [3]);
        assert.equal(pictures(student).length, 0);
        assert(!teacher.sent.some(m => m.type === 'screen'));
        const envelope = busCalls.find(call => call.event.message.type === 'screen-snapshot').event;
        // A normal control heartbeat must not discard an in-flight screenshot.
        await send(teacher, view);
        await send(student, grant);
        await teacher.instance.onLessonEvent({ ...envelope, message: { ...envelope.message, seq: 4 } });
        assert.deepEqual(pictures(teacher).map(m => m.seq), [3, 4]);
        // Simulate an as-yet unseen in-flight frame arriving across a quick mode change.
        const pending = { ...envelope, message: { ...envelope.message, seq: 6 } };
        await send(teacher, { type: 'screen-view', watching: true, mode: 'detail' });
        await teacher.instance.onLessonEvent(pending);
        await send(teacher, view);
        await teacher.instance.onLessonEvent(pending);
        const latestView = student.sent.filter(m => m.type === 'screen-view').at(-1).snapshotVersion;
        const fresh = { ...pending, snapshotAgreement: { ...pending.snapshotAgreement, view: latestView } };
        await send(student, { type: 'screen-state', state: 'stopped' });
        await teacher.instance.onLessonEvent(fresh);
        await send(student, grant);
        await teacher.instance.onLessonEvent(fresh);
        assert.deepEqual(pictures(teacher).map(m => m.seq), [3, 4]);
    });
    const screens = fixture => fixture.sent.filter(message => message.type === 'screen');
    async function shareScreen(pair) {
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true });
        await settle();
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' });
        await settle();
    }
    const screenFrame = (pair, seq = 0) => ({ type: 'screen', lessonId: pair.room._id, seq, data: jpeg(1280, 720) });
    it('requires the current teacher request and learner grant for screen windows, and drops desktop packets before camera and voice', async () => {
        const pair = await activePair(); const { teacher, student, room } = pair;
        assert.equal(teacher.sent.find(m => m.type === 'ready').screenFlow, true);
        const request = seq => ({ type: 'screen-window', lessonId: room._id, seq, level: 2, seen: 0 });
        const received = fixture => fixture.sent.filter(m => m.type === 'screen-window');
        await teacher.instance.message(request(1)); await student.instance.message(request(1)); await settle();
        assert.equal(received(student).length, 0); assert.equal(received(teacher).length, 0);
        await teacher.instance.message({ type: 'screen-view', lessonId: room._id, watching: true, flow: true }); await settle();
        await new Promise(resolve => setTimeout(resolve, 130));
        await teacher.instance.message(request(2)); await settle(); assert.equal(received(student).length, 0);
        await student.instance.message({ type: 'screen-state', lessonId: room._id, state: 'sharing', flow: true }); await settle();
        assert(teacher.sent.some(m => m.type === 'screen-state' && m.flow === true));
        await new Promise(resolve => setTimeout(resolve, 130));
        await teacher.instance.message(request(3)); await settle(); assert.deepEqual(received(student).map(m => m.seq), [3]);
        teacher.instance.conn.bufferedAmount = 6 * 1024;
        await student.instance.message({ ...screenFrame(pair, 1), ticket: 3 });
        await student.instance.message({ type: 'video', lessonId: room._id, seq: 1, data: jpeg(), ticket: 1 });
        await student.instance.message({ type: 'audio', lessonId: room._id, seq: 1, data: audio }); await settle();
        assert.equal(screens(teacher).length, 0); assert(teacher.sent.some(m => m.type === 'video')); assert(teacher.sent.some(m => m.type === 'audio'));
        teacher.instance.conn.bufferedAmount = 0;
        await student.instance.message({ ...screenFrame(pair, 2), ticket: 3 }); await settle();
        assert.deepEqual(screens(teacher).map(m => [m.seq, m.ticket]), [[2, 3]]);
        const envelope = busCalls.find(call => call.event.message.type === 'screen-window').event;
        await teacher.instance.message({ type: 'screen-view', lessonId: room._id, watching: false }); await settle();
        await student.instance.onLessonEvent({ ...envelope, sentAt: Date.now() });
        await student.instance.message({ ...screenFrame(pair, 3), ticket: 3 }); await settle();
        assert.equal(received(student).length, 1); assert.equal(screens(teacher).length, 1);
        await student.instance.message({ type: 'screen-state', lessonId: room._id, state: 'stopped' });
        await teacher.instance.message({ type: 'screen-view', lessonId: room._id, watching: true, flow: true }); await settle();
        await teacher.instance.message(request(4)); await settle(); assert.equal(received(student).length, 1);
    });
    it('keeps a request identity through retries, accepts a learner receipt without granting capture, and discards a late refusal', async () => {
        const pair = await activePair('hybrid');
        const view = watching => pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching });
        const reply = (state, requestId) => pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state, requestId });
        await view(true); await settle();
        const first = pair.student.sent.findLast(m => m.type === 'screen-view').requestId;
        assert(Number.isSafeInteger(first) && first > 0);
        await view(true); await settle(); assert.equal(pair.student.sent.at(-1).requestId, first);
        await reply('requested', first); await settle();
        assert.equal(pair.teacher.sent.at(-1).state, 'requested'); assert.equal(pair.teacher.sent.at(-1).requestId, first);
        assert.equal(pair.teacher.instance.otherScreenSharing, false);
        await view(false); await view(true); await settle();
        const next = pair.student.sent.findLast(m => m.type === 'screen-view').requestId;
        assert(next > first);
        await reply('declined', first); await settle();
        assert.equal(pair.teacher.sent.filter(m => m.state === 'declined').length, 0);
        await reply('sharing', next); await settle();
        assert.equal(pair.teacher.sent.at(-1).state, 'sharing'); assert.equal(pair.teacher.sent.at(-1).requestId, next);
    });
    it('delivers a delayed fresh screen request without accepting a superseded control after withdrawal', async () => {
        const pair = await activePair();
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true }); await settle();
        const envelope = busCalls.findLast(call => call.event.message.type === 'screen-view').event;
        const delayed = { ...envelope, sentAt: Date.now() - 950, message: { ...envelope.message, controlVersion: envelope.message.controlVersion + 1 } };
        const before = pair.student.sent.filter(m => m.type === 'screen-view').length;
        await pair.student.instance.onLessonEvent(delayed);
        assert.equal(pair.student.sent.filter(m => m.type === 'screen-view').length, before + 1);
        await pair.student.instance.onLessonEvent({ ...delayed, message: { ...delayed.message, controlVersion: delayed.message.controlVersion + 1, watching: false } });
        await pair.student.instance.onLessonEvent(delayed);
        assert.equal(pair.student.sent.at(-1).watching, false);
    });
    it('requires both the teacher view request and learner sharing state before sending only to that teacher', async () => {
        const pair = await activePair();
        const teacherMember = await model.members.findOne({ _id: 2 });
        const studentReady = pair.student.sent.find(message => message.type === 'ready');
        assert.equal(studentReady.peerOnline, true);
        assert.equal(studentReady.peerStreamId, teacherMember.connectionId,
            'The student ready message identifies the already bound teacher for the initial screen handshake');
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0);
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true }); await settle();
        assert(pair.student.sent.some(message => message.type === 'screen-view' && message.watching && message.uid === 2));
        await pair.student.instance.message(screenFrame(pair, 1)); await settle();
        assert.equal(screens(pair.teacher).length, 0, 'A teacher request cannot grant learner screen consent');
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' }); await settle();
        assert(pair.teacher.sent.some(message => message.type === 'screen-state' && message.state === 'sharing' && message.uid === 10));
        await pair.student.instance.message(screenFrame(pair, 2)); await settle();
        assert.equal(screens(pair.teacher).length, 1);
        assert.equal(screens(pair.teacher)[0].uid, 10); assert.equal(screens(pair.student).length, 0);
        for (const name of ['lesson.room', 'lesson.member', 'lesson.booking.slot', 'lesson.resumption']) {
            assert(!JSON.stringify(await database.collection(name).find({}).toArray()).includes(screenFrame(pair).data));
        }
    });
    it('rejects learner view requests, teacher sharing states and frames, and forged routing without stopping camera or audio', async () => {
        const pair = await activePair(); await shareScreen(pair);
        const before = pair.student.sent.length;
        await pair.student.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true });
        await pair.teacher.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' });
        await pair.teacher.instance.message(screenFrame(pair));
        await pair.student.instance.message({ ...screenFrame(pair), uid: 11 });
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing', connectionId: 'forged-owner' });
        await settle();
        assert.equal(screens(pair.teacher).length, 0); assert.equal(screens(pair.student).length, 0);
        assert(pair.student.sent.slice(before).some(message => message.type === 'error'));
        assert(pair.teacher.sent.some(message => message.type === 'error'));
        await pair.teacher.instance.message({ type: 'video', lessonId: pair.room._id, seq: 0, data: jpeg() });
        await pair.student.instance.message({ type: 'audio', lessonId: pair.room._id, seq: 0, data: audio }); await settle();
        assert(pair.student.sent.some(message => message.type === 'video' && message.uid === 2));
        assert(pair.teacher.sent.some(message => message.type === 'audio' && message.uid === 10));
        assert.equal(pair.student.closed.length, 0); assert.equal(pair.teacher.closed.length, 0);
    });
    it('drops screen frames immediately when the teacher returns to the camera or learner stops sharing', async () => {
        const pair = await activePair(); await shareScreen(pair);
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 1);
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: false }); await settle();
        await pair.student.instance.message(screenFrame(pair, 1)); await settle();
        assert.equal(screens(pair.teacher).length, 1);
        assert(pair.student.sent.some(message => message.type === 'screen-view' && message.watching === false));
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true }); await settle();
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'stopped' }); await settle();
        await pair.student.instance.message(screenFrame(pair, 2)); await settle();
        assert.equal(screens(pair.teacher).length, 1);
        assert(pair.teacher.sent.some(message => message.type === 'screen-state' && message.state === 'stopped'));
    });
    it('keeps declined screen sharing idle until a later explicit learner sharing state', async () => {
        const pair = await activePair();
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true }); await settle();
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'declined' }); await settle();
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0);
        assert(pair.teacher.sent.some(message => message.type === 'screen-state' && message.state === 'declined'));
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' }); await settle();
        await pair.student.instance.message(screenFrame(pair, 1)); await settle();
        assert.equal(screens(pair.teacher).length, 1);
    });
    it('drops stale or backpressured screen frames and does not replay them after congestion clears', async () => {
        const pair = await activePair(); await shareScreen(pair);
        pair.teacher.instance.conn.bufferedAmount = 600 * 1024;
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0);
        pair.teacher.instance.conn.bufferedAmount = 0;
        const sender = await model.members.findOne({ _id: 10 }); const receiver = await model.members.findOne({ _id: 2 });
        await pair.teacher.instance.onLessonEvent({ uid: 2, lessonId: pair.room._id, connectionId: receiver.connectionId,
            sentAt: Date.now() - 2000, message: { ...screenFrame(pair, 1), uid: 10, streamId: sender.connectionId } });
        await settle(); assert.equal(screens(pair.teacher).length, 0);
        await pair.student.instance.message(screenFrame(pair, 2)); await settle();
        assert.equal(screens(pair.teacher).length, 1); assert.equal(screens(pair.teacher)[0].seq, 2);
    });
    it('fences old teacher view requests after a replacement media socket and requires the new pair handshake', async () => {
        const pair = await activePair(); await shareScreen(pair);
        const oldTeacher = await model.members.findOne({ _id: 2 });
        await model.resume(2, 'new-screen-teacher-tab', handlers.emitLesson); await settle();
        const replacement = connection(2); await connect(replacement, 2, pair.room._id, 'new-screen-teacher-tab');
        await pair.student.instance.message({ type: 'pulse' }); await replacement.instance.message({ type: 'pulse' }); await settle();
        const student = await model.members.findOne({ _id: 10 });
        const teacherReady = replacement.sent.find(message => message.type === 'ready');
        assert.equal(teacherReady.peerOnline, true);
        assert.equal(teacherReady.peerStreamId, student.connectionId,
            'A rebound teacher immediately receives the current learner stream identity');
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' }); await settle();
        await pair.student.instance.onLessonEvent({ uid: 10, lessonId: pair.room._id, connectionId: student.connectionId, sentAt: Date.now(),
            message: { type: 'screen-view', lessonId: pair.room._id, watching: true, uid: 2, streamId: oldTeacher.connectionId } });
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(replacement).length, 0);
        await replacement.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: true }); await settle();
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'sharing' }); await settle();
        await pair.student.instance.message(screenFrame(pair, 1)); await settle();
        assert.equal(screens(replacement).length, 1); assert.equal(screens(pair.teacher).length, 0);
    });
    it('ignores stale control envelopes and cross-room routing even after explicit sharing', async () => {
        const pair = await activePair(); await shareScreen(pair);
        const sender = await model.members.findOne({ _id: 2 }); const receiver = await model.members.findOne({ _id: 10 });
        await pair.teacher.instance.message({ type: 'screen-view', lessonId: pair.room._id, watching: false }); await settle();
        for (const overrides of [{ sentAt: Date.now() - 2000 }, { lessonId: 'different-screen-room' }, { connectionId: 'different-screen-connection' }]) {
            await pair.student.instance.onLessonEvent({ uid: 10, lessonId: pair.room._id, connectionId: receiver.connectionId,
                sentAt: Date.now(), message: { type: 'screen-view', lessonId: pair.room._id, watching: true,
                    uid: 2, streamId: sender.connectionId }, ...overrides });
        }
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0);
    });
    it('does not let a reordered sharing control revive screen packets after a newer learner stop', async () => {
        const pair = await activePair(); await shareScreen(pair);
        const sharing = busCalls.filter(item => item.event.message.type === 'screen-state' && item.event.message.state === 'sharing').at(-1).event;
        await pair.student.instance.message(screenFrame(pair)); await settle();
        const frame = busCalls.filter(item => item.event.message.type === 'screen').at(-1).event;
        assert.equal(screens(pair.teacher).length, 1);
        await pair.student.instance.message({ type: 'screen-state', lessonId: pair.room._id, state: 'stopped' }); await settle();
        await pair.teacher.instance.onLessonEvent(sharing);
        await pair.teacher.instance.onLessonEvent(frame);
        assert.equal(screens(pair.teacher).length, 1, 'A delayed same-socket sharing control must not override the newer stop');
    });
    it('stops screen relay when a learner leaves, even from the original still-open socket', async () => {
        const pair = await activePair(); await shareScreen(pair);
        await model.leave(10, 'class-a', pair.room._id, tab(10), handlers.emitLesson); await settle();
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0); assert(pair.student.closed.length);
    });
    it('ends screen transport immediately for both participants when the teacher ends class', async () => {
        const pair = await activePair(); await shareScreen(pair);
        await model.finish(2, 'class-a', pair.room._id, 'ended', handlers.emitLesson); await settle();
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0); assert(pair.student.closed.length); assert(pair.teacher.closed.length);
    });
    it('invalidates screen sending and receiving immediately on learner permission revocation', async () => {
        const pair = await activePair(); await shareScreen(pair);
        blocked.add(10); pair.student.instance.onUserPermissionsChanged(); pair.teacher.instance.onUserPermissionsChanged();
        await pair.student.instance.message(screenFrame(pair)); await settle();
        assert.equal(screens(pair.teacher).length, 0);
        await pair.student.timers[0](); await pair.teacher.timers[0]();
        assert(pair.student.closed.length); assert(pair.teacher.closed.length);
    });
});

describe('negotiated classroom image formats', () => {
    before(setupDatabase);
    // Two consecutive frames from Chromium's VP8 encoder for a 16x16 canvas.
    const keyFrame = '8AIAnQEqEAAQAAAHCIWFiJmEiAEkEBOtUB/AH9AQam9w/vp5X/+rs3HpB//V23/ynscV9H/lAgA=';
    const deltaFrame = 'sQEAABAJIADAAYH/oGAHeP735J//o4litJn/o43/3H4r/j8V/yAfv3A=';
    const video = (seq, key = true, ticket = 1) => ({ type: 'video', seq, key, frame: seq, ticket, codec: 'vp8', data: key ? keyFrame : deltaFrame });
    const cameraWindow = seq => ({ type: 'camera-window', seq, level: 3, codec: 'vp8', key: true });
    const screenWindow = seq => ({ type: 'screen-window', seq, level: 3 });
    const detail = { type: 'screen-view', watching: true, mode: 'detail', flow: true, tiles: true };
    const sharing = { type: 'screen-state', state: 'sharing', flow: true };
    const geometry = { x: 640, y: 360, width: 1920, height: 1080 };
    const tile = (seq, ticket = 1) => ({ type: 'screen', seq, ticket, tile: geometry, data: jpeg(160, 90) });
    const fullScreen = (seq, ticket) => ({ type: 'screen', seq, data: jpeg(1280, 720), ...(ticket && { ticket }) });
    const received = (fixture, type) => fixture.sent.filter(m => m.type === type);
    const envelope = type => busCalls.map(call => call.event).findLast(e => e.message.type === type);
    async function send(room, fixture, payload) {
        await fixture.instance.message({ lessonId: room._id, ...payload });
        await settle();
    }

    it('delivers desktop ink only to the authorized learner in the same expanded viewing session', async () => {
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(received(teacher, 'ready')[0].screenMarks, true);
        await send(room, teacher, detail);
        const requestId = received(student, 'screen-view').at(-1).requestId;
        const mark = { type: 'screen-mark', targetStreamId: student.instance.connectionId, requestId,
            mark: { width: 1280, height: 720, packet: { phase: 'start', sequence: 0, strokeId: 'stroke-teacher-1', points: [[10, 20]] } } };
        await send(room, teacher, mark);
        assert.equal(received(student, 'screen-mark').length, 0);
        await send(room, student, { ...sharing, requestId });
        await send(room, teacher, { ...mark, requestId: requestId + 10 });
        await send(room, teacher, { ...mark, targetStreamId: 'another-student-tab' });
        assert.equal(received(student, 'screen-mark').length, 0);
        await send(room, teacher, mark);
        assert.equal(received(student, 'screen-mark').length, 1);
        const oldMark = envelope('screen-mark');
        await send(room, teacher, { type: 'screen-view', watching: true, mode: 'preview' });
        await send(room, teacher, mark);
        await send(room, teacher, detail);
        await student.instance.onLessonEvent({ ...oldMark, sentAt: Date.now() });
        assert.equal(received(student, 'screen-mark').length, 1);
        await send(room, student, { type: 'screen-state', state: 'stopped', requestId });
        await send(room, teacher, mark);
        assert.equal(received(student, 'screen-mark').length, 1);
    });
    it('relays sharp desktop frames only for a consenting pair with a matching expanded view', async () => {
        const { room, teacher, student } = await activePair();
        assert.equal(received(teacher, 'ready')[0].screenSharp, true);
        const picture = seq => ({ ...tile(seq), sharp: true });
        await send(room, student, { ...sharing, sharp: true });
        await send(room, teacher, detail); await send(room, student, picture(1));
        assert.equal(received(teacher, 'screen').length, 0);
        await send(room, teacher, { ...detail, sharp: true });
        await send(room, student, fullScreen(2, 1)); await send(room, student, picture(3));
        assert.deepEqual(received(teacher, 'screen').map(m => m.seq), [3]);
        const delayed = envelope('screen');
        await send(room, teacher, { type: 'screen-view', watching: true, mode: 'preview', flow: true });
        await teacher.instance.onLessonEvent({ ...delayed, sentAt: Date.now() });
        await send(room, student, fullScreen(4, 1));
        await send(room, teacher, { ...detail, sharp: true });
        await send(room, student, { type: 'screen-state', state: 'stopped' });
        await send(room, student, picture(5));
        assert.deepEqual(received(teacher, 'screen').map(m => m.seq), [3, 4]);
    });

    it('negotiates VP8 per direction and returns to complete JPEG frames for a legacy receiver', async () => {
        const { room, teacher, student } = await activePair();
        for (const peer of [teacher, student]) assert.equal(received(peer, 'ready')[0].cameraVp8, true);
        await send(room, student, video(1));
        await send(room, student, { type: 'video', seq: 2, data: jpeg() });
        assert.deepEqual(received(teacher, 'video').map(m => m.seq), [2]);

        await send(room, teacher, cameraWindow(1));
        const request = received(student, 'camera-window').at(-1);
        assert.deepEqual([request.uid, request.codec, request.key, request.level], [2, 'vp8', true, 3]);
        await send(room, student, video(3));
        await send(room, student, video(4, false));
        assert.deepEqual(received(teacher, 'video').slice(1).map(m => [m.uid, m.ticket, m.codec, m.key, m.frame, m.data]),
            [[10, 1, 'vp8', true, 3, keyFrame], [10, 1, 'vp8', false, 4, deltaFrame]]);
        const delayed = envelope('video');
        await send(room, teacher, video(1));
        await send(room, teacher, { type: 'video', seq: 2, data: jpeg() });
        assert.deepEqual(received(student, 'video').map(m => [m.seq, m.data]), [[2, jpeg()]]);

        await send(room, teacher, { type: 'camera-window', seq: 2, level: 3, seen: 4 });
        assert.equal(received(student, 'camera-window').at(-1).codec, undefined);
        await teacher.instance.onLessonEvent({ ...delayed, sentAt: Date.now() });
        await send(room, student, video(5));
        await send(room, student, { type: 'video', seq: 6, data: jpeg() });
        assert.deepEqual(received(teacher, 'video').map(m => m.seq), [2, 3, 4, 6]);
    });

    it('relays a screen video track only while the student is sharing and the expanded viewer asks for its codec', async () => {
        const { room, teacher, student } = await activePair();
        const screen = seq => ({ ...video(seq), type: 'screen' });
        assert.equal(received(teacher, 'ready')[0].screenVp8, true);
        await send(room, teacher, detail);
        await send(room, student, sharing);
        await send(room, student, screen(1));
        assert.equal(received(teacher, 'screen').length, 0);
        await send(room, teacher, { ...screenWindow(1), codec: 'vp8', key: true });
        await send(room, student, screen(2));
        assert.equal(received(teacher, 'screen').at(-1).seq, 2);
        const previous = envelope('screen');
        await send(room, teacher, { type: 'screen-view', watching: true, flow: true, mode: 'preview' });
        await teacher.instance.onLessonEvent({ ...previous, sentAt: Date.now() });
        await send(room, student, screen(3));
        assert.equal(received(teacher, 'screen').length, 1);
    });

    it('logs bounded receiver display counts without relaying diagnostics to the peer', async () => {
        const { teacher, student } = await activePair();
        const measured = [];
        teacher.instance.ctx.logger = { info: (...args) => measured.push(args) };
        const pulse = { type: 'pulse', display: { duration: 30000, frames: 885, stalls: 2, longest: 420 } };
        await teacher.instance.message(pulse);
        await teacher.instance.message(pulse);
        const samples = measured.filter(args => args[0].startsWith('Lesson camera display'));
        assert.equal(samples.length, 1);
        assert.deepEqual(samples[0].slice(2), ['teacher', 30000, '29.5', 2, 420]);
        assert.equal(received(teacher, 'pulse').at(-1).display, undefined);
        assert(!student.sent.some(message => message.display));
    });

    for (const type of ['video', 'screen']) it('requests a fresh ' + type + ' key after a downlink discard', async () => {
        const { room, teacher, student } = await activePair();
        if (type === 'screen') { await send(room, teacher, detail); await send(room, student, sharing); }
        const request = seq => ({ type: type === 'video' ? 'camera-window' : 'screen-window', level: 3, codec: 'vp8', seq });
        const image = (seq, key) => ({ ...video(seq, key), type });
        await send(room, teacher, request(1));
        await send(room, student, image(1, true));
        teacher.instance.conn.bufferedAmount = 24000;
        await send(room, student, image(2, false));
        teacher.instance.conn.bufferedAmount = 0;
        await send(room, student, image(3, false));
        assert.deepEqual(received(teacher, type).map(m => m.seq), [1]);
        await new Promise(resolve => setTimeout(resolve, 140));
        await send(room, teacher, request(2));
        assert.equal(received(student, request(2).type).at(-1).key, true);
        await send(room, student, image(4, true));
        await send(room, student, image(5, false));
        assert.deepEqual(received(teacher, type).map(m => m.seq), [1, 4, 5]);
        await new Promise(resolve => setTimeout(resolve, 140));
        await send(room, teacher, request(3));
        assert.equal(received(student, request(3).type).at(-1).key, undefined);
    });

    it('delivers detail tiles only with learner consent and an observing tile-capable teacher', async () => {
        const { room, teacher, student } = await activePair();
        for (const peer of [teacher, student]) assert.equal(received(peer, 'ready')[0].screenTiles, true);
        await send(room, teacher, detail);
        await send(room, student, tile(1));
        assert.equal(received(teacher, 'screen').length, 0);
        await send(room, teacher, { type: 'screen-view', watching: true });
        await send(room, student, sharing);
        await send(room, student, tile(2));
        await send(room, student, fullScreen(3));
        assert.deepEqual(received(teacher, 'screen').map(m => [m.seq, m.tile]), [[3, undefined]]);

        await send(room, teacher, detail);
        assert.equal(received(student, 'screen-view').at(-1).tiles, true);
        await send(room, teacher, screenWindow(1));
        assert.equal(received(student, 'screen-window').at(-1).seq, 1);
        await send(room, student, fullScreen(4, 1));
        await send(room, student, tile(5));
        const packet = received(teacher, 'screen').at(-1);
        assert.deepEqual([packet.seq, packet.tile, packet.data, packet.ticket, packet.uid], [5, geometry, jpeg(160, 90), 1, 10]);
        const patch = { ...tile(6), tile: { ...geometry, x: 650, y: 370, base: 5 } };
        await send(room, student, patch);
        assert.deepEqual(received(teacher, 'screen').at(-1).tile, patch.tile);
        const delayed = envelope('screen');
        await send(room, teacher, { type: 'screen-view', watching: true, flow: true, mode: 'preview' });
        await teacher.instance.onLessonEvent({ ...delayed, sentAt: Date.now() });
        await send(room, student, { ...patch, seq: 7 });
        await send(room, teacher, screenWindow(2));
        assert.equal(received(student, 'screen-window').at(-1).seq, 2);
        await send(room, student, fullScreen(8, 2));
        await send(room, teacher, { type: 'screen-view', watching: false });
        await send(room, student, fullScreen(9));
        await send(room, teacher, detail);
        await send(room, student, { type: 'screen-state', state: 'stopped' });
        await teacher.instance.onLessonEvent({ ...delayed, sentAt: Date.now() });
        await send(room, student, tile(10));
        await send(room, student, fullScreen(11));
        assert.deepEqual(received(teacher, 'screen').map(m => m.seq), [3, 4, 5, 6, 8]);
        assert.equal(received(student, 'screen').length, 0);
    });

    for (const role of ['teacher', 'student']) it(`renegotiates VP8 and tiles after replacing the ${role} socket`, async () => {
        const pair = await activePair();
        const { room } = pair;
        await send(room, pair.teacher, cameraWindow(1));
        await send(room, pair.teacher, detail);
        await send(room, pair.student, sharing);
        await send(room, pair.teacher, screenWindow(1));
        await send(room, pair.student, video(1));
        await send(room, pair.student, tile(1));
        const controls = ['camera-window', 'screen-view', 'screen-state', 'screen-window'].map(envelope);
        const frames = ['video', 'screen'].map(envelope);
        assert.equal(received(pair.teacher, 'video').length, 1);
        assert.equal(received(pair.teacher, 'screen').length, 1);

        const uid = role === 'teacher' ? 2 : 10;
        const tabId = `rebound-${role}-classroom`;
        await model.resume(uid, tabId, handlers.emitLesson); await settle();
        pair[role] = connection(uid);
        await connect(pair[role], uid, room._id, tabId);
        for (const peer of [pair.student, pair.teacher]) await peer.instance.message({ type: 'pulse' });
        await settle();
        const beforeVideo = received(pair.teacher, 'video').length;
        const beforeScreen = received(pair.teacher, 'screen').length;
        for (const event of [...controls, ...frames]) {
            const receiver = event.uid === 2 ? pair.teacher : pair.student;
            await receiver.instance.onLessonEvent({ ...event, sentAt: Date.now() });
        }
        await send(room, pair.student, video(2));
        await send(room, pair.student, tile(2));
        await send(room, pair.student, fullScreen(3));
        assert.equal(received(pair.teacher, 'video').length, beforeVideo);
        assert.equal(received(pair.teacher, 'screen').length, beforeScreen);

        await send(room, pair.student, { type: 'video', seq: 3, data: jpeg() });
        await send(room, pair.teacher, cameraWindow(2));
        await send(room, pair.teacher, detail);
        await send(room, pair.student, sharing);
        await send(room, pair.teacher, screenWindow(2));
        await send(room, pair.student, video(4, true, 2));
        await send(room, pair.student, tile(4, 2));
        assert.deepEqual(received(pair.teacher, 'video').slice(beforeVideo).map(m => [m.seq, m.data]), [[3, jpeg()], [4, keyFrame]]);
        assert.deepEqual(received(pair.teacher, 'screen').slice(beforeScreen).map(m => [m.seq, m.tile]), [[4, geometry]]);
    });
});

describe('durable classroom recovery', () => {
    before(setupDatabase);
    async function legacyStudent() {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        await model.resumptions.deleteOne({ _id: 10 });
        await model.members.updateOne({ _id: 10 }, { $unset: { ownerVersion: '' } });
        return room;
    }
    it('migrates an unexpired legacy explicit-join lease into one durable new-tab recovery owner', async () => {
        const room = await legacyStudent();
        const result = await model.resume(10, 'migrated-student-tab', quiet);
        assert.equal(result._id, room._id);
        const intent = await model.resumptions.findOne({ _id: 10 });
        const member = await model.members.findOne({ _id: 10 });
        assert.equal(intent.accepted, true); assert.equal(intent.lessonId, room._id);
        assert.equal(intent.tabId, 'migrated-student-tab'); assert(intent.version > 0);
        assert.equal(member.tabId, intent.tabId); assert.equal(member.ownerVersion, intent.version);
        await model.bind(10, 'class-a', room._id, intent.tabId, 'migrated-owner-connection', 'server-a');
    });
    it('never migrates missing, expired, fenced or tombstoned legacy participation', async () => {
        await legacyStudent();
        const original = await model.members.findOne({ _id: 10 });
        await model.members.deleteOne({ _id: 10 });
        assert.equal(await model.resume(10, 'missing-legacy-tab', quiet), null);
        await model.members.insertOne({ ...original, expiresAt: new Date(Date.now() - 1) });
        assert.equal(await model.resume(10, 'expired-legacy-tab', quiet), null);
        await model.members.updateOne({ _id: 10 }, { $set: { expiresAt: new Date(Date.now() + 60000), ownerVersion: 3 } });
        assert.equal(await model.resume(10, 'fenced-legacy-tab', quiet), null);
        await model.members.updateOne({ _id: 10 }, { $unset: { ownerVersion: '' } });
        await model.resumptions.insertOne({ _id: 10, lessonId: null, accepted: false, version: 4 });
        assert.equal(await model.resume(10, 'tombstoned-legacy-tab', quiet), null);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, original.tabId);
        assert.equal((await model.resumptions.findOne({ _id: 10 })).accepted, false);
    });
    it('rejects narrowed token or failed target access before migrating a legacy owner', async () => {
        await legacyStudent();
        const original = await model.members.findOne({ _id: 10 });
        await assert.rejects(model.resume(10, 'denied-legacy-tab', quiet, Date.now(), async () => {
            throw new protocol.LessonError('FORBIDDEN', 'Target access was revoked');
        }), code('FORBIDDEN'));
        assert.equal(await model.resumptions.findOne({ _id: 10 }), null);
        assert.deepEqual(await model.members.findOne({ _id: 10 }), original);
        logins.get('login-10').scope = '0';
        await assert.rejects(runResumeHttp(resumeHttp(10, { tabId: 'narrow-legacy-tab', expectedUid: 10 })), code('FORBIDDEN'));
        assert.equal(await model.resumptions.findOne({ _id: 10 }), null);
        assert.deepEqual(await model.members.findOne({ _id: 10 }), original);
    });
    it('honors a legacy tab leave and cannot resurrect its lease during migration', async () => {
        const room = await legacyStudent();
        const result = await Promise.allSettled([model.resume(10, 'legacy-leave-race-tab', quiet, Date.now(), async () => {
            await model.leave(10, 'class-a', room._id, tab(10), quiet);
        })]);
        assert(result[0].status === 'rejected' || result[0].value === null);
        assert.equal(await model.members.findOne({ _id: 10 }), null);
        assert.equal(await model.resumptions.countDocuments({ _id: 10, accepted: true }), 0);
        assert.equal(await model.resume(10, 'legacy-after-leave-tab', quiet), null);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
    });
    it('checks the original page account before recovery even when both accounts belong to the same room', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const teacherOwner = await model.members.findOne({ _id: 2 });
        const studentOwner = await model.members.findOne({ _id: 10 });
        await assert.rejects(runResumeHttp(resumeHttp(10, { tabId: 'old-teacher-page-tab', expectedUid: 2 })), code('FORBIDDEN'));
        await assert.rejects(runResumeHttp(resumeHttp(2, { tabId: 'old-student-page-tab', expectedUid: 10 })), code('FORBIDDEN'));
        assert.deepEqual(await model.members.findOne({ _id: 2 }), teacherOwner);
        assert.deepEqual(await model.members.findOne({ _id: 10 }), studentOwner);
        const restored = await runResumeHttp(resumeHttp(10, { tabId: 'correct-student-page-tab', expectedUid: 10 }));
        assert.equal(restored.uid, 10); assert.equal(restored.lesson._id, room._id);
        const absent = await runResumeHttp(resumeHttp(11, { tabId: 'not-attending-page-tab', expectedUid: 11 }));
        assert.equal(absent.uid, 11); assert.equal(absent.lesson, null);
    });

    it('never grants automatic recovery to an invited learner before their first explicit click', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        assert.equal(await model.resume(10, 'new-student-tab', quiet), null);
        assert.equal(await model.resumptions.countDocuments({ _id: 10, accepted: true }), 0);
        const resumedTeacher = await model.resume(2, 'new-teacher-tab', quiet);
        assert.equal(resumedTeacher._id, room._id);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        assert.equal((await model.resume(10, 'new-student-tab', quiet))._id, room._id);
    });
    it('recovers both participants after media leases are removed during the fifteen-minute overtime', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const teacherVersion = (await model.resumptions.findOne({ _id: 2 })).version;
        await model.members.deleteMany({ lessonId: room._id });
        const later = Date.parse(room.endAt) + 15 * 60000 - 1;
        assert.equal((await model.authorize(2, 'class-a', room._id, later)).status, 'active');
        assert((await model.list(10, 'class-a', later)).lessons.some(item => item._id === room._id));
        const teacher = await model.resume(2, 'reopened-teacher-tab', quiet, later);
        const student = await model.resume(10, 'reopened-student-tab', quiet, later);
        assert.equal(teacher._id, room._id); assert.equal(student._id, room._id);
        assert((await model.resumptions.findOne({ _id: 2 })).version > teacherVersion);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, 'reopened-student-tab');
    });
    it('only transfers a returning learner when they click join, even if the teacher is offline', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        await model.leave(2, 'class-a', room._id, tab(2), quiet);
        const original = await model.resumptions.findOne({ _id: 10 });
        const response = await runResumeHttp(resumeHttp(10, { tabId: 'new-student-page', promptStudent: true }));
        assert.equal(response.lesson._id, room._id);
        assert.equal(response.lesson.teacherJoined, false);
        assert.equal((await model.resumptions.findOne({ _id: 10 })).version, original.version);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, tab(10));
        await model.join(10, 'class-a', room._id, 'new-student-page', quiet, Date.now(), true);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, 'new-student-page');
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
        await assert.rejects(model.finish(10, 'class-a', room._id, 'ended', quiet), code('FORBIDDEN'));
    });
    it('ends active lessons at the overtime deadline, revokes both admissions, and keeps upcoming lessons', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const next = await model.create(2, 'class-a', scheduled(10, 200), quiet);
        const deadline = Date.parse(room.endAt) + 15 * 60000;
        const events = [];
        await model.expireOverdue(event => events.push(event), deadline - 1);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
        await assert.rejects(model.authorize(2, 'class-a', room._id, deadline), code('ENDED'));
        assert(!(await model.inbox(10, deadline)).some(item => item._id === room._id));
        await model.expireOverdue(event => events.push(event), deadline);
        await model.expireOverdue(event => events.push(event), deadline + 1000);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'ended');
        assert.equal((await model.rooms.findOne({ _id: next._id })).status, 'scheduled');
        assert.deepEqual(events.map(e => [e.uid, e.message.type]), [[2, 'ended'], [10, 'ended']]);
        assert.equal(await model.members.countDocuments({ lessonId: room._id }), 0);
        assert.equal(await model.bookingSlots.countDocuments({ lessonId: room._id }), 0);
        assert.equal(await model.resumptions.countDocuments({ lessonId: room._id }), 0);
        assert.equal(await model.resume(10, 'late-student-page', quiet, deadline), null);
    });
    it('transfers the owner to a new tab and an old tab leave cannot revoke the new recovery intent', async () => {
        const { room, student } = await activePair();
        const events = [];
        const old = await model.members.findOne({ _id: 10 });
        await model.resume(10, 'replacement-student-tab', event => { events.push(event); handlers.emitLesson(event); });
        await settle();
        assert(events.some(event => event.uid === 10 && event.message.type === 'owner'));
        assert(student.closed.some(event => event.reason === 'REPLACED'));
        const current = await model.bind(10, 'class-a', room._id, 'replacement-student-tab', 'replacement-connection', 'server-a');
        await model.leave(10, 'class-a', room._id, old.tabId, quiet);
        assert.equal((await model.resumptions.findOne({ _id: 10 })).accepted, true);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, 'replacement-student-tab');
        await model.pulse(current.peer, 'class-a');
        await assert.rejects(model.bind(10, 'class-a', room._id, old.tabId, 'stale-tab-connection', 'server-a'), code('REPLACED'));
    });
    it('ignores late owner messages from older admissions without closing the current recovered socket', async () => {
        const { room } = await activePair();
        await model.resume(10, 'recovered-owner-tab', handlers.emitLesson);
        const recovered = connection(10);
        await connect(recovered, 10, room._id, 'recovered-owner-tab');
        const member = await model.members.findOne({ _id: 10 });
        assert.equal(recovered.closed.length, 0);
        await recovered.instance.onLessonEvent({ uid: 10, lessonId: room._id,
            message: { type: 'owner', ownerVersion: member.ownerVersion - 1, connectionId: 'older-owner-connection' } });
        await recovered.instance.onLessonEvent({ uid: 10, lessonId: room._id,
            message: { type: 'owner', ownerVersion: member.ownerVersion } });
        assert.equal(recovered.closed.length, 0);
        await recovered.instance.message({ type: 'pulse' });
        assert(recovered.sent.some(message => message.type === 'pulse'));
        await recovered.instance.onLessonEvent({ uid: 10, lessonId: room._id,
            message: { type: 'owner', ownerVersion: member.ownerVersion + 1 } });
        assert.equal(recovered.closed.length, 0, 'a future notice must match an actual database owner');
        await model.resume(10, 'newer-owner-notice-tab', quiet);
        await recovered.instance.onLessonEvent({ uid: 10, lessonId: room._id,
            message: { type: 'owner', ownerVersion: member.ownerVersion + 1 } });
        assert(recovered.closed.some(event => event.reason === 'REPLACED'));
    });
    it('ignores an old connection notice after the same admission version binds a replacement socket', async () => {
        const { room } = await activePair();
        const oldOwner = await model.members.findOne({ _id: 10 });
        const replacement = connection(10);
        await connect(replacement, 10, room._id, tab(10));
        const current = await model.members.findOne({ _id: 10 });
        assert.equal(current.ownerVersion, oldOwner.ownerVersion);
        assert.notEqual(current.connectionId, oldOwner.connectionId);
        await replacement.instance.onLessonEvent({ uid: 10, lessonId: room._id,
            message: { type: 'owner', ownerVersion: oldOwner.ownerVersion, connectionId: oldOwner.connectionId } });
        assert.equal(replacement.closed.length, 0);
        await replacement.instance.message({ type: 'pulse' });
        assert(replacement.sent.some(message => message.type === 'pulse'));
        assert.equal((await model.members.findOne({ _id: 10 })).connectionId, current.connectionId);
    });
    it('classifies an expired media lease as recoverable and recreates it without ending the classroom', async () => {
        const { room, student } = await activePair();
        const previous = await model.members.findOne({ _id: 10 });
        await model.members.deleteOne({ _id: 10 });
        await assert.rejects(model.pulse(previous, 'class-a'), code('JOIN_REQUIRED'));
        await student.instance.message({ type: 'pulse' });
        assert(student.sent.some(message => message.type === 'error' && message.code === 'JOIN_REQUIRED'));
        assert(student.closed.some(event => event.reason === 'JOIN_REQUIRED'));
        const resumed = await model.resume(10, 'lease-recreated-tab', handlers.emitLesson);
        assert.equal(resumed._id, room._id);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
        const recovered = connection(10);
        await connect(recovered, 10, room._id, 'lease-recreated-tab');
        assert(recovered.sent.some(message => message.type === 'ready'));
        assert.equal(recovered.closed.length, 0);
    });
    it('labels a late old-tab bind as replaced instead of asking that old page to recover ownership again', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const events = [];
        await model.resume(10, 'latest-student-page-tab', event => { events.push(event); handlers.emitLesson(event); });
        const intent = await model.resumptions.findOne({ _id: 10 });
        const admission = events.find(event => event.uid === 10 && event.message.type === 'owner');
        assert(admission); assert.equal(admission.message.ownerVersion, intent.version);
        assert.equal(admission.message.connectionId, undefined);
        await assert.rejects(model.bind(10, 'class-a', room._id, tab(10), 'old-delayed-bind', 'server-a'), code('REPLACED'));
        const stale = connection(10);
        await connect(stale, 10, room._id, tab(10));
        assert(stale.closed.some(event => event.reason === 'REPLACED'));
        assert.equal((await model.resumptions.findOne({ _id: 10 })).version, intent.version);
        assert.equal((await model.members.findOne({ _id: 10 })).tabId, 'latest-student-page-tab');
        const latest = connection(10);
        await connect(latest, 10, room._id, 'latest-student-page-tab');
        assert(latest.sent.some(message => message.type === 'ready'));
        assert(busCalls.some(call => call.event.uid === 10 && call.event.message.type === 'owner'
            && call.event.message.ownerVersion === intent.version && typeof call.event.message.connectionId === 'string'));
    });
    it('keeps one recovery classroom per account and never silently replaces another active class', async () => {
        const original = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2), durationMinutes: 15 }, quiet);
        const future = await model.create(2, 'class-a', scheduled(11), quiet);
        await assert.rejects(model.join(2, 'class-a', future._id, tab(2), quiet), code('BUSY'));
        assert.equal((await model.resume(2, 'reopened-teacher-tab', quiet))._id, original._id);
    });
    it('honors an explicit learner leave and clears both recovery intentions when the teacher ends class', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        await model.leave(10, 'class-a', room._id, tab(10), quiet);
        assert.equal(await model.resume(10, 'later-student-tab', quiet), null);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
        await model.finish(2, 'class-a', room._id, 'ended', quiet);
        assert.equal(await model.resume(2, 'later-teacher-tab', quiet), null);
        assert.equal(await model.resume(10, 'later-student-tab', quiet), null);
        assert.equal(await model.members.countDocuments({ lessonId: room._id }), 0);
    });
    it('rechecks membership, workspace and request token scope before changing recovery ownership', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        blocked.add(10);
        await assert.rejects(model.resume(10, 'blocked-student-tab', quiet), code('FORBIDDEN'));
        blocked.delete(10);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        workspaceOverrides.set(10, 'different-workspace');
        await assert.rejects(model.resume(10, 'cross-workspace-tab', quiet), code('FORBIDDEN'));
        workspaceOverrides.delete(10);
        logins.get('login-2').scope = '1';
        await assert.rejects(runResumeHttp(resumeHttp(2, { tabId: 'narrow-teacher-tab' })), code('FORBIDDEN'));
        assert.equal((await model.members.findOne({ _id: 2 })).tabId, tab(2));
    });
    it('resumes the original classroom from another page domain while rejecting forged or malformed requests', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        const fixture = resumeHttp(2, { tabId: 'another-page-teacher-tab' }, 'unrelated-page-domain');
        const result = await runResumeHttp(fixture);
        assert.equal(result.lesson._id, room._id); assert.equal(result.canTeach, true);
        assert.equal(result.apiUrl, '/d/class-a/lesson'); assert.equal(result.socketUrl, '/d/class-a/lesson/conn');
        assert.equal(fixture.headers.get('Cache-Control'), 'private, no-store');
        const forged = resumeHttp(2); forged.instance.request.headers.origin = 'https://attacker.test';
        await assert.rejects(runResumeHttp(forged), code('ORIGIN'));
        const sudo = resumeHttp(2); sudo.instance.session.sudoUid = 10;
        await assert.rejects(runResumeHttp(sudo), code('FORBIDDEN'));
        await assert.rejects(runResumeHttp(resumeHttp(2, { tabId: 'malformed-request-tab', uid: 10 })), code('INVALID_MESSAGE'));
        logins.delete('login-2');
        await assert.rejects(runResumeHttp(resumeHttp(2)), code('FORBIDDEN'));
    });
    it('does not revive a lesson when the teacher ends it while recovery is awaiting authorization', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        const result = await Promise.allSettled([model.resume(10, 'racing-student-tab', quiet, Date.now(), async () => {
            await model.finish(2, 'class-a', room._id, 'ended', quiet);
        })]);
        assert(result[0].status === 'rejected' || result[0].value === null);
        assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'ended');
        assert.equal(await model.members.countDocuments({ lessonId: room._id }), 0);
        assert.equal(await model.resumptions.countDocuments({ lessonId: room._id, accepted: true }), 0);
        assert.equal(await model.resume(10, 'after-ended-tab', quiet), null);
    });
    it('removes a delayed recovery lease that arrives after the teacher has ended the room', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        let release; let reached;
        const blockedWrite = new Promise(resolve => { release = resolve; });
        const writeReached = new Promise(resolve => { reached = resolve; });
        const original = model.members.findOneAndUpdate;
        model.members.findOneAndUpdate = async function delayedOwner(query, update, options) {
            if (update.$set?.tabId === 'delayed-recovery-tab') { reached(); await blockedWrite; }
            return original.call(this, query, update, options);
        };
        try {
            const recovery = model.resume(10, 'delayed-recovery-tab', quiet).then(value => ({ value }), error => ({ error }));
            await writeReached;
            await model.finish(2, 'class-a', room._id, 'ended', quiet);
            release();
            const result = await recovery;
            assert(result.error || result.value === null);
            assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'ended');
            assert.equal(await model.members.countDocuments({ lessonId: room._id }), 0);
            assert.equal(await model.resumptions.countDocuments({ lessonId: room._id, accepted: true }), 0);
        } finally { release(); model.members.findOneAndUpdate = original; }
    });
    it('a delayed earlier recovery write cannot overwrite or remove the newer tab owner', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        let release; let reached;
        const blockedWrite = new Promise(resolve => { release = resolve; });
        const writeReached = new Promise(resolve => { reached = resolve; });
        const original = model.members.findOneAndUpdate;
        model.members.findOneAndUpdate = async function delayedOwner(query, update, options) {
            if (update.$set?.tabId === 'delayed-old-recovery-tab') { reached(); await blockedWrite; }
            return original.call(this, query, update, options);
        };
        try {
            const older = model.resume(10, 'delayed-old-recovery-tab', quiet).then(value => ({ value }), error => ({ error }));
            await writeReached;
            await model.resume(10, 'newer-recovery-tab', quiet);
            release();
            const outcome = await older;
            assert.equal(outcome.error?.code, 'REPLACED');
            const intent = await model.resumptions.findOne({ _id: 10 });
            const member = await model.members.findOne({ _id: 10 });
            assert.equal(intent.tabId, 'newer-recovery-tab'); assert.equal(member.tabId, 'newer-recovery-tab');
            assert.equal(member.ownerVersion, intent.version);
            await model.bind(10, 'class-a', room._id, 'newer-recovery-tab', 'latest-owner-connection', 'server-a');
        } finally { release(); model.members.findOneAndUpdate = original; }
    });
    it('keeps a newer owner when two replacement pages race to resume the same classroom', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', room._id, tab(10), quiet);
        await Promise.allSettled([model.resume(10, 'racing-page-first', quiet), model.resume(10, 'racing-page-second', quiet)]);
        const intent = await model.resumptions.findOne({ _id: 10 });
        const current = await model.members.findOne({ _id: 10 });
        assert.equal(current.tabId, intent.tabId); assert.equal(current.ownerVersion, intent.version);
        const results = await Promise.allSettled(['racing-page-first', 'racing-page-second'].map((id, index) =>
            model.bind(10, 'class-a', room._id, id, 'racing-connection-' + index, 'server-a')));
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    });
    it('acknowledges a healthy pulse even when no camera or audio frames are flowing', async () => {
        const { teacher } = await activePair(); teacher.sent.length = 0;
        await teacher.instance.message({ type: 'pulse' });
        assert(teacher.sent.some(message => message.type === 'pulse'));
        assert.equal(teacher.closed.length, 0);
    });
    it('treats a previous server instance peer as offline until that participant reconnects', async () => {
        const { room, teacher } = await activePair(); teacher.sent.length = 0;
        await model.members.updateOne({ _id: 10 }, { $set: { serverId: 'previous-server-instance' } });
        await teacher.instance.message({ type: 'pulse' });
        assert.equal(teacher.closed.length, 0);
        assert(teacher.sent.some(message => message.type === 'peer' && message.online === false));
        await model.resume(10, 'student-after-server-restart', handlers.emitLesson);
        const replacement = connection(10);
        await connect(replacement, 10, room._id, 'student-after-server-restart');
        await teacher.instance.message({ type: 'pulse' });
        assert(teacher.sent.some(message => message.type === 'peer' && message.online === true));
    });
});


function historyRoom(id, changes = {}) {
    const startAt = new Date(Date.now() - 2 * 86400000);
    return { _id: 'history-lesson-' + id, participantUids: [2, 10], teacherUid: 2, studentUid: 10,
        teacherName: '老师-2', studentName: '学员-10', domainId: 'class-a', workspaceId: 'a',
        title: '旧课程 ' + id, startAt, endAt: new Date(+startAt + 3600000),
        createdAt: startAt, updatedAt: startAt, status: 'ended', ...changes };
}
function historyHttp(uid, domainId = 'class-a') {
    const fixture = resumeHttp(uid, {}, domainId);
    fixture.instance = Object.assign(new handlers.LessonHandler(), fixture.instance);
    fixture.instance.request.method = 'GET';
    fixture.instance.checkPerm = function checkPermission(permission) {
        if ((BigInt(logins.get(this.session._id)?.scope || 0) & permission) !== permission) {
            throw new shareProtocol.LiveShareError('FORBIDDEN', '会话权限不足');
        }
    };
    return fixture;
}

describe('teacher classroom history and historical cleanup', () => {
    before(setupDatabase);
    it('lists owned history across authorized original domains and workspaces without student access', async () => {
        const original = share.teacherScope;
        share.teacherScope = async (uid, domainId) => ({ ...await original(uid, domainId), workspaceId: domainId === 'class-b' ? 'b' : 'a' });
        try {
            const a = historyRoom('owned-a');
            const b = historyRoom('owned-b', { domainId: 'class-b', workspaceId: 'b', status: 'scheduled' });
            const other = historyRoom('other-teacher', { teacherUid: 3, participantUids: [3, 10] });
            const misplaced = historyRoom('wrong-workspace', { domainId: 'class-b', workspaceId: 'different' });
            const unknown = historyRoom('unknown-domain', { domainId: 'not-an-authorized-domain' });
            await model.rooms.insertMany([a, b, other, misplaced, unknown]);
            blocked.add(10); workspaceOverrides.set(10, 'removed-student-workspace');
            const result = await model.list(2, 'class-a');
            assert.deepEqual(new Set(result.history.map(item => item._id)), new Set([a._id, b._id]));
            assert(result.history.every(item => item.domainName === item.domainId));
            assert.equal(result.historyHasMore, false);
            const httpFixture = historyHttp(2); await httpFixture.instance.prepare(); await httpFixture.instance.get();
            for (const item of httpFixture.instance.response.body.history) assert.equal(item.apiUrl, '/d/' + item.domainId + '/lesson');
            await assert.rejects(model.join(2, 'class-b', b._id, tab(2), quiet), code('FORBIDDEN'));
            assert.equal((await model.finish(2, 'class-b', b._id, 'cancelled', quiet)).status, 'cancelled');
        } finally { share.teacherScope = original; }
    });
    it('keeps every unfinished course and the newest hundred terminal courses with an accurate more flag', async () => {
        const now = Date.now();
        const scheduledRows = Array.from({ length: 125 }, (_, index) => historyRoom('scheduled-' + index,
            { status: 'scheduled', startAt: new Date(now + (index + 1) * 60000), endAt: new Date(now + (index + 61) * 60000) }));
        const activeRows = Array.from({ length: 2 }, (_, index) => historyRoom('active-' + index,
            { status: 'active', startAt: new Date(now + 180 * 86400000 + index * 60000), endAt: new Date(now + 181 * 86400000) }));
        const endedRows = Array.from({ length: 105 }, (_, index) => historyRoom('terminal-' + index,
            { status: index % 2 ? 'ended' : 'cancelled', startAt: new Date(now - (105 - index) * 60000), endAt: new Date(now - 60000) }));
        await model.rooms.insertMany([...scheduledRows, ...activeRows, ...endedRows]);
        const result = await model.list(2, 'class-a', now);
        const unfinished = result.history.filter(item => item.status === 'active' || item.status === 'scheduled');
        const terminal = result.history.filter(item => item.status === 'ended' || item.status === 'cancelled');
        assert.equal(unfinished.length, 127); assert.equal(terminal.length, 100); assert.equal(result.historyHasMore, true);
        assert.deepEqual(Array.from(terminal, item => item._id), endedRows.slice(5).reverse().map(item => item._id));
        for (const item of activeRows) assert(result.lessons.some(lesson => lesson._id === item._id), 'future schedules cannot crowd out an active class');
        assert.equal(result.lessons.filter(item => item.status === 'scheduled').length, 100);
    });
    it('does not count unfinished courses toward the completed-history page limit', async () => {
        const now = Date.now();
        const scheduledRows = Array.from({ length: 120 }, (_, index) => historyRoom('open-limit-' + index,
            { status: 'scheduled', startAt: new Date(now + (index + 1) * 60000), endAt: new Date(now + (index + 61) * 60000) }));
        const endedRows = Array.from({ length: 100 }, (_, index) => historyRoom('ended-limit-' + index,
            { startAt: new Date(now - (index + 1) * 60000) }));
        await model.rooms.insertMany([...scheduledRows, ...endedRows]);
        const result = await model.list(2, 'class-a', now);
        assert.equal(result.history.length, 220); assert.equal(result.historyHasMore, false);
    });
    it('does not expose another teacher history or student history and rechecks original teacher authority', async () => {
        const row = historyRoom('private-owner', { domainId: 'class-b', status: 'active' });
        await model.rooms.insertOne(row);
        const student = await model.list(10, 'class-a');
        const other = await model.list(3, 'class-a');
        assert.equal(student.history.length, 0); assert.equal(other.history.length, 0);
        await assert.rejects(model.finish(10, 'class-b', row._id, 'ended', quiet), code('FORBIDDEN'));
        await assert.rejects(model.finish(3, 'class-b', row._id, 'ended', quiet), code('NOT_FOUND'));
        await assert.rejects(model.finish(2, 'class-a', row._id, 'ended', quiet), code('NOT_FOUND'));
        const original = share.teacherScope;
        share.teacherScope = async (uid, domainId) => {
            if (uid === 2 && domainId === 'class-b') throw new shareProtocol.LiveShareError('FORBIDDEN', '原课堂权限已撤销');
            return original(uid, domainId);
        };
        try {
            assert(!(await model.list(2, 'class-a')).history.some(item => item._id === row._id));
            await assert.rejects(model.finish(2, 'class-b', row._id, 'ended', quiet), code('FORBIDDEN'));
        } finally { share.teacherScope = original; }
        await model.rooms.updateOne({ _id: row._id }, { $set: { workspaceId: 'moved-workspace' } });
        assert(!(await model.list(2, 'class-a')).history.some(item => item._id === row._id));
        await assert.rejects(model.finish(2, 'class-b', row._id, 'ended', quiet), code('FORBIDDEN'));
    });
    it('finishes expired scheduled courses and keeps an existing terminal status on repeat cleanup', async () => {
        const old = historyRoom('expired-schedule', { status: 'scheduled' });
        const cancelled = historyRoom('already-cancelled', { status: 'cancelled' });
        await model.rooms.insertMany([old, cancelled]);
        await model.members.insertOne({ _id: 10, lessonId: cancelled._id, tabId: tab(10), expiresAt: new Date(Date.now() + 60000) });
        blocked.add(10);
        const result = await model.finish(2, 'class-a', old._id, 'ended', quiet);
        assert.equal(result.status, 'ended');
        assert.equal((await model.finish(2, 'class-a', cancelled._id, 'ended', quiet)).status, 'cancelled');
        assert.equal((await model.finish(2, 'class-a', cancelled._id, 'cancelled', quiet)).status, 'cancelled');
        assert.equal((await model.rooms.findOne({ _id: cancelled._id })).status, 'cancelled');
        assert.equal(await model.members.countDocuments({ lessonId: cancelled._id }), 0);
        const completed = (await model.list(2, 'class-a')).history.find(item => item._id === cancelled._id);
        assert.equal(completed.teacherJoined, false); assert.equal(completed.studentJoined, false);
    });
    it('does not cancel or clean a course that becomes active during the scheduled cancellation race', async () => {
        const room = await model.create(2, 'class-a', scheduled(), quiet);
        const original = model.rooms.findOneAndUpdate;
        model.rooms.findOneAndUpdate = async function activateBeforeCancellation(query, update, options) {
            if (query._id === room._id && update.$set?.status === 'cancelled') {
                await model.join(2, 'class-a', room._id, tab(2), quiet);
            }
            return original.call(this, query, update, options);
        };
        try {
            await assert.rejects(model.finish(2, 'class-a', room._id, 'cancelled', quiet), code('CONFLICT'));
            assert.equal((await model.rooms.findOne({ _id: room._id })).status, 'active');
            assert.equal((await model.members.findOne({ _id: 2 })).lessonId, room._id);
            assert.equal((await model.resumptions.findOne({ _id: 2 })).accepted, true);
            assert(await model.bookingSlots.countDocuments({ lessonId: room._id }) > 0);
        } finally { model.rooms.findOneAndUpdate = original; }
    });
    it('closing an old classroom only cleans that lesson and removes its old learner reminder', async () => {
        const current = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        await model.join(10, 'class-a', current._id, tab(10), quiet);
        const currentMembers = await model.members.find({ lessonId: current._id }).toArray();
        const currentIntents = await model.resumptions.find({ lessonId: current._id }).toArray();
        const currentReservations = await model.bookingSlots.countDocuments({ lessonId: current._id });
        const old = historyRoom('old-unclosed-room', { domainId: 'class-b', status: 'active',
            startAt: new Date(Date.now() - 3600_000), endAt: new Date(Date.now() - 60_000) });
        await model.rooms.insertOne(old);
        await model.bookingSlots.insertOne({ _id: 'old-test-reservation', lessonId: old._id, expiresAt: new Date(Date.now() + 60000) });
        assert((await model.list(10, 'class-b')).lessons.some(item => item._id === old._id));
        await model.finish(2, 'class-b', old._id, 'ended', quiet);
        await model.finish(2, 'class-b', old._id, 'ended', quiet);
        assert.deepEqual(await model.members.find({ lessonId: current._id }).toArray(), currentMembers);
        assert.deepEqual(await model.resumptions.find({ lessonId: current._id }).toArray(), currentIntents);
        assert.equal(await model.bookingSlots.countDocuments({ lessonId: current._id }), currentReservations);
        assert.equal(await model.bookingSlots.countDocuments({ lessonId: old._id }), 0);
        assert(!(await model.list(10, 'class-b')).lessons.some(item => item._id === old._id));
        assert.equal((await model.resume(2, 'still-current-teacher-tab', quiet))._id, current._id);
    });
});


function inboxHttp(uid, options = {}) {
    const fixture = resumeHttp(uid, {}, options.domainId || 'unrelated-current-page');
    fixture.instance = Object.assign(new handlers.LessonInboxHandler(), fixture.instance);
    fixture.instance.request.method = 'GET';
    if (options.noOrigin) delete fixture.instance.request.headers.origin;
    if (options.origin) fixture.instance.request.headers.origin = options.origin;
    return fixture;
}
async function readInbox(fixture) {
    await fixture.instance.prepare(); await fixture.instance.get(); return fixture.instance.response.body;
}
function notification(uid, options = {}) {
    const sent = []; const closed = []; const timers = [];
    const instance = Object.assign(new handlers.LessonNotificationHandler(), {
        user: { _id: uid }, domain: { _id: options.domainId || 'unrelated-current-page' }, session: { _id: 'login-' + uid },
        request: { host: 'school.test', headers: { origin: options.origin || 'https://school.test' } },
        ctx: { setTimeout() {}, interval(callback, milliseconds) { timers.push({ callback, milliseconds }); } },
        conn: { bufferedAmount: 0 }, checkPriv() {},
        checkPerm() { throw new Error('Notifications must not use the current page domain role'); },
        limitRate: async () => {}, send: data => sent.push(data), close: (status, reason) => closed.push({ status, reason }),
    });
    listeners.push(instance); return { instance, sent, closed, timers };
}
async function subscribeNotifications(fixture, uid) {
    await fixture.instance.prepare(); await fixture.instance.message({ type: 'subscribe', expectedUid: uid }); await settle();
}

describe('account-scoped classroom invitation notifications', () => {
    before(setupDatabase);
    it('signals a new invitation immediately to an unjoined learner and keeps inbox reads free of consent or media writes', async () => {
        const learner = notification(10); await subscribeNotifications(learner, 10);
        assert(learner.sent.some(message => message.type === 'ready' && message.uid === 10 && message.revision === 0));
        const room = await model.create(2, 'class-b', { studentUid: 10, tabId: tab(2) }, handlers.emitLesson);
        await settle();
        const changed = learner.sent.filter(message => message.type === 'changed');
        assert(changed.length > 0);
        for (let index = 0; index < changed.length; index++) {
            assert.equal(changed[index].uid, 10); assert(changed[index].revision > (index ? changed[index - 1].revision : 0));
        }
        const response = await readInbox(inboxHttp(10));
        assert.equal(response.uid, 10); assert(response.lessons.some(item => item._id === room._id));
        const entry = response.lessons.find(item => item._id === room._id);
        assert.equal(entry.apiUrl, '/d/class-b/lesson'); assert.equal(entry.socketUrl, '/d/class-b/lesson/conn'); assert.equal(entry.canTeach, false);
        await model.inbox(10); await readInbox(inboxHttp(10, { noOrigin: true }));
        assert.equal(await model.members.findOne({ _id: 10 }), null);
        assert.equal(await model.resumptions.findOne({ _id: 10 }), null);
    });
    it('reads invitations across authorized domains and filters terminal, expired, revoked and mismatched workspace rows', async () => {
        const now = Date.now();
        const a = historyRoom('inbox-a', { status: 'active', startAt: new Date(now - 3600000), endAt: new Date(now - 10 * 60000) });
        const b = historyRoom('inbox-b', { domainId: 'class-b', status: 'scheduled', startAt: new Date(now + 60000), endAt: new Date(now + 3600000) });
        const expired = historyRoom('inbox-expired', { status: 'scheduled', endAt: new Date(now - 3 * 3600000) });
        const terminal = historyRoom('inbox-ended');
        const mismatch = historyRoom('inbox-workspace', { domainId: 'class-b', workspaceId: 'other', status: 'active' });
        const another = historyRoom('inbox-other-student', { participantUids: [2, 11], studentUid: 11, status: 'active' });
        await model.rooms.insertMany([a, b, expired, terminal, mismatch, another]);
        assert.deepEqual(new Set((await model.inbox(10, now)).map(item => item._id)), new Set([a._id, b._id]));
        const original = share.studentScope;
        share.studentScope = async (uid, domainId) => {
            if (uid === 10 && domainId === 'class-b') throw new shareProtocol.LiveShareError('FORBIDDEN', 'Classroom membership was revoked');
            return original(uid, domainId);
        };
        try { assert.deepEqual(Array.from(await model.inbox(10, now), item => item._id), [a._id]); }
        finally { share.studentScope = original; }
        assert.deepEqual(Array.from(await model.inbox(10, now, async room => {
            if (room._id === a._id) throw new protocol.LessonError('FORBIDDEN', 'Token scope denied');
        }), item => item._id), [b._id]);
        await assert.rejects(model.inbox(10, now, async () => { throw new Error('Unexpected access database failure'); }), /Unexpected access database failure/);
    });
    it('checks the authenticated account, origin and token role before exposing an inbox or subscribing', async () => {
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, quiet);
        const forged = notification(10, { origin: 'https://attacker.test' });
        await assert.rejects(forged.instance.prepare(), code('ORIGIN'));
        await assert.rejects(readInbox(inboxHttp(10, { origin: 'https://attacker.test' })), code('ORIGIN'));
        const impersonating = notification(10); await impersonating.instance.prepare();
        await impersonating.instance.message({ type: 'subscribe', expectedUid: 11 });
        assert(impersonating.closed.some(event => event.reason === 'FORBIDDEN'));
        assert(!impersonating.sent.some(message => message.type === 'ready'));
        logins.get('login-2').scope = '1';
        assert.equal((await readInbox(inboxHttp(2))).lessons.length, 0, 'VIEW scope cannot expose a teacher EDIT invitation');
        logins.get('login-10').scope = '1';
        assert((await readInbox(inboxHttp(10))).lessons.some(item => item._id === room._id));
        logins.delete('login-10');
        await assert.rejects(notification(10).instance.prepare(), code('FORBIDDEN'));
        await assert.rejects(readInbox(inboxHttp(10)), code('FORBIDDEN'));
    });
    it('forwards only account change hints and never copies another account, room, owner or media payload', async () => {
        const learner = notification(10); await subscribeNotifications(learner, 10); learner.sent.length = 0;
        const event = { uid: 10, lessonId: 'private-room-event', message: {} };
        for (const type of ['video', 'audio', 'owner', 'peer', 'ready']) {
            await learner.instance.onLessonEvent({ ...event, message: { type, secret: 'private-media-sentinel', data: jpeg() } });
        }
        await learner.instance.onLessonEvent({ ...event, uid: 11, message: { type: 'lesson', secret: 'other-account-sentinel' } });
        assert.equal(learner.sent.length, 0);
        await learner.instance.onLessonEvent({ ...event, message: { type: 'lesson', lesson: { _id: event.lessonId, secret: 'private-room-sentinel' } } });
        await learner.instance.onLessonEvent({ ...event, message: { type: 'ended', lessonId: event.lessonId, reason: 'private-end-reason' } });
        assert.equal(learner.sent.length, 2);
        for (const message of learner.sent) {
            assert.equal(message.type, 'changed'); assert.equal(message.uid, 10);
            assert.deepEqual(Object.keys(message).sort(), ['revision', 'type', 'uid']);
        }
        assert(!JSON.stringify(learner.sent).includes('private-')); assert(!JSON.stringify(learner.sent).includes('other-account'));
    });
    it('latches an invitation arriving between prepare and subscribe and announces it after ready', async () => {
        const learner = notification(10); await learner.instance.prepare();
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, handlers.emitLesson);
        await settle(); assert(!learner.sent.some(message => message.type === 'changed'));
        await learner.instance.message({ type: 'subscribe', expectedUid: 10 }); await settle();
        assert.equal(learner.sent[0].type, 'ready'); assert.equal(learner.sent[0].revision, 0);
        assert(learner.sent.slice(1).some(message => message.type === 'changed' && message.revision > 0));
        assert((await model.inbox(10)).some(item => item._id === room._id));
    });
    it('signals endings and cancellations so an independent inbox no longer contains their invitations', async () => {
        const learner = notification(10); await subscribeNotifications(learner, 10);
        const active = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, handlers.emitLesson);
        const future = await model.create(2, 'class-b', scheduled(), handlers.emitLesson);
        assert.equal((await model.inbox(10)).length, 2); learner.sent.length = 0;
        await model.finish(2, 'class-a', active._id, 'ended', handlers.emitLesson);
        await model.finish(2, 'class-b', future._id, 'cancelled', handlers.emitLesson); await settle();
        assert(learner.sent.some(message => message.type === 'changed')); assert.equal((await model.inbox(10)).length, 0);
        assert.equal(await model.members.findOne({ _id: 10 }), null); assert.equal(await model.resumptions.findOne({ _id: 10 }), null);
    });
    it('a reconnect ready followed by an inbox snapshot recovers an invitation missed while offline', async () => {
        const first = notification(10); await subscribeNotifications(first, 10); await first.instance.cleanup();
        first.sent.length = 0;
        const room = await model.create(2, 'class-b', { studentUid: 10, tabId: tab(2) }, handlers.emitLesson); await settle();
        assert.equal(first.sent.length, 0);
        const restored = notification(10); await subscribeNotifications(restored, 10);
        assert(restored.sent.some(message => message.type === 'ready' && message.uid === 10));
        assert((await readInbox(inboxHttp(10))).lessons.some(item => item._id === room._id));
    });
    it('invalidates a revoked classroom invitation without exposing its old private room data', async () => {
        const learner = notification(10); await subscribeNotifications(learner, 10);
        const room = await model.create(2, 'class-a', { studentUid: 10, tabId: tab(2) }, handlers.emitLesson); await settle();
        assert((await readInbox(inboxHttp(10))).lessons.some(item => item._id === room._id));
        learner.sent.length = 0; blocked.add(10);
        await learner.instance.onDomainPermissionsChanged();
        assert(learner.sent.some(message => message.type === 'changed'));
        assert.equal((await readInbox(inboxHttp(10))).lessons.length, 0);
        assert(learner.sent.every(message => !Object.hasOwn(message, 'lesson') && !Object.hasOwn(message, 'lessonId')));
        assert.equal(await model.members.findOne({ _id: 10 }), null);
    });
    it('rechecks expired sessions and revoked token permissions before notifications or heartbeats', async () => {
        const learner = notification(10); await subscribeNotifications(learner, 10); learner.sent.length = 0;
        logins.get('login-10').scope = '0';
        await learner.instance.onLessonEvent({ uid: 10, lessonId: 'forbidden-room-event', message: { type: 'lesson' } });
        assert(learner.closed.some(event => event.reason === 'FORBIDDEN'));
        assert(!learner.sent.some(message => message.type === 'changed'));
        logins.get('login-10').scope = '3';
        const heartbeat = notification(10); await subscribeNotifications(heartbeat, 10); heartbeat.sent.length = 0;
        const timer = heartbeat.timers.find(item => item.milliseconds === 20000); assert(timer);
        await timer.callback(); assert(heartbeat.sent.some(message => message.type === 'pulse' && message.uid === 10));
        heartbeat.sent.length = 0; logins.delete('login-10'); await timer.callback();
        assert(heartbeat.closed.some(event => event.reason === 'FORBIDDEN'));
        assert(!heartbeat.sent.some(message => message.type === 'pulse'));
    });
    it('accepts only bounded notification controls and stops malformed or flooding clients', async () => {
        for (const payload of [null, [], {}, { type: 'video', data: jpeg() }, { type: 'subscribe', expectedUid: 10, uid: 11 },
            { type: 'subscribe', expectedUid: 10, extra: 'x'.repeat(2048) }, { type: 'pulse', expectedUid: 10 }]) {
            const fixture = notification(10); await fixture.instance.prepare();
            assert.equal(fixture.instance.maxMessageBytes, 1024);
            await fixture.instance.message(payload);
            assert(fixture.closed.some(event => event.reason === 'INVALID_MESSAGE'));
            assert(!fixture.sent.some(message => message.type === 'ready'));
        }
        const valid = notification(10); await subscribeNotifications(valid, 10); valid.sent.length = 0;
        await valid.instance.message({ type: 'pulse' });
        assert(valid.sent.some(message => message.type === 'pulse' && message.uid === 10));
        for (let index = 0; index < 50 && !valid.closed.length; index++) await valid.instance.message({ type: 'pulse' });
        assert(valid.closed.some(event => event.reason === 'RATE_LIMIT'));
    });
});

describe('observed classroom media usage', () => {
    before(setupDatabase);
    const idle = { directAv: false, trtcAv: false, trtcScreen: false, trtcJoined: false, trtcCameraPixels: 0, trtcScreenPixels: 0 };

    it('uses server-owned interval IDs and timestamps, with a gap for loss of contact and no duplicate time', async () => {
        const { LessonMediaMeter, mediaUsage } = load('packages/hydrooj/src/model/lesson_media_usage.ts', {
            '../service/db': { collection: (name) => database.collection(name) },
        });
        const room = { _id: 'meter-test', workspaceId: 'w', domainId: 'd', teacherUid: 12, studentUid: 15 };
        const meter = new LessonMediaMeter();
        const report = (at, flags, peer = 'student-tab') => meter.sample(room, 12, 'teacher-tab', peer, at, { ...idle, legacyAv: false, ...flags });
        const direct = { directAv: true };
        const mixed = { ...direct, trtcJoined: true, trtcScreen: true, trtcScreenPixels: 1920 * 1080 };
        const fallback = { ...mixed, directAv: false, trtcAv: true, trtcCameraPixels: -1 };
        for (const [at, state] of [[1000, direct], [6000, direct], [6000, direct], [5500, direct], [11000, mixed],
            [16000, mixed], [21000, fallback], [26000, fallback], [51000, idle], [56000, idle]]) await report(at, state);
        await report(61000, direct, 'replacement'); await report(66000, direct, 'replacement');
        const spans = await mediaUsage.find({ lessonId: room._id }).sort({ startAt: 1 }).toArray();
        assert.deepEqual(spans.map((s) => [+s.startAt, +s.endAt, s.directAv, s.trtcJoined]), [
            [1000, 11000, true, false], [11000, 21000, true, true], [21000, 26000, false, true],
            [51000, 56000, false, false], [61000, 66000, true, false],
        ]);
        assert.equal(spans[1].trtcScreenPixels, 2073600);
        assert.equal(spans[2].trtcCameraPixels, -1);
        assert(spans.every((s) => s.uid === 12 && s.workspaceId === 'w' && s.domainId === 'd'));
    });

    it('accepts observations only on an admitted current socket and records the allowed simultaneous routes', async (t) => {
        mediaConfig = () => ({ provider: 'trtc', sdkAppId: 1400000001, secretKey: 'a'.repeat(64) });
        const { room, teacher, student } = await activePair('hybrid');
        assert.equal(teacher.sent.find((m) => m.type === 'ready').mediaUsage, true);
        const realNow = Date.now;
        const start = realNow();
        let at = start;
        Date.now = () => at;
        t.after(() => { Date.now = realNow; });
        const cloudScreen = { ...idle, directAv: true, trtcJoined: true, trtcScreen: true, trtcScreenPixels: 1280 * 720 };
        const beat = async (n, data) => {
            at = start + 5000 * n;
            await student.instance.message({ type: 'pulse' });
            await teacher.instance.message({ type: 'pulse', usage: data });
        };
        await beat(1, cloudScreen); await beat(2, cloudScreen);
        const coll = database.collection('lesson.media.usage');
        let docs = await coll.find({ lessonId: room._id }).toArray();
        assert.equal(docs.length, 1);
        assert.deepEqual([docs[0].uid, docs[0].directAv, docs[0].trtcScreen, docs[0].trtcAv, +docs[0].endAt - +docs[0].startAt], [2, true, true, false, 5000]);
        // An old client without this capability cannot report observation of idle or Tencent activity.
        assert.equal(await coll.countDocuments({ lessonId: room._id, uid: 10 }), 0);
        await teacher.instance.message({ type: 'av-fallback', lessonId: room._id, targetStreamId: student.instance.connectionId });
        const cloudAv = { ...idle, trtcJoined: true, trtcAv: true };
        await beat(3, cloudAv); await beat(4, cloudAv);
        docs = await coll.find({ lessonId: room._id }).sort({ startAt: 1 }).toArray();
        assert.equal(docs.length, 2);
        assert.equal(docs[1].trtcAv, true);
        assert.equal(docs[1].directAv, false);
        const stranger = connection(11);
        await stranger.instance.message({ type: 'pulse', usage: cloudAv });
        assert.equal(await coll.countDocuments({ lessonId: room._id, uid: 11 }), 0);
        logins.delete('login-2');
        await beat(5, cloudAv);
        assert(teacher.closed.some((item) => item.reason === 'FORBIDDEN'));
        assert.equal(+(await coll.findOne({ _id: docs[1]._id })).endAt, +docs[1].endAt);
    });

    it('rejects participant IDs, client timestamps, invalid dimensions and unjoined cloud streams', () => {
        assert.doesNotThrow(() => protocol.validateLessonMessage({ type: 'pulse', usage: idle }));
        for (const extra of [{ uid: 90 }, { at: 123 }, { directAv: 'true' }, { trtcScreenPixels: -4 },
            { trtcCameraPixels: 5 }, { trtcScreen: true }, { trtcJoined: true, trtcAv: true, trtcCameraPixels: 1.5 }]) {
            assert.throws(() => protocol.validateLessonMessage({ type: 'pulse', usage: { ...idle, ...extra } }), code('INVALID_MESSAGE'));
        }
    });
});
