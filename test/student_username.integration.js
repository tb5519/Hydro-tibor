/* Run with node -r @hydrooj/register test/student_username.integration.js. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache', 'mongodb-binaries');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-student-username-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
Object.assign(process.env, { CI: 'true', NODE_APP_INSTANCE: '0' });
process.argv.push('--port', process.env.STUDENT_USERNAME_PORT || '18936', '--host', '127.0.0.1');

function status(response, expected) {
    assert.equal(response.status, expected, `${response.request.method} ${response.request.url}: ${response.text?.slice(0, 600)}`);
    return response;
}

function denied(response) {
    assert(response.status >= 400 && response.status < 500,
        `${response.request.method} ${response.request.url}: ${response.status} ${response.text?.slice(0, 600)}`);
}

async function run() {
    const { UserModel: users, DomainModel: domains, RecordModel: records, PERM, httpServer } = require('hydrooj');
    const workspaces = require('../packages/hydrooj/src/model/workspace').default;
    const settings = require('../packages/hydrooj/src/model/system').default;
    const password = 'UsernameIntegration123!';
    const create = (name, classroom = 'system') => users.createInDomain(classroom, `${name}@example.test`, name, password);
    const origin = `http://127.0.0.1:${httpServer.address().port}`;
    const login = (agent, uname) => agent.post('/login').send({ uname, password });
    const as = async (uname) => {
        const agent = request.agent(httpServer);
        status(await login(agent, uname), 302);
        return agent;
    };
    const account = (uid) => users.coll.findOne({ _id: uid });
    const send = (agent, url, fields) => agent.post(url).set('Accept', 'application/json').set('Origin', origin)
        .set('Sec-Fetch-Site', 'same-origin').send(fields);

    const owner = await create('username_owner');
    await users.setSuperAdmin(owner);
    await settings.set('workspace.enabled', true);
    await settings.set('workspace.platformAdminUids', [owner]);
    await domains.add('old_class', owner, '旧班', '');
    await domains.add('next_class', owner, '第二个班', '');
    const staffUid = await create('legacy_staff', 'old_class');
    await domains.addRole('old_class', 'staff', PERM.PERM_VIEW | PERM.PERM_EDIT_DOMAIN);
    await domains.setUserRole('old_class', staffUid, 'staff', true);
    const blocker = await create('existing_name', 'old_class');
    const admin = await as('username_owner');
    const management = '/d/old_class/manage/users';
    const verify = async (agent, challenge) => {
        status(challenge, 302);
        assert.match(challenge.headers.location, /\/user\/sudo$/);
        status(await agent.post(challenge.headers.location).send({ password }), 302);
    };
    await verify(admin, await admin.get(`${management}?create=1`));
    const add = (uname, mail, displayName) => send(admin, management, {
        operation: 'add_student', uname, mail, password, verifyPassword: password, displayName,
        joinDomain: 'old_class', school: '示例学校', studentId: 'S001',
    });
    const created = status(await add('old_learner', 'student.login@example.test', '小禾'), 200);
    assert(created.body.saved && created.body.uid > 1);
    const uid = created.body.uid;
    await domains.setUserInDomain('next_class', uid, { join: true, role: 'default', nAccept: 3 });
    const record = await records.add('old_class', 1, uid, 'py.py3', 'print(1)', false);
    const membership = await domains.collUser.findOne({ domainId: 'next_class', uid });
    const original = await account(uid);
    const edit = (agent, student, uname, fields = {}) => send(agent, management, {
        operation: 'edit_student', uid: student, uname, displayName: '小禾',
        defaultDomain: 'old_class', school: '示例学校', studentId: 'S001', cppEditorMode: 'proficient', ...fields,
    });

    const student = await as('old_learner');
    denied(await edit(student, uid, 'student_attempt'));
    const freshAdmin = await as('username_owner');
    const unverified = await edit(freshAdmin, uid, 'unverified_attempt');
    assert.match(unverified.headers.location || unverified.body.url || '', /\/user\/sudo$/);
    assert.equal((await account(uid)).uname, original.uname);
    denied(await edit(admin, uid, 'xy'));
    denied(await edit(admin, uid, 'TOO_LONG_'.repeat(5)));
    denied(await edit(admin, uid, 'ExIsTiNg_NaMe'));
    denied(await edit(admin, uid, 'Existing_Name@Example.test'));
    denied(await edit(admin, staffUid, 'legacy_staff_attempt'));
    assert.equal((await account(staffUid)).uname, 'legacy_staff');
    assert.equal((await account(blocker)).uname, 'existing_name');

    for (const domainId of ['old_class', 'next_class']) {
        assert.equal((await users.getByUname(domainId, 'old_learner'))._id, uid);
    }
    const renamed = status(await edit(admin, uid, 'New_Learner'), 200);
    assert.equal(renamed.body.uid, uid);
    const updated = await account(uid);
    for (const key of ['_id', 'mail', 'hash', 'salt', 'regat', 'defaultDomain', 'school', 'studentId']) {
        assert.deepEqual(updated[key], original[key], `Account field ${key} survives rename`);
    }
    assert.equal(updated.uname, 'New_Learner');
    assert.equal(updated.unameLower, 'new_learner');
    assert.equal((await domains.collUser.findOne({ domainId: 'old_class', uid })).displayName, '小禾');
    assert.deepEqual(await domains.collUser.findOne({ domainId: 'next_class', uid }), membership);
    assert.equal((await records.coll.findOne({ _id: record })).uid, uid);
    for (const domainId of ['old_class', 'next_class']) {
        assert.equal(await users.getByUname(domainId, 'old_learner'), null);
        assert.equal((await users.getByUname(domainId, 'NEW_LEARNER'))._id, uid);
        assert.equal((await users.getById(domainId, uid)).uname, 'New_Learner');
    }
    denied(await login(request.agent(httpServer), 'old_learner'));
    await as('nEW_LeArNeR');
    await as('student.login@example.test');
    status(await student.get('/d/old_class/home/profile'), 200);
    status(await edit(admin, uid, 'NEW_learner', { school: '改名后仍能编辑资料' }), 200);
    assert.equal((await account(uid)).uname, 'NEW_learner');
    assert.equal((await account(uid)).school, '改名后仍能编辑资料');
    const after = status(await admin.get(`${management}?uid=${uid}`).set('Accept', 'application/json'), 200);
    assert.equal(after.body.selectedStudent.uname, 'NEW_learner');
    assert.equal(after.body.selectedStudent.uid, uid);
    const raceLeft = await create('rename_race_left', 'old_class');
    const raceRight = await create('rename_race_right', 'old_class');
    const attempts = await Promise.all([edit(admin, raceLeft, 'Rename_Race'), edit(admin, raceRight, 'rename_race')]);
    assert.equal(attempts.filter((attempt) => attempt.status === 200).length, 1);
    denied(attempts.find((attempt) => attempt.status !== 200));
    assert.equal(await users.coll.countDocuments({ unameLower: 'rename_race' }), 1);
    console.log('PASS Legacy student management renames the login for the same UID, preserves data and password, and rejects conflicting or unauthorized changes.');

    const teacher = await create('workspace_teacher');
    const unrelatedTeacher = await create('different_teacher');
    const workspaceStaff = await create('workspace_staff');
    await workspaces.create('school-rename', '老师工作区', owner);
    await workspaces.create('school-else', '另一个工作区', unrelatedTeacher);
    await workspaces.addMember('school-rename', teacher, 'teacher');
    await workspaces.addMember('school-rename', workspaceStaff, 'teacher');
    await domains.add('workspace_class', teacher, '工作区班级', '', 'school-rename');
    await domains.add('other_class', unrelatedTeacher, '第二个工作区班级', '', 'school-else');
    const pupil = await create('workspace_pupil', 'workspace_class');
    const foreignPupil = await create('foreign_pupil', 'other_class');
    await workspaces.addStudent('school-rename', pupil, teacher);
    await workspaces.addStudent('school-else', foreignPupil, unrelatedTeacher);
    await domains.setUserInDomain('workspace_class', workspaceStaff, { join: true });
    await domains.setUserInDomain('workspace_class', owner, { join: true });
    const workspaceUrl = '/workspace/school-rename/students';
    const rename = (agent, studentId, uname, url = workspaceUrl) => send(agent, url, { operation: 'rename_student', uid: studentId, uname });
    const modern = await as('workspace_teacher');
    const outsider = await as('different_teacher');
    const enrolled = await as('workspace_pupil');
    denied(await rename(outsider, pupil, 'cross_workspace_attempt'));
    denied(await rename(enrolled, pupil, 'pupil_attempt'));
    denied(await edit(admin, pupil, 'legacy_workspace_attempt'));
    denied(await modern.post(workspaceUrl).set('Accept', 'application/json').set('Origin', 'https://onebyone.example.test')
        .set('Sec-Fetch-Site', 'cross-site').send({ operation: 'rename_student', uid: pupil, uname: 'cross_site_attempt' }));
    const saved = await rename(modern, pupil, 'Renamed_Workspace_Pupil');
    assert([200, 302].includes(saved.status), saved.text.slice(0, 600));
    assert.equal((await account(pupil)).uname, 'Renamed_Workspace_Pupil');
    await as('renamed_workspace_pupil');
    denied(await login(request.agent(httpServer), 'workspace_pupil'));
    await domains.setUserInDomain('workspace_class', foreignPupil, { join: true, role: 'default' });
    denied(await rename(modern, foreignPupil, 'foreign_pupil_attempt'));
    denied(await rename(modern, workspaceStaff, 'workspace_staff_attempt'));
    denied(await rename(modern, owner, 'platform_owner_attempt'));
    denied(await rename(modern, pupil, 'existing_NAME'));
    assert.equal((await account(foreignPupil)).uname, 'foreign_pupil');
    assert.equal((await account(workspaceStaff)).uname, 'workspace_staff');
    assert.equal((await account(owner)).uname, 'username_owner');
    assert.equal((await account(pupil)).uname, 'Renamed_Workspace_Pupil');
    console.log('PASS Workspace teachers can rename their own learners, while learner, other-workspace, staff, and platform-owner targets are protected.');

    const classroomTeacher = await create('classroom_teacher');
    const secondTeacher = await create('second_classroom_teacher');
    await domains.add('teacher_class', classroomTeacher, '独立课堂', '');
    await domains.add('another_class', secondTeacher, '其他独立课堂', '');
    const classroomPupil = await create('classroom_pupil', 'teacher_class');
    const otherClassroomPupil = await create('other_classroom_pupil', 'another_class');
    const classroomUrl = '/d/teacher_class/domain/add-student';
    const classroomManager = await as('classroom_teacher');
    const roster = status(await classroomManager.get(classroomUrl).set('Accept', 'application/json'), 200);
    assert(roster.body.renameStudents.some((entry) => entry.uid === classroomPupil));
    assert(!roster.body.renameStudents.some((entry) => entry.uid === otherClassroomPupil));
    denied(await rename(classroomManager, otherClassroomPupil, 'other_classroom_attempt', classroomUrl));
    const foreignTeacher = await rename(await as('second_classroom_teacher'), classroomPupil, 'foreign_teacher_attempt', classroomUrl);
    assert.match(foreignTeacher.headers.location || foreignTeacher.body.url || '', /\/domain\/join\?/);
    assert.equal((await account(classroomPupil)).uname, 'classroom_pupil');
    const classroomSaved = await rename(classroomManager, classroomPupil, 'renamed_classroom_pupil', classroomUrl);
    assert([200, 302].includes(classroomSaved.status), classroomSaved.text.slice(0, 600));
    assert.equal((await account(classroomPupil)).uname, 'renamed_classroom_pupil');
    assert.equal((await account(otherClassroomPupil)).uname, 'other_classroom_pupil');
    console.log('PASS Non-admin classroom teachers can rename enrolled learners through their own classroom management entry point.');
}

const timer = setTimeout(() => { console.error('Student username integration timed out'); process.exit(1); }, 120000);
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => { clearTimeout(timer); process.exit(0); }, (error) => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
