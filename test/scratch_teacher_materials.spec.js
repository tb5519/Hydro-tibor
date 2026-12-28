const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { before, after, it } = require('node:test');
const { transformSync } = require('esbuild');
const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');

class PermissionError extends Error {}
class ValidationError extends Error {}
class NotFoundError extends Error {}
function load(file, deps = {}) {
    const module = { exports: {} };
    const source = fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src', file + '.ts'), 'utf8');
    const script = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
    vm.runInNewContext(script, { module, exports: module.exports, Date, URL, Buffer, setTimeout,
        require: name => Object.hasOwn(deps, name) ? deps[name] : require(name) });
    return module.exports;
}

const domainId = 'scratch-materials';
const teacher = 10;
const alice = 21;
const bob = 22;
const left = 23;
const blocked = 24;
const elsewhere = 25;
const administrator = 26;
const disabled = 27;
const coach = 28;
const roles = { PERM: { PERM_EDIT_DOMAIN: 1n, PERM_VIEW_USER_PRIVATE_INFO: 2n },
    PRIV: { PRIV_USER_PROFILE: 1, PRIV_MANAGE_ALL_DOMAIN: 2 }, BUILTIN_ROLES: { default: 0n, root: 3n } };
const task = (title, props = {}) => ({ _id: new ObjectId(), owner: teacher, domainId, title,
    createdAt: new Date(), description: '作业说明', objectiveQuiz: { items: [{ id: 1, answers: ['A'] }] }, ...props });
const shared = task('课堂作业', { audience: 'all', recipientIds: [] });
const personal = task('个人作业', { audience: 'selected', recipientIds: [alice] });
const archived = task('已删除', { deletedAt: new Date() });
const foreign = task('其他域', { domainId: 'elsewhere' });
const bank = task('题库', { kind: 'problem' });
const material = (title, time, props = {}) => ({ _id: new ObjectId(), owner: teacher, domainId, fileId: new ObjectId(),
    fileName: '素材.sb3', size: 300, title, category: 'A', recipientIds: [], assignmentId: null,
    createdAt: new Date(time), updatedAt: new Date(time), ...props });
const common = material('全班', 10);
const privateFile = material('指定学员', 20, { recipientIds: [bob] });
const attached = material('随作业发送', 30, { category: 'Z', assignmentId: personal._id });
let client; let server; let scratch; let handlers;
before(async () => {
    server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(server.getUri());
    const db = client.db('scratch_teacher_materials');
    const review = load('lib/scratch_review');
    const deps = { '../error': { PermissionError, ValidationError, NotFoundError }, '../lib/scratch_review': review,
        '../lib/scratch_files': {}, '../lib/asset_delivery': {}, '../lib/scratch_state': {} };
    scratch = load('model/scratch', { ...deps, '../service/db': db, '../logger': { Logger: class {} },
        './scratch_objective': {}, './scratch_problem_id': {}, './storage': {} });
    const coll = db.collection('user');
    const collUser = db.collection('domain.user');
    handlers = load('handler/scratch', {
        ...deps, '../model/builtin': roles, '../model/scratch': scratch, '../model/domain': { collUser },
        '../lib/scratch_assignment_progress': load('lib/scratch_assignment_progress', { './scratch_review': review }),
        '../model/scratch_objective': {}, '../model/user': { coll, getListForRender: async (_, ids) =>
            Object.fromEntries((await coll.find({ _id: { $in: ids } }).toArray()).map(({ _id, uname, displayName }) =>
                [_id, { _id, uid: _id, uname, displayName }])) },
        '../lib/media_cache': {}, '../lib/domain_type': { isScratchDomain: () => true },
        '../lib/scratch_editor_assets': { getScratchEditorVersion: () => 'test' },
        '../model/storage': {}, '../model/scratch_problem_id': {}, '../service/server': { Handler: class {} },
    });
    const ids = [teacher, alice, bob, left, blocked, elsewhere, administrator, disabled, coach];
    await coll.insertMany(ids.map(_id => ({ _id, uname: 'user' + _id, displayName: '成员' + _id,
        priv: _id === administrator ? 3 : _id === disabled ? 0 : 1 })));
    await collUser.insertMany(ids.map(uid => ({ uid, domainId: uid === elsewhere ? 'elsewhere' : domainId,
        join: uid !== left, blockedByStudentManagement: uid === blocked, role: uid === teacher ? 'root' : uid === coach ? 'coach' : 'default' })));
    await scratch.assignments.insertMany([shared, personal, archived, foreign, bank]);
    await scratch.materials.insertMany([common, privateFile, attached, material('已删除作业素材', 40, { assignmentId: archived._id }),
        material('其他域素材', 50, { domainId: 'elsewhere' })]);
});
after(async () => { await client?.close(); await server?.stop(); });

async function handler(uid, body, materialId) {
    const Type = materialId ? handlers.ScratchMaterialHandler : handlers.ScratchMaterialsHandler;
    const instance = Object.assign(new Type(), {
        request: { method: body ? 'post' : 'get', headers: { origin: 'https://scratch.test' }, host: 'scratch.test',
            query: {}, params: { materialId: materialId?.toHexString() }, files: {}, body },
        response: { addHeader() {} }, checkPriv() {}, UiContext: {}, url: name => '/' + name, limitRate() {},
        domain: { _id: domainId, roles: { coach: 1n } }, user: { _id: uid, hasPerm: () => uid === teacher },
    });
    await instance.prepare();
    return instance;
}
async function get(uid) {
    const instance = await handler(uid);
    await instance.get();
    return instance.response.body;
}
async function input(body) {
    return (await handler(teacher, body)).materialInput();
}

it('lists only eligible recipients and active classroom assignments, with newest teacher materials first across categories', async () => {
    const result = await get(teacher);
    assert.deepEqual(Array.from(result.students, person => person.uid || person._id).sort(), [alice, bob]);
    assert.deepEqual(Array.from(result.assignments, item => item.title).sort(), [shared.title, personal.title].sort());
    for (const assignment of result.assignments) {
        assert.deepEqual(Object.keys(assignment).sort(), ['_id', 'audience', 'recipientIds', 'title']);
    }
    assert.deepEqual(Array.from(result.materials, item => item.title), [attached.title, privateFile.title, common.title]);
    assert.deepEqual(Array.from(result.categories), ['A', 'Z']);
});

it('does not expose the teacher pickers to learners and intersects material access with the linked assignment', async () => {
    for (const [uid, expected] of [[alice, [common.title, attached.title]], [bob, [common.title, privateFile.title]]]) {
        const result = await get(uid);
        assert.equal(result.students?.length || 0, 0);
        assert.equal(result.assignments?.length || 0, 0);
        assert.equal(result.categories?.length || 0, 0);
        assert.deepEqual(Array.from(result.materials, item => item.title).sort(), expected.sort());
    }
    await assert.rejects(get(blocked), PermissionError);
    await assert.rejects((await handler(alice, { audience: 'all' })).post(), PermissionError);
});
it('requires a deliberate audience and rejects empty selections, conflicting scope or ineligible recipients', async () => {
    for (const recipientIds of [[], '', '  ', undefined, '0', 'oops', '1.2']) {
        await assert.rejects(input({ audience: 'selected', recipientIds }), ValidationError);
    }
    for (const uid of [teacher, coach, left, blocked, elsewhere, administrator, disabled, 404]) {
        await assert.rejects(input({ audience: 'selected', recipientIds: [alice, uid] }), ValidationError);
    }
    await assert.rejects(input({ audience: 'all', recipientIds: String(alice) }), ValidationError);
    await assert.rejects(input({ audience: 'unknown' }), ValidationError);
    assert.deepEqual(Array.from((await input({ audience: 'all' })).recipientIds), []);
});
it('accepts valid assignment subsets, rejects users outside them and preserves existing form submissions without audience', async () => {
    const assignmentId = personal._id.toHexString();
    const result = await input({ audience: 'selected', recipientIds: String(alice), assignmentId });
    assert(result.assignmentId.equals(personal._id));
    assert.deepEqual(Array.from(result.recipientIds), [alice]);
    await assert.rejects(input({ audience: 'selected', recipientIds: [alice, bob], assignmentId }), ValidationError);
    await assert.rejects(input({ audience: 'selected', recipientIds: [bob], assignmentId }), ValidationError);
    assert.deepEqual(Array.from((await input({ recipientIds: alice + '， ' + bob + ',' + alice })).recipientIds), [alice, bob]);
    assert.deepEqual(Array.from((await input({})).recipientIds), []);
});
it('saves edits without replacing files and prevents an invalid edit from broadening access or changing metadata', async () => {
    const file = material('练习包', 55, { recipientIds: [alice] });
    await scratch.materials.insertOne(file);
    const edit = async (overrides = {}) => {
        const instance = await handler(teacher, { title: '个人任务', category: '创作', assignmentId: personal._id.toHexString(),
            audience: 'selected', recipientIds: String(alice), ...overrides }, file._id);
        await instance.post();
    };
    await edit();
    const saved = await scratch.materials.findOne({ _id: file._id });
    assert(saved.fileId.equals(file.fileId));
    assert(saved.assignmentId.equals(personal._id));
    assert.equal(saved.title, '个人任务');
    assert.deepEqual(saved.recipientIds, [alice]);
    await assert.rejects(edit({ recipientIds: '' }), ValidationError);
    await assert.rejects(edit({ recipientIds: String(bob) }), ValidationError);
    await assert.rejects(edit({ assignmentId: bank._id.toHexString() }), ValidationError);
    await assert.rejects(edit({ assignmentId: archived._id.toHexString() }), ValidationError);
    await assert.rejects(edit({ assignmentId: foreign._id.toHexString() }), (err) => err instanceof ValidationError || err instanceof NotFoundError);
    assert.deepEqual(await scratch.materials.findOne({ _id: file._id }), saved);
});
it('keeps older teacher resources, assignments and all current learners reachable beyond the original list limits', async () => {
    const batch = Array.from({ length: 501 }, (_, i) => material('资料 ' + i, 100 + i, { category: 'Z' }));
    const db = client.db('scratch_teacher_materials');
    const ids = batch.map((_, i) => 1000 + i);
    await db.collection('user').insertMany(ids.map((_id) => ({ _id, uname: 'learner-' + _id, priv: 1 })));
    await db.collection('domain.user').insertMany(ids.map((uid) => ({ uid, domainId, join: true })));
    await scratch.materials.insertMany(batch);
    await scratch.assignments.insertMany(Array.from({ length: 101 }, (_, i) => task('额外作业 ' + i)));
    const result = await get(teacher);
    assert.equal(result.students.length, ids.length + 2);
    assert(result.assignments.some((item) => item._id.equals(shared._id)));
    assert(result.materials[0]._id.equals(batch.at(-1)._id));
    assert(result.materials.some((item) => item._id.equals(common._id)));
});
