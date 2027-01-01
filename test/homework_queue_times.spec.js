const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { after, before, test } = require('node:test');
const { transformSync } = require('esbuild');
const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

const uid = 23;
const AC = 1;
const WA = 2;
const task = new ObjectId();
const at = (day) => Date.UTC(2026, 11, day, 23);
const rid = (day) => ObjectId.createFromTime(at(day) / 1000);
let server;
let client;
let load;
let roster;
let aggregates = 0;
let lookups = 0;

before(async () => {
    server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(server.getUri());
    const db = client.db('homework_queue_times');
    const records = db.collection('record');
    const tasks = db.collection('tasks');
    const statuses = db.collection('status');
    await tasks.insertOne({
        domainId: 'cpp', rule: 'homework', assignedUsers: [uid], docId: task, homeworkQueueUid: uid,
        pids: [1, 2, 3, 4, 5, 6], beginAt: new Date(0), endAt: new Date('2099-01-01'),
    });
    const result = (pid, status, day) => ({ pid, status, rid: rid(day) });
    await statuses.insertOne({
        domainId: 'cpp', docId: task, uid,
        journal: [result(4, WA, 1), result(4, AC, 2), result(4, AC, 3), result(6, AC, 26)],
        detail: {
            4: result(4, AC, 3), 5: { rid: String(rid(4)), status: AC }, 6: result(6, AC, 26),
        },
    });
    const entry = (day, pid, status, more) => ({
        _id: rid(day), uid, domainId: 'cpp', pid, status, score: status === AC ? 100 : 0, ...more,
    });
    await records.insertMany([
        entry(5, 1, WA), entry(6, 1, AC, { domainId: 'py' }), entry(7, 2, AC, { contest: task }),
        entry(8, 1, AC, { contest: task }), entry(9, 1, WA), entry(10, 2, WA), entry(11, 1, AC),
        entry(12, 3, WA, { score: 35 }), entry(13, 3, WA, { score: 15 }), entry(14, 3, 0),
        entry(20, 3, AC, { uid: uid + 1 }), entry(21, 3, AC, { input: [] }), entry(22, 3, AC, { contest: new ObjectId() }),
        entry(23, 3, AC, { practiceContest: new ObjectId() }), entry(24, 3, AC, { hackTarget: new ObjectId() }),
        entry(25, 3, AC, { files: { hack: 'input.txt' } }), entry(26, 6, AC, { practiceContest: new ObjectId() }),
    ]);
    const docs = Object.fromEntries([1, 2, 3, 4, 5, 6].map((docId) => [docId, { docId, title: `Q${docId}` }]));
    docs[2].reference = { domainId: 'py', pid: 1 };
    await db.collection('problem.status').insertMany([
        { domainId: 'cpp', docId: 1, uid, status: AC, rid: rid(11) },
        { domainId: 'py', docId: 1, uid, status: AC, rid: rid(6) },
    ]);
    const deps = {
        '../model/builtin': { NORMAL_STATUS: [AC, WA], STATUS: { STATUS_ACCEPTED: AC } },
        '../model/document': { coll: tasks },
        '../model/domain': { get: (domainId) => ({ name: domainId }) },
        '../model/contest': {
            getMulti: (domainId, query) => tasks.find({ domainId, ...query }),
            getMultiStatus: (domainId, query) => statuses.find({ domainId, ...query }),
            normalizeContestScore: (score) => score,
        },
        '../model/problem': {
            getList: (domainId) => domainId === 'cpp' ? docs : { 1: { docId: 1, title: 'Python problem' } },
            getMultiStatus: (domainId, query) => db.collection('problem.status').find({ domainId, ...query }),
        },
        '../model/record': { coll: {
            aggregate(pipeline) { aggregates++; return records.aggregate(pipeline); },
            find(...args) { lookups++; return records.find(...args); },
        } },
        '../model/user': { listGroup: async () => [{ name: 'group', uids: [30] }] },
    };
    const source = fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src/lib/homework_queue.ts'), 'utf8');
    const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });
    const mod = { exports: {} };
    vm.runInNewContext(code, {
        module: mod, exports: mod.exports, Date,
        require: (name) => deps[name] || require(name),
    });
    roster = mod.exports.loadHomeworkRoster;
    load = (scores = false, times = true) => mod.exports.loadHomeworkQueue('cpp', uid, {}, scores, times);
});
after(async () => {
    await client?.close();
    await server?.stop();
});

test('a teacher sees first AC and latest submission independently, merged by bank and ID in one batch', async () => {
    const count = aggregates;
    const reads = lookups;
    const [local, alias, pending] = await load();
    assert.equal(local.completedAt, at(8));
    assert.equal(local.lastSubmittedAt, at(11));
    assert.equal(alias.completedAt, at(6));
    assert.equal(alias.lastSubmittedAt, at(10));
    assert.equal(pending.completedAt, 0);
    assert.equal(pending.lastSubmittedAt, at(14));
    assert.equal(pending.score, null);
    assert.equal(aggregates, count + 1);
    assert.equal(lookups, reads + 1);
});

test('learner scores retain the best attempt without counting self-tests, contests, hacks or other learners', async () => {
    const [local, alias, pending] = await load(true);
    assert.equal(local.score, 100);
    assert.equal(alias.score, 100);
    assert.equal(pending.score, 35);
    assert.equal(pending.hasSubmission, true);
    assert.equal(pending.completed, false);
    assert.equal(pending.lastSubmittedAt, at(14));
});

test('recover legacy journal and detail-only dates without leaking a mirrored contest-practice attempt', async () => {
    const [, , , old, detailOnly, excluded] = await load();
    assert.equal(old.completedAt, at(2));
    assert.equal(old.lastSubmittedAt, at(3));
    assert.equal(detailOnly.completedAt, at(4));
    assert.equal(detailOnly.lastSubmittedAt, at(4));
    assert.equal(excluded.completed, true);
    assert.equal(excluded.completedAt, 0);
    assert.equal(excluded.lastSubmittedAt, 0);
});

test('homepage and removal validation skip the submission history entirely', async () => {
    const count = aggregates;
    const reads = lookups;
    assert.equal((await load(false, false)).length, 6);
    assert.equal(aggregates, count);
    assert.equal(lookups, reads);
});

test('a whole roster uses one history aggregation and respects each learner’s visible questions', async () => {
    const db = client.db('homework_queue_times');
    const old = new Date('2020-01-01');
    const newer = new Date('2020-01-02');
    const taskFor = (learner, more) => ({
        domainId: 'cpp', rule: 'homework', assignedUsers: [learner], docId: new ObjectId(),
        pids: [1], beginAt: old, endAt: new Date('2099-01-01'), ...more,
    });
    const restricted = taskFor(31, { assign: ['group'], assignedUsers: [30, 31], pids: [2] });
    await db.collection('tasks').insertMany([
        restricted, taskFor(31, {}), taskFor(32, { assign: ['32'], beginAt: newer }),
        taskFor(33, { homeworkQueueUid: 33, homeworkQueueRemovedPids: [1] }),
        taskFor(34, { beginAt: new Date('2098-01-01') }), taskFor(35, { owner: 15 }),
        taskFor(36, { pids: [2], beginAt: newer }), taskFor(37, { pids: [1], beginAt: newer }), taskFor(38, {}),
    ]);
    await db.collection('problem.status').insertOne({ uid: 37, domainId: 'cpp', status: AC, docId: 1 });
    const recordFor = (learner, day, more) => ({ _id: rid(day), domainId: 'cpp', pid: 1, uid: learner, status: WA, ...more });
    await db.collection('record').insertMany([
        recordFor(30, 16, { domainId: 'py' }), recordFor(31, 19, { contest: restricted.docId }),
        recordFor(38, 18, { _id: new ObjectId(rid(18).toHexString().slice(0, -1) + '1') }),
        recordFor(33, 28), recordFor(34, 29), recordFor(35, 30), recordFor(36, 18, { pid: 2 }),
    ]);
    const count = aggregates;
    const people = [33, 34, 35, 37, 31, 32, 30, uid, 36, 38].map((id) => ({ uid: id }));
    const selected = await roster('cpp', people, { owner: { $ne: 15 } }, 31);
    assert.equal(aggregates, count + 1);
    assert.deepEqual(Array.from(selected.learners, (item) => item.uid), [38, 36, 30, uid, 32, 31, 33, 34, 35, 37]);
    assert.equal(selected.items.length, 1);
    assert.equal(selected.items[0].lastSubmittedAt, 0);
    assert.equal(selected.selected.uid, 31);
});
