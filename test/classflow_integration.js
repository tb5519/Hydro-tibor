/* Local-only real Hydro, Mongo and HTTP integration. */
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const serve = process.env.CLASSFLOW_TEST_SERVE === '1';
const port = process.env.CLASSFLOW_TEST_PORT || '19191';
const issuer = (serve && process.env.CLASSFLOW_ISSUER) || `http://127.0.0.1:${port}`;
const callback = 'http://127.0.0.1:19193/onebyone/callback';
const embed = (serve && process.env.CLASSFLOW_EMBED_ORIGIN) || 'http://127.0.0.1:19192';
const secret = (serve && process.env.CLASSFLOW_SHARED_SECRET) || randomBytes(32).toString('base64url');
Object.assign(process.env, { CI: 'true', NODE_APP_INSTANCE: '0', CLASSFLOW_ISSUER: issuer, CLASSFLOW_EMBED_ORIGIN: embed,
    CLASSFLOW_CALLBACK_URLS: (serve && process.env.CLASSFLOW_CALLBACK_URLS) || `${callback},${embed}/onebyone/callback`, CLASSFLOW_SHARED_SECRET: secret,
    CLASSFLOW_CUTOVER_AT: (serve && process.env.CLASSFLOW_CUTOVER_AT) || new Date(Date.now() - 86400000).toISOString() });
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-classflow-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.argv.push('--port', port, '--host', '127.0.0.1');
const timer = setTimeout(() => { console.error('ClassFlow integration timed out'); process.exit(1); }, 120000);

async function run() {
    const { UserModel: users, DomainModel: domains, httpServer } = require('hydrooj');
    const workspaces = require('../packages/hydrooj/src/model/workspace').default;
    const system = require('../packages/hydrooj/src/model/system').default;
    await system.set('workspace.enabled', true);
    const password = 'LocalTest123!';
    const account = (name) => users.create(`${name}@test.invalid`, name, password);
    const teacher = await account('schedule_owner');
    const workspace = await workspaces.create('schedule', '课表测试', teacher);
    await domains.add('class-a', teacher, '排课 A', '', workspace._id);
    await domains.add('class-b', teacher, '排课 B', '', workspace._id);
    const pupil = await users.createInDomain('class-a', 'pupil@test.invalid', 'schedule_pupil', password);
    await domains.setUserInDomain('class-b', pupil, { join: true, role: 'default', displayName: '小同学' });
    await users.setById(pupil, { defaultDomain: 'class-b' });
    const other = await account('other_teacher');
    await workspaces.create('other', '另一个工作区', other);
    await domains.add('class-c', other, '排课 C', '', 'other');
    const otherPupil = await users.createInDomain('class-c', 'otherpupil@test.invalid', 'other_pupil', password);
    if (serve) {
        await system.set('server.name', 'OneByOne');
        await users.setById(teacher, { regat: new Date(0) });
        const previewAdmin = await account('schedule_preview_admin');
        await users.setSuperAdmin(previewAdmin);
        await workspaces.addMember(workspace._id, previewAdmin, 'admin');
        const contests = require('../packages/hydrooj/src/model/contest');
        const now = Date.now();
        await contests.add('class-a', '学员练习周赛', '', teacher, 'oi',
            new Date(now - 3600000), new Date(now + 24 * 3600000), [], false, { pinned: true });
        const newTeacher = await account('new_schedule_teacher');
        await workspaces.create('new-schedule', '新老师课表', newTeacher);
        await domains.add('classnew', newTeacher, '新老师课堂', '', 'new-schedule');
        const second = await users.createInDomain('class-a', 'secondpupil@test.invalid', 'second_pupil', password);
        await domains.setUserInDomain('class-a', second, { join: true, role: 'default', displayName: '原有的第二位学员' });
        const mongo = require('../packages/hydrooj/src/service/db').default;
        const mongoUri = 'mongodb://' + mongo.client.options.hosts[0].toString() + '/' + mongo.db.databaseName;
        console.log('CLASSFLOW_FIXTURE_READY ' + JSON.stringify({ origin: issuer, mongoUri, oldTeacher: { uid: teacher, uname: 'schedule_owner', workspace: 'schedule',
            domain: 'class-a', pupils: [pupil, second] }, previewAdmin: { uid: previewAdmin, uname: 'schedule_preview_admin' },
            newTeacher: { uid: newTeacher, uname: 'new_schedule_teacher', workspace: 'new-schedule',
            domain: 'classnew' }, password }));
        return;
    }
    await require('./helpers/classflow_roster_delivery')({ users, teacher, pupil });
    const assistant = await account('schedule_assistant');
    await workspaces.addMember(workspace._id, assistant, 'assistant');
    await domains.setUserRole('class-a', assistant, 'default', true);
    const platformAdmin = await account('platform_only');
    await users.setSuperAdmin(platformAdmin);
    await system.set('workspace.platformAdminUids', [platformAdmin]);
    const codeVerifier = randomBytes(48).toString('base64url');
    const params = { client_id: 'classflow', redirect_uri: callback, response_type: 'code', code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), state: randomBytes(32).toString('base64url') };
    const server = request(httpServer);
    const browser = request.agent(httpServer);
    function status(r, expected) { assert.equal(r.status, expected, `${r.status}: ${r.text.slice(0, 300)}`); return r; }
    const authorize = () => browser.get('/classflow/authorize').query(params);
    const roster = (uid, key = secret) => server.post('/classflow/roster').set('Authorization', `Bearer ${key}`).send({ sub: String(uid) });
    const exchange = (code, verifier = codeVerifier, redirectUri = callback) => server.post('/classflow/token').set('Authorization', `Bearer ${secret}`)
        .send({ client_id: 'classflow', grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });

    const first = status(await authorize(), 302);
    assert.match(first.headers.location, /\/login$/);
    const afterLogin = status(await browser.post(first.headers.location).send({ uname: 'schedule_owner', password }), 302);
    assert.match(afterLogin.headers.location, /^\/classflow\/authorize\?/);
    const redirect = new URL(status(await browser.get(afterLogin.headers.location), 302).headers.location);
    assert.equal(redirect.origin + redirect.pathname, callback);
    assert.equal(redirect.searchParams.get('state'), params.state);
    const code = redirect.searchParams.get('code');
    status(await exchange(code, randomBytes(40).toString('base64url')), 400);
    status(await exchange(code, codeVerifier, `${embed}/onebyone/callback`), 400);
    const redemptions = await Promise.all([exchange(code), exchange(code)]);
    assert.deepEqual(redemptions.map((r) => r.status).sort(), [200, 400]);
    const identity = redemptions.find((r) => r.status === 200).body;
    assert.equal(identity.sub, String(teacher));
    assert.equal(identity.iss, issuer);
    assert.equal(identity.cohort, 'new');
    assert.deepEqual(identity.students, [{ uid: pupil, name: '小同学', username: 'schedule_pupil', domainIds: ['class-a', 'class-b'], domainId: 'class-b' }]);
    console.log('PASS direct login resumes the authorized callback, exact PKCE and callback are bound, one concurrent redemption, scoped roster');
    const lessonPost = (lesson, key = secret) => server.post('/classflow/classes').set('Authorization', `Bearer ${key}`)
        .send({ sub: String(teacher), lesson });
    const lesson = { externalId: 'classflow-lesson-1-student-1', domainId: 'class-a', uid: pupil, title: '本地课时测试',
        durationHours: 1, startAt: new Date(Date.now() - 7200000).toISOString() };
    assert.equal(status(await lessonPost(lesson), 200).body.duplicate, false);
    assert.equal(status(await lessonPost(lesson), 200).body.duplicate, true);
    status(await lessonPost({ ...lesson, domainId: 'class-c' }), 403);
    status(await lessonPost({ ...lesson, uid: other }), 403);
    status(await lessonPost({ ...lesson, startAt: new Date(Date.now() - 600000).toISOString() }), 400);
    status(await lessonPost(lesson, 'not-a-client'), 401);
    console.log('PASS teacher-authorized lesson time, duplicate retry, unauthorized classroom/student, future lesson, wrong service');
    const page = status(await browser.get('/manage/classflow'), 200);
    assert(page.text.includes(`${new URL(callback).origin}/onebyone/start?expected_sub=${teacher}`));
    assert(page.text.includes(`${embed}/onebyone/start?surface=embed&amp;expected_sub=${teacher}`));
    assert(page.text.includes('id="menu-item-classflow_student_management"'));
    assert(!page.text.includes('id="menu-item-manage_user_management"'), 'workspace teachers get only their own roster link');
    const newWorkspace = status(await browser.get('/workspace/schedule'), 200);
    assert(!newWorkspace.text.includes('data-classflow-onboarding'));
    const modernManagement = status(await browser.get('/classflow/student-management?workspaceCode=other'), 302);
    assert.equal(modernManagement.headers.location, '/workspace/schedule/students');
    status(await browser.get(modernManagement.headers.location), 200);
    status(await browser.get('/classflow/authorize').query({ ...params, redirect_uri: 'http://localhost:1337/not-registered' }), 403);
    const embedded = status(await server.get('/classflow/authorize').set('Sec-Fetch-Dest', 'iframe').query({
        ...params, redirect_uri: `${embed}/onebyone/callback`,
    }), 302);
    assert.equal(new URL(embedded.headers.location).searchParams.get('error'), 'login_required');
    status(await roster(teacher, 'wrong'), 401);
    for (const uid of [assistant, platformAdmin, pupil]) status(await roster(uid), 403);
    const deniedBrowser = request.agent(httpServer);
    await deniedBrowser.post('/login').send({ uname: 'schedule_pupil', password });
    status(await deniedBrowser.get('/classflow/student-management'), 403);
    const otherStudent = request.agent(httpServer);
    status(await otherStudent.post('/login').send({ uname: 'other_pupil', password }), 302);
    await require('./helpers/classflow_student_calendar')({ anonymous: server, teacher: browser, teacherId: teacher,
        pupil: deniedBrowser, otherStudent, pupilId: pupil, otherPupilId: otherPupil, secret });

    const deniedCallback = new URL(status(await deniedBrowser.get('/classflow/authorize').query(params), 302).headers.location);
    assert.equal(deniedCallback.searchParams.get('error'), 'access_denied');
    assert(!deniedCallback.searchParams.has('code'));
    const pending = new URL(status(await authorize(), 302).headers.location).searchParams.get('code');
    await workspaces.collMember.updateOne({ uid: teacher, workspaceId: workspace._id }, { $set: { status: 'disabled' } });
    status(await exchange(pending), 403);
    status(await roster(teacher), 403);
    await workspaces.collMember.updateOne({ uid: teacher, workspaceId: workspace._id }, { $set: { status: 'active' } });
    await users.setById(teacher, { regat: new Date(0) });
    assert.equal(status(await roster(teacher), 200).body.cohort, 'existing');
    assert(status(await browser.get('/workspace/schedule'), 200).text.includes('data-classflow-onboarding'));
    const legacyCode = new URL(status(await authorize(), 302).headers.location).searchParams.get('code');
    status(await exchange(legacyCode), 200);
    assert(!status(await browser.get('/workspace/schedule'), 200).text.includes('data-classflow-onboarding'));
    await workspaces.coll.updateOne({ _id: workspace._id }, { $set: { status: 'disabled' } });
    status(await roster(teacher), 403);
    console.log('PASS dedicated control-panel page, wrong-client rejection, student/assistant/admin boundaries, revoked role, disabled workspace, existing account');

    const legacyOwner = await account('legacy_classroom_owner');
    await domains.add('classic', legacyOwner, '旧课堂', '');
    await users.setSuperAdmin(legacyOwner);
    await users.setById(legacyOwner, { regat: new Date(0) });
    const legacyTeacher = await account('legacy_classroom_teacher');
    await domains.setUserRole('classic', legacyTeacher, 'root', true);
    await users.setById(legacyTeacher, { regat: new Date(0) });
    const legacyPupil = await users.createInDomain('classic', 'legacy@test.invalid', 'legacy_pupil', password);
    await domains.add('legacy-alt', legacyOwner, '另一课堂', '');
    await domains.setUserInDomain('legacy-alt', legacyPupil, { join: true, role: 'default' });
    const systemPupil = await account('system_calendar_pupil');
    await workspaces.addMember('tang', legacyOwner, 'teacher');
    await require('./helpers/classflow_student_calendar').checkPreview({ request, httpServer, users, teacherUid: legacyOwner,
        pupilUid: legacyPupil, systemPupilUid: systemPupil, password, secret, params });
    await workspaces.collMember.deleteOne({ workspaceId: 'tang', uid: legacyOwner });
    assert.deepEqual(status(await roster(legacyTeacher), 200).body.students.map((s) => s.uid), [legacyPupil]);
    const localTeacher = request.agent(httpServer);
    await localTeacher.post('/login').send({ uname: 'legacy_classroom_teacher', password });
    const domainPage = status(await localTeacher.get('/d/classic/domain/dashboard'), 200);
    assert(domainPage.text.includes('id="menu-item-manage_classflow"'));
    assert(domainPage.text.includes('data-classflow-onboarding'));
    const menuIds = (page) => [...page.text.matchAll(/id="menu-item-([^"]+)"/g)].map((match) => match[1]);
    const domainSchedule = status(await localTeacher.get('/d/classic/manage/classflow'), 200);
    const teacherPanel = status(await localTeacher.get('/d/classic/manage/domains'), 200);
    assert.deepEqual(menuIds(domainSchedule), menuIds(teacherPanel), 'this teacher keeps the classroom management menu');
    assert(!menuIds(domainSchedule).includes('manage_user_management'));
    const domainManagement = status(await localTeacher.get('/classflow/student-management'), 302);
    assert.equal(domainManagement.headers.location, '/d/classic/domain/add-student');
    status(await localTeacher.get(domainManagement.headers.location), 200);
    const classicAdmin = request.agent(httpServer);
    await classicAdmin.post('/login').send({ uname: 'legacy_classroom_owner', password });
    const dashboard = status(await classicAdmin.get('/manage'), 302);
    const adminPanel = status(await classicAdmin.get(dashboard.headers.location), 200);
    assert(adminPanel.text.includes('id="menu-item-manage_classflow"'));
    assert(adminPanel.text.includes('data-classflow-onboarding'));
    const adminSchedule = status(await classicAdmin.get('/manage/classflow'), 200);
    assert.deepEqual(menuIds(adminSchedule), menuIds(adminPanel), 'the schedule has the same authorized entries as the control panel');
    assert(menuIds(adminSchedule).includes('manage_user_management') && menuIds(adminSchedule).includes('manage_training_dashboard'));
    const legacyManagement = status(await classicAdmin.get('/classflow/student-management'), 302);
    assert.equal(legacyManagement.headers.location, '/manage/users');
    status(await classicAdmin.get(legacyManagement.headers.location), 200);
    await require('./helpers/classflow_quickcreate')({ users, domains, classicAdmin, legacyOwner, localTeacher, legacyTeacher, password });
    await workspaces.addMember('tang', legacyTeacher, 'teacher');
    await workspaces.disableMember('tang', legacyTeacher);
    status(await roster(legacyTeacher), 403);
    console.log('PASS new/returning teacher prompts, separate embedded and standalone links, classroom-only and older administrator control-panel entries, revoked legacy member');
}
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => { clearTimeout(timer); if (!serve) process.exit(0); }, (e) => { console.error(e.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
