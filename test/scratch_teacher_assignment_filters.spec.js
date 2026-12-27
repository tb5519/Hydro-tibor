const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { before, after, it } = require('node:test');
const { transformSync } = require('esbuild');
const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const nunjucks = require('nunjucks');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '../packages');
class PermissionError extends Error {}
class ValidationError extends Error {}
function load(file, deps = {}) {
    const module = { exports: {} };
    const script = transformSync(fs.readFileSync(path.join(root, 'hydrooj/src', file + '.ts'), 'utf8'), { loader: 'ts', format: 'cjs' });
    vm.runInNewContext(script.code, { module, exports: module.exports, Date, URL, Buffer,
        require: name => Object.hasOwn(deps, name) ? deps[name] : require(name) });
    return module.exports;
}
const domainId = 'scratch-a';
const teacher = 10;
const alice = 20;
const bob = 21;
const roleConfig = { PERM: { PERM_EDIT_DOMAIN: 1n, PERM_VIEW_USER_PRIVATE_INFO: 2n },
    PRIV: { PRIV_USER_PROFILE: 1, PRIV_MANAGE_ALL_DOMAIN: 2 }, BUILTIN_ROLES: { default: 0n, root: 3n } };
const task = (title, extra = {}) => ({ _id: new ObjectId(), domainId, owner: teacher, title, createdAt: new Date(), ...extra });
const shared = task('Scratch 共同练习');
const personal = task('Scratch 个人练习', { audience: 'selected', recipientIds: [alice] });
const group = task('Scratch 小组练习', { audience: 'selected', recipientIds: [alice, bob] });
const reviewId = new ObjectId();
let server; let client; let handlers; let scratch;
before(async () => {
    server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(server.getUri());
    const db = client.db('scratch_filters');
    const review = load('lib/scratch_review');
    const deps = { '../error': { PermissionError, ValidationError }, '../lib/scratch_review': review,
        '../lib/scratch_files': {}, '../lib/asset_delivery': {}, '../lib/scratch_state': {} };
    scratch = load('model/scratch', { ...deps, '../service/db': db, '../logger': { Logger: class {} },
        './scratch_objective': {}, './scratch_problem_id': {}, './storage': {} });
    const coll = db.collection('user');
    const collUser = db.collection('domain.user');
    handlers = load('handler/scratch', {
        ...deps, '../model/builtin': roleConfig, '../model/scratch': scratch, '../model/domain': { collUser },
        '../lib/scratch_assignment_progress': load('lib/scratch_assignment_progress', { './scratch_review': review }),
        '../model/scratch_objective': { results: db.collection('scratch.objective.result'), listPapers: async () => [] },
        '../model/user': { coll, getListForRender: async (_, ids) => Object.fromEntries((await coll.find({ _id: { $in: ids } }).toArray())
            .map(({ _id, uname, displayName }) => [_id, { uname, displayName }])) },
        '../lib/media_cache': {}, '../lib/domain_type': { isScratchDomain: () => true },
        '../lib/scratch_editor_assets': { getScratchEditorVersion: () => 'test' },
        '../model/storage': {}, '../model/scratch_problem_id': {}, '../service/server': { Handler: class {} },
    });
    await coll.insertMany([teacher, alice, bob, 22, 23, 24, 25, 26].map(_id => ({
        _id, uname: 'user' + _id, displayName: _id === alice ? '小猫' : '学员' + _id, priv: _id === 25 ? 3 : _id === 26 ? 0 : 1,
    })));
    await collUser.insertMany([teacher, alice, bob, 22, 23, 24, 25, 26].map(uid => ({
        uid, domainId: uid === 24 ? 'elsewhere' : domainId, join: uid !== 22,
        blockedByStudentManagement: uid === 23, role: uid === teacher ? 'coach' : 'default',
    })));
    await scratch.assignments.insertMany([shared, personal, group, task('Scratch 其他学员', { audience: 'selected', recipientIds: [bob] }),
        task('Scratch 已删除', { deletedAt: new Date() }), task('Scratch 其他域', { domainId: 'elsewhere' }),
        task('Scratch 题库', { kind: 'problem' }), ...Array.from({ length: 31 }, (_, i) => task('分页作业 ' + i))]);
    const submit = (item, owner, status, extra = {}) => ({ _id: new ObjectId(), assignmentId: item._id, domainId, owner,
        reviewedAt: status ? new Date(200) : null, reviewStatus: status, createdAt: new Date(100), ...extra });
    await scratch.submissions.insertMany([
        submit(shared, alice, 'completed'), submit(shared, bob, null), submit(personal, alice, 'changes_requested'),
        submit(group, alice, null, { _id: reviewId }), submit(group, bob, null), submit(group, 22, null),
        submit(group, alice, 'completed', { domainId: 'elsewhere', createdAt: new Date(300) }),
    ]);
});
after(async () => { await client?.close(); await server?.stop(); });

async function get(query, uid = teacher, edit = false, params = {}) {
    const Type = edit ? handlers.ScratchAssignmentEditHandler : handlers.ScratchAssignmentsHandler;
    const handler = Object.assign(new Type(), {
        request: { method: 'get', query, params }, response: { addHeader() {} }, checkPriv() {}, UiContext: {}, url: name => '/' + name,
        domain: { _id: domainId, roles: { coach: 1n } }, user: { _id: uid, hasPerm: () => uid === teacher },
    });
    await handler.prepare();
    await handler.get();
    return handler.response.body;
}
it('filters assignments before pagination, while keeping title and learner scopes for all status counts', async () => {
    const result = await get({ student: String(alice), q: '  sCrAtCh ', filter: 'pending', page: '7' });
    assert.equal(result.selectedName, '小猫');
    assert.deepEqual(Array.from(result.studentOptions, s => s.uid).sort(), [alice, bob]);
    assert.equal(result.assignmentSummary.total, 3);
    assert.equal(result.assignmentSummary.completed, 1);
    assert.equal(result.assignmentSummary.incomplete, 2);
    assert.equal(result.assignmentSummary.pendingReview, 1);
    assert.equal(result.assignmentSummary.returnedAssignments, 1);
    assert.equal(result.page, 1);
    assert.equal(result.count, 1);
    assert.equal(result.assignments[0].title, group.title);
    assert(result.assignmentStates[String(group._id)].firstPendingId.equals(reviewId));
    const completed = await get({ q: 'Scratch', student: alice, filter: 'completed' });
    assert.equal(completed.assignments[0].title, shared.title);
    const page = await get({ q: '分页', student: alice, page: '9' });
    assert.equal(page.count, 31);
    assert.equal(page.page, 2);
    assert.equal(page.assignments.length, 1);
});
it('separates pending work counts from assignment counts and excludes former learners and other domains', async () => {
    const result = await get({ q: 'scratch', filter: 'pending' });
    assert.equal(result.assignmentSummary.pendingReview, 3);
    assert.equal(result.assignmentSummary.pendingAssignments, 2);
    assert.equal(result.assignmentSummary.completed, 0);
    assert.equal(result.count, 2);
    assert.equal(result.assignmentStates[String(group._id)].total, 2);
    const empty = await get({ student: alice, q: '不存在' });
    assert.equal(empty.count, 0);
    assert.equal(empty.studentOptions.length, 2);
    const deleted = await get({ status: 'deleted', q: '已删除', student: bob, filter: 'completed' });
    assert.equal(deleted.count, 1);
    assert.equal(deleted.studentOptions.length, 0);
    assert.equal(deleted.filter, '');
});
it('rejects ineligible learners and keeps teacher-only filters and other learners’ progress out of student pages', async () => {
    for (const student of [teacher, 22, 23, 24, 25, 26, -1, 1.1, 'abcd']) {
        await assert.rejects(get({ student }), ValidationError);
    }
    const result = await get({ student: bob, q: '其他学员', filter: 'pending' }, alice);
    assert.equal(result.count, 34);
    assert.equal(result.filter, '');
    assert(!Object.hasOwn(result, 'studentOptions') && !Object.hasOwn(result, 'selectedStudent'));
    assert(Object.values(result.assignmentStates).every(row => row.uid === alice));
    await assert.rejects(get({ status: 'deleted' }, alice), PermissionError);
    await assert.rejects(get({}, 23), PermissionError);
    await assert.rejects(get({ student: alice }, bob, true), PermissionError);
});
it('preselects a single learner in both the visible form and submitted fields, without overwriting existing recipients', async t => {
    const body = await get({ student: alice }, teacher, true);
    assert.equal(body.initialRecipientId, alice);
    assert.deepEqual(Array.from(body.assignmentStudents, student => student.uid).sort(), [alice, bob]);
    const source = fs.readFileSync(path.join(root, 'ui-default/templates/scratch_assignment_edit.html'), 'utf8')
        .replace(/\{% extends "[^"]+" %\}/, '');
    const env = new nunjucks.Environment(null, { autoescape: true });
    env.addFilter('json', JSON.stringify);
    const dom = new JSDOM(env.renderString(source, { ...body, url: name => '/' + name }));
    t.after(() => dom.window.close());
    const form = dom.window.document.querySelector('form');
    const data = new dom.window.FormData(form);
    assert.equal(data.get('audience'), 'selected');
    assert.equal(data.get('recipientIds'), JSON.stringify([alice]));
    assert.deepEqual(Array.from(form.querySelectorAll('[data-assignment-recipient]:checked'), el => Number(el.value)), [alice]);
    const existing = await get({ student: bob }, teacher, true, { assignmentId: personal._id.toHexString() });
    assert.equal(existing.initialRecipientId, null);
    assert.deepEqual(Array.from(existing.assignment.recipientIds), [alice]);
    for (const student of [teacher, 22, 23, 24, 25, 26]) await assert.rejects(get({ student }, teacher, true), ValidationError);
});

it('saves a review before choosing the next current submission, then returns to the same assignment', async () => {
    const assignment = task('依次批改', { audience: 'selected', recipientIds: [alice, bob] });
    await scratch.assignments.insertOne(assignment);
    const submit = (owner, time) => ({ _id: new ObjectId(), domainId, assignmentId: assignment._id, owner,
        createdAt: new Date(time), reviewedAt: null });
    const first = submit(alice, 10);
    const latest = submit(bob, 30);
    await scratch.submissions.insertMany([first, submit(bob, 20), latest, submit(22, 1), submit(teacher, 2)]);
    const post = async (submission, afterReview, uid = teacher) => {
        const handler = Object.assign(new handlers.ScratchSubmissionHandler(), {
            actor: { domainId, uid, isTeacher: uid === teacher }, domain: { _id: domainId, roles: { coach: 1n } },
            request: { params: { submissionId: submission._id.toHexString() },
                body: { afterReview, reviewStatus: 'completed', feedback: '很有创意' } },
            response: {}, url: (name, params) => '/' + name + '/' + (params.submissionId || params.assignmentId),
        });
        await handler.post();
        return handler.response.redirect;
    };
    await assert.rejects(post(first, 'next', alice), PermissionError);
    assert.equal(await post(first, 'next'), '/scratch_submission/' + latest._id);
    const saved = await scratch.submissions.findOne({ _id: first._id });
    assert.equal(saved.reviewer, teacher);
    assert.equal(saved.feedback, '很有创意');
    assert.equal(await post(latest, 'next'), '/scratch_assignment/' + assignment._id + '#student-progress');
    assert.equal(await post(first), '/scratch_submission/' + first._id);
    const assignmentId = await scratch.reviewSubmission({ domainId, uid: teacher, isTeacher: true }, first._id, null, '', 'accepted');
    assert(assignmentId instanceof ObjectId && assignmentId.equals(assignment._id));
});
