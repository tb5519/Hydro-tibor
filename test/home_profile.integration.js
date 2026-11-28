/* eslint-disable no-await-in-loop -- Isolated HTTP scenarios mutate shared fixtures in order. */
const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');
const { JSDOM } = require('jsdom');
const supertest = require('supertest');
const WebSocket = require('ws');

// Always boot a disposable server and in-memory database, never a local account.
process.env.CI = 'true';
process.env.NODE_APP_INSTANCE = '0';
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-profile-editor-'));
os.homedir = () => testHome;
fs.mkdirSync(path.join(testHome, '.hydro'));
fs.writeFileSync(path.join(testHome, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
const port = process.env.PROFILE_TEST_PORT || '18896';
process.argv.push('--port', port, '--host', '127.0.0.1');
const timeout = setTimeout(() => {
    console.error('Profile editor integration timed out');
    process.exit(1);
}, 150000);
const results = [];
async function check(name, fn) {
    try {
        await fn();
        results.push(true);
        console.log(`PASS ${name}`);
    } catch (error) {
        results.push(false);
        console.error(`FAIL ${name}\n${error.stack}`);
    }
}
function status(res, expected) {
    assert.equal(res.status, expected, `${res.status}: ${res.text?.slice(0, 500)}`);
}
function denied(res) { assert(res.status >= 400 && res.status < 500, `${res.status}: ${res.text?.slice(0, 300)}`); }

async function run() {
    const { UserModel: users, DomainModel: domains, httpServer, PERM } = require('hydrooj');
    const storage = require('../packages/hydrooj/src/model/storage').default;
    const tokens = require('../packages/hydrooj/src/model/token').default;
    const { streamToBuffer } = require('@hydrooj/utils');
    const adminId = await users.create('profile-teacher@example.test', 'profile_teacher', 'LocalTest123!');
    await users.setSuperAdmin(adminId);
    const domainId = `profile-${Date.now()}`;
    const scratchId = `profile-scratch-${Date.now()}`;
    await domains.add(domainId, adminId, 'Python 训练', 'Isolated profile fixture');
    await domains.add(scratchId, adminId, 'Scratch 创作', 'Isolated profile fixture', undefined, 'scratch');
    const studentId = await users.createInDomain(domainId, 'profile-student@example.test', 'profile_student', 'LocalTest123!');
    const otherId = await users.createInDomain(domainId, 'profile-other@example.test', 'profile_other', 'LocalTest123!');
    await domains.setUserInDomain(scratchId, studentId, { join: true, role: 'default' });
    await users.setById(studentId, { defaultDomain: domainId, bio: '我喜欢编程，也喜欢探索新的世界。', gender: 0 });
    await users.setById(otherId, { bio: '另一个人的简介', gender: 2 });
    const admin = supertest.agent(httpServer);
    const student = supertest.agent(httpServer);
    for (const [agent, uname] of [[admin, 'profile_teacher'], [student, 'profile_student']]) {
        status(await agent.post('/login').send({ uname, password: 'LocalTest123!' }), 302);
    }
    const url = `/d/${domainId}/home/profile`;
    const save = (body) => student.post(url).set('Accept', 'application/json').send(body);
    const account = () => users.getById(domainId, studentId);

    await check('A signed-in administrator can open the control panel and student list without elevating the session', async () => {
        const prefix = `/d/${domainId}/manage`;
        for (const path of [prefix, `${prefix}/dashboard`]) {
            const entry = await admin.get(path);
            status(entry, 302);
            assert.equal(entry.headers.location, `${prefix}/training-dashboard`);
        }
        for (const view of ['training-dashboard', 'users']) {
            const page = await admin.get(`${prefix}/${view}`).set('Accept', 'text/html');
            status(page, 200);
            assert(page.text.includes('profile_student'));
            denied(await student.get(`${prefix}/${view}`));
            if (view === 'users') {
                assert(page.text.includes('data-verify-student-details'));
                assert(!page.text.includes('profile-student@example.test'), 'Private fields must also stay out of roster HTML and search attributes');
            }
        }
        const roster = (await admin.get(`${prefix}/users`).set('Accept', 'application/json')).body;
        const learner = roster.students.find((item) => item.uid === studentId);
        assert.deepEqual(Object.keys(learner).sort(), ['acceptedCount', 'accountDisabled', 'avatarUrl', 'dailyQuizEnabled', 'displayName',
            'domainIds', 'domainNames', 'searchText', 'studentLevel', 'submitCount', 'uid', 'uname']);
        assert(!JSON.stringify(roster).includes('profile-student@example.test'));
        assert.match((await admin.get(`${prefix}/config`)).headers.location, /\/user\/sudo$/);
        const inspector = supertest.agent(httpServer);
        status(await inspector.post('/login').send({ uname: 'profile_teacher', password: 'LocalTest123!' }), 302);
        const detail = await inspector.get(`${prefix}/users?uid=${studentId}&tab=profile`);
        assert.match(detail.headers.location, /\/user\/sudo$/);
        const verified = await inspector.post(detail.headers.location).send({ password: 'LocalTest123!' });
        status(verified, 302);
        const destination = new URL(verified.headers.location, 'http://localhost');
        assert.equal(destination.pathname, `${prefix}/users`);
        assert.equal(destination.searchParams.get('uid'), String(studentId));
        assert.equal(destination.searchParams.get('tab'), 'profile');
        const privateProfile = await inspector.get(verified.headers.location).set('Accept', 'application/json');
        status(privateProfile, 200);
        assert.equal(privateProfile.body.selectedStudent.mail, 'profile-student@example.test');
    });
    await check('A same-origin account switch accepts a managed learner, records the actor and preserves step-up for other targets', async () => {
        const preview = supertest.agent(httpServer);
        status(await preview.post('/login').send({ uname: 'profile_teacher', password: 'LocalTest123!' }), 302);
        const origin = `http://127.0.0.1:${httpServer.address().port}`;
        const switchPath = (uid) => `/d/${domainId}/account/${uid}`;
        const switchStudent = (agent, uid) => agent.post(switchPath(uid)).set('Origin', origin).set('Accept', 'application/json');
        denied(await switchStudent(student, otherId));
        denied(await preview.post(switchPath(studentId)).set('Origin', 'https://other.example.test'));
        denied(await preview.post(switchPath(studentId)));
        const expired = supertest.agent(httpServer);
        const login = await expired.post('/login').send({ uname: 'profile_teacher', password: 'LocalTest123!' });
        const sid = login.headers['set-cookie'].map((value) => /^sid=([^;]+)/.exec(value)?.[1]).find(Boolean);
        assert(sid);
        await tokens.coll.updateOne({ _id: sid }, { $set: { expireAt: new Date(Date.now() - 1) } });
        assert(await tokens.get(sid, tokens.TYPE_SESSION), 'session document exists before TTL cleanup');
        const expiredSwitch = await switchStudent(expired, studentId);
        assert.match(expiredSwitch.body.url, /\/login\?redirect=/);
        assert(!(await tokens.getSessionListByUid(studentId)).some((item) => item.sudoUid === adminId));
        assert.match((await preview.get(switchPath(studentId))).headers.location, /\/user\/sudo$/);
        assert.match((await switchStudent(preview, adminId)).body.url, /\/user\/sudo$/);
        const workspace = require('../packages/hydrooj/src/model/workspace').default;
        const foreign = await workspace.create('other-profile-class', 'Other classroom', otherId);
        await domains.add('other-profile-domain', otherId, 'Other domain', '', foreign._id);
        const foreignUid = await users.createInDomain('other-profile-domain', 'other-space@example.test', 'other_space', 'LocalTest123!');
        assert.match((await switchStudent(preview, foreignUid)).body.url, /\/user\/sudo$/);
        const guarded = supertest.agent(httpServer);
        status(await guarded.post('/login').send({ uname: 'profile_teacher', password: 'LocalTest123!' }), 302);
        const challenge = await switchStudent(guarded, otherId);
        assert.match(challenge.body.url, /\/user\/sudo$/);
        status(await guarded.get(challenge.body.url), 200);
        const confirmation = await guarded.post(challenge.body.url).send({ password: 'LocalTest123!' });
        status(confirmation, 200);
        const form = new JSDOM(confirmation.text).window.document.querySelector('form');
        assert.equal(form.method, 'post');
        assert.equal(form.getAttribute('action'), switchPath(otherId));
        const resumed = await guarded.post(form.getAttribute('action')).set('Origin', origin)
            .send(Object.fromEntries([...form.querySelectorAll('[name]')].map((input) => [input.name, input.value])));
        status(resumed, 302);
        assert((await tokens.getSessionListByUid(otherId)).some((item) => item.sudoUid === adminId));
        await domains.setUserInDomain(scratchId, studentId, { join: true, role: 'root', blockedByStudentManagement: true });
        assert.match((await switchStudent(preview, studentId)).body.url, /\/user\/sudo$/);
        await domains.setUserInDomain(scratchId, studentId, { join: true, role: 'default', blockedByStudentManagement: false });
        const result = await switchStudent(preview, studentId).set('Referer', `${origin}/d/${domainId}/manage/users`);
        status(result, 200);
        assert.equal(result.body.url, `/d/${domainId}/user/${studentId}`);
        const landing = await preview.get(result.body.url);
        status(landing, 200);
        const page = new JSDOM(landing.text);
        assert.equal(page.window.document.querySelector('.nav__profile-link').getAttribute('href'), result.body.url);
        assert(page.window.document.querySelector('.profile-header__contact-bar a[href$="/home/profile"]'));
        page.window.close();
        const session = (await tokens.getSessionListByUid(studentId)).find((item) => item.sudoUid === adminId);
        assert(session && !session.sudo && !session.sudoArgs);
        const log = require('../packages/hydrooj/src/model/oplog');
        assert(await log.coll.findOne({ operator: adminId, type: 'user.switchAccount', uid: studentId }));
        assert.match((await preview.get(`/d/${domainId}/home/security`)).headers.location, /\/user\/sudo$/);
    });

    await check('The dedicated profile form works in both OJ and Scratch classrooms', async () => {
        for (const id of [domainId, scratchId]) {
            const response = await student.get(`/d/${id}/home/profile`).set('Accept', 'text/html');
            status(response, 200);
            const dom = new JSDOM(response.text);
            const doc = dom.window.document;
            assert(doc.querySelector('[data-profile-editor]'));
            assert.equal(doc.querySelector('[name="gender"]:checked').value, '0');
            assert.equal(doc.querySelector('[name="backgroundImage"]'), null);
            assert.equal(doc.querySelector('[name="qq"]'), null);
            const sidebar = doc.querySelector('.section.side');
            assert(sidebar.querySelector('a[name="nav_logout"]'), 'Keep logout in the personal sidebar');
            assert.equal(sidebar.querySelector('a[href*="/home/security"], a[href*="/home/settings"], a[href*="/home/messages"], a[href*="/home/domain"], a[href$="/file"]'), null);
            assert(doc.querySelector('[data-profile-password-verify][href$="/home/security"]'), 'Password verification remains available inside the editor');
            dom.window.close();
        }
    });
    await check('Own profile exposes only the edit action while preserving the teacher SU badge', async () => {
        for (const [agent, uid, teacher] of [[student, studentId, false], [admin, adminId, true]]) {
            const response = await agent.get(`/d/${domainId}/user/${uid}`).set('Accept', 'text/html');
            status(response, 200);
            const dom = new JSDOM(response.text);
            const actions = dom.window.document.querySelector('.profile-header__contact-bar');
            assert.equal(actions.querySelectorAll('a').length, 1);
            assert(actions.querySelector('a[href$="/home/profile"]'));
            assert.equal(!!actions.querySelector('.badge--su'), teacher);
            assert(dom.window.document.querySelector('[name=nav_logout]'));
            assert.equal(!!dom.window.document.querySelector('[name=nav_switch_account]'), teacher);
            dom.window.close();
        }
    });
    await check('Other profiles have no message or email actions and both classroom headers link directly to my profile', async () => {
        const visitor = await student.get(`/d/${domainId}/user/${adminId}`).set('Accept', 'text/html');
        status(visitor, 200);
        const otherPage = new JSDOM(visitor.text);
        const contact = otherPage.window.document.querySelector('.profile-header__contact-bar');
        assert.equal(contact.querySelector('a'), null);
        assert(contact.querySelector('.badge--su'));
        otherPage.window.close();
        for (const id of [domainId, scratchId]) {
            const response = await student.get(`/d/${id}/home/profile`).set('Accept', 'text/html');
            const dom = new JSDOM(response.text);
            const link = dom.window.document.querySelector('.nav__profile-link');
            assert.equal(link.getAttribute('href'), `/d/${id}/user/${studentId}`);
            assert.equal(link.hasAttribute('data-dropdown-target'), false);
            assert.equal(link.querySelector('.icon-expand_more'), null);
            assert.equal(dom.window.document.querySelector('#menu-nav-user'), null);
            dom.window.close();
        }
    });
    await check('Guests cannot modify an account and forged user IDs cannot target someone else', async () => {
        const guest = await supertest.agent(httpServer).post(url).set('Accept', 'application/json').send({ bio: 'guest', gender: 1 });
        assert(guest.status === 302 || guest.status === 403 || guest.body.url?.includes('/login'));
        const before = await account();
        const response = await save({ bio: '新的简介', gender: 1, uid: otherId, _id: otherId, priv: -1, avatar: 'url:evil', backgroundImage: 'evil' });
        status(response, 200);
        assert.equal(response.body.saved, true);
        const after = await account();
        assert.equal(after.bio, '新的简介');
        assert.equal(after.gender, 1);
        assert.equal(after.priv, before.priv);
        assert.equal(after.avatar, before.avatar);
        assert.equal(after.backgroundImage, before.backgroundImage);
        assert.equal((await users.getById(domainId, otherId)).bio, '另一个人的简介');
    });
    await check('Invalid gender, excessive biography and malformed image are rejected without partial changes', async () => {
        const before = await account();
        for (const gender of [-1, 3, 'not-a-gender']) denied(await save({ bio: '不能保存', gender }));
        denied(await save({ bio: 'x'.repeat(10001), gender: 0 }));
        denied(await student.post(url).set('Accept', 'application/json').field('bio', '不能保存').field('gender', '0')
            .attach('file', Buffer.from('not a png'), 'avatar.png'));
        const after = await account();
        assert.equal(after.bio, before.bio);
        assert.equal(after.gender, before.gender);
        assert.equal(after.avatar, before.avatar);
    });
    await check('A normalized image is uploaded and persisted together with biography and gender', async () => {
        const image = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 200) });
        const response = await student.post(url).set('Accept', 'application/json').field('bio', '头像保存成功').field('gender', '2')
            .attach('file', image, 'avatar.png');
        status(response, 200);
        assert.equal(response.body.saved, true);
        assert.match(response.body.avatarUrl, new RegExp(`/file/${studentId}/\\.avatar\\.png\\?v=[a-f0-9]+$`));
        const saved = await account();
        assert.equal(saved.bio, '头像保存成功');
        assert.equal(saved.gender, 2);
        assert.equal(saved.avatar, `url:${response.body.avatarUrl}`);
        const stored = await streamToBuffer(await storage.get(`user/${studentId}/.avatar.png`));
        assert.equal(PNG.sync.read(stored).width, 2);
        const page = await student.get(url).set('Accept', 'text/html');
        assert(page.text.includes(response.body.avatarUrl));
        const served = await student.get(response.body.avatarUrl).redirects(4);
        status(served, 200);
        assert.match(served.headers['content-type'], /^image\/png/);
    });
    await check('An empty biography intentionally clears it without replacing the saved avatar', async () => {
        const avatar = (await account()).avatar;
        status(await save({ bio: '', gender: 0 }), 200);
        assert.equal((await account()).bio, '');
        assert.equal((await account()).gender, 0);
        assert.equal((await account()).avatar, avatar);
    });
    await check('Legacy account settings do not display or accept background-image changes', async () => {
        const settingsUrl = `/d/${domainId}/home/settings/account`;
        const page = await student.get(settingsUrl).set('Accept', 'text/html');
        status(page, 200);
        const dom = new JSDOM(page.text);
        assert.equal(dom.window.document.querySelector('[name="backgroundImage"]'), null);
        dom.window.close();
        const before = (await account()).backgroundImage;
        for (const body of [{ backgroundImage: '/evil.png' }, { booleanKeys: { backgroundImage: true } }]) {
            const response = await student.post(settingsUrl).set('Accept', 'application/json').send(body);
            assert(response.status === 200 || response.status === 302);
            assert.equal((await account()).backgroundImage, before);
        }
    });
    // Actual password changes use separate fixture accounts. The browser demo
    // learner above always keeps its original LocalTest123! password.
    const passwordId = await users.createInDomain(domainId, 'profile-password@example.test', 'profile_password', 'OldPass123!');
    const passwordAgent = supertest.agent(httpServer);
    const secondSession = supertest.agent(httpServer);
    for (const agent of [passwordAgent, secondSession]) {
        status(await agent.post('/login').send({ uname: 'profile_password', password: 'OldPass123!' }), 302);
    }
    const securityUrl = `/d/${domainId}/home/security`;
    const passwordUrl = `/d/${domainId}/home/profile/password`;
    const passwordBody = { current: 'OldPass123!', password: 'NewPass456!', verifyPassword: 'NewPass456!' };
    const changePassword = (body = passwordBody) => passwordAgent.post(passwordUrl).set('Accept', 'application/json').send(body);
    const hasSensitiveReplay = (session) => ['current', 'password', 'verifyPassword'].some((key) => session.sudoArgs?.args?.[key]);
    const secret = 'JBSWY3DPEHPK3PXP';
    const tfaCode = () => require('notp').totp.gen(require('thirty-two').decode(secret));
    await users.setById(passwordId, { tfa: secret });

    await check('Password changes without fresh sudo return a safe verification response without staging secrets', async () => {
        const response = await changePassword();
        status(response, 200);
        assert.equal(response.body.verificationRequired, true);
        assert.equal(response.body.verificationUrl, securityUrl);
        assert.equal(response.body.passwordChanged, undefined);
        assert((await tokens.getSessionListByUid(passwordId)).every((session) => !hasSensitiveReplay(session)));
        await (await users.getById(domainId, passwordId)).checkPassword('OldPass123!');
        const access = await passwordAgent.get(securityUrl).set('Accept', 'application/json');
        status(access, 200);
        assert(access.body.url.includes('/user/sudo'));
        const pending = (await tokens.getSessionListByUid(passwordId)).find((session) => session.sudoArgs?.method);
        assert.equal(pending.sudoArgs.method.toUpperCase(), 'GET');
        assert.equal(hasSensitiveReplay(pending), false);
    });
    await check('Existing two-factor verification remains required and verification never automatically changes the password', async () => {
        const invalid = await passwordAgent.post(`/d/${domainId}/user/sudo`).set('Accept', 'application/json').send({ tfa: 'bad-code' });
        denied(invalid);
        assert.equal((await changePassword()).body.verificationRequired, true);
        status(await passwordAgent.post(`/d/${domainId}/user/sudo`).send({ tfa: tfaCode() }), 302);
        await (await users.getById(domainId, passwordId)).checkPassword('OldPass123!');
        const sessions = await tokens.getSessionListByUid(passwordId);
        assert(sessions.some((session) => session.sudo));
        assert(sessions.every((session) => !hasSensitiveReplay(session)));
    });
    await check('Wrong current password and mismatched confirmation leave the password and active sessions intact', async () => {
        denied(await changePassword({ ...passwordBody, current: 'WrongPass123!' }));
        denied(await changePassword({ ...passwordBody, verifyPassword: 'Different789!' }));
        denied(await changePassword({ ...passwordBody, password: 'short', verifyPassword: 'short' }));
        await (await users.getById(domainId, passwordId)).checkPassword('OldPass123!');
        assert.equal((await tokens.getSessionListByUid(passwordId)).length, 2);
    });
    await check('Authorization expiring after preflight does not change a password or stage a POST for later replay', async () => {
        status(await passwordAgent.get(securityUrl).set('Accept', 'application/json'), 200);
        const session = (await tokens.getSessionListByUid(passwordId)).find((item) => item.sudo);
        await tokens.coll.updateOne({ _id: session._id }, { $set: { sudo: Date.now() - 3600001 } });
        const response = await changePassword();
        status(response, 200);
        assert.equal(response.body.verificationRequired, true);
        assert((await tokens.getSessionListByUid(passwordId)).every((item) => !hasSensitiveReplay(item)));
        await (await users.getById(domainId, passwordId)).checkPassword('OldPass123!');
        await passwordAgent.get(securityUrl).set('Accept', 'application/json');
        status(await passwordAgent.post(`/d/${domainId}/user/sudo`).send({ tfa: tfaCode() }), 302);
    });
    await check('Successful password change invalidates every existing session and permits login only with the new password', async () => {
        const response = await changePassword({ ...passwordBody, uid: otherId, bio: '不得误保存资料', gender: 1 });
        status(response, 200);
        assert.equal(response.body.passwordChanged, true);
        assert(response.body.loginUrl.endsWith('/login'));
        assert.equal((await tokens.getSessionListByUid(passwordId)).length, 0);
        assert.notEqual((await users.getById(domainId, passwordId)).bio, '不得误保存资料');
        await (await users.getById(domainId, otherId)).checkPassword('LocalTest123!');
        for (const agent of [passwordAgent, secondSession]) {
            const page = await agent.get(url).set('Accept', 'application/json');
            assert(page.status === 302 || page.body.url?.includes('/login'));
        }
        const fresh = supertest.agent(httpServer);
        denied(await fresh.post('/login').set('Accept', 'application/json')
            .send({ uname: 'profile_password', password: 'OldPass123!', tfa: tfaCode() }));
        status(await fresh.post('/login').send({ uname: 'profile_password', password: 'NewPass456!', tfa: tfaCode() }), 302);
    });
    await check('The legacy security password endpoint still validates, revokes sessions and redirects to login', async () => {
        const uid = await users.createInDomain(domainId, 'profile-legacy@example.test', 'profile_legacy', 'LegacyOld123!');
        const agent = supertest.agent(httpServer);
        status(await agent.post('/login').send({ uname: 'profile_legacy', password: 'LegacyOld123!' }), 302);
        await agent.get(securityUrl).set('Accept', 'application/json');
        status(await agent.post(`/d/${domainId}/user/sudo`).send({ password: 'LegacyOld123!' }), 302);
        const response = await agent.post(securityUrl).set('Accept', 'application/json').send({
            operation: 'change_password', current: 'LegacyOld123!', password: 'LegacyNew456!', verifyPassword: 'LegacyNew456!',
        });
        status(response, 200);
        assert(response.body.url.endsWith('/login'));
        assert.equal(response.body.passwordChanged, undefined, 'Keep the existing legacy response contract');
        await (await users.getById(domainId, uid)).checkPassword('LegacyNew456!');
        assert.equal((await tokens.getSessionListByUid(uid)).length, 0);
    });
    await check('Impersonation requires the teachers current password and only changes the selected learner account', async () => {
        const uid = await users.createInDomain(domainId, 'profile-impersonated@example.test', 'profile_impersonated', 'ImpersonatedOld123!');
        await admin.get(securityUrl).set('Accept', 'application/json');
        status(await admin.post(`/d/${domainId}/user/sudo`).send({ password: 'LocalTest123!' }), 302);
        status(await admin.get(`/d/${domainId}/account/${uid}`).set('Accept', 'application/json'), 200);
        const page = await admin.get(url).set('Accept', 'text/html');
        status(page, 200);
        assert(page.text.includes('老师当前密码'));
        const body = { current: 'ImpersonatedOld123!', password: 'ImpersonatedNew456!', verifyPassword: 'ImpersonatedNew456!' };
        denied(await admin.post(passwordUrl).set('Accept', 'application/json').send(body));
        const response = await admin.post(passwordUrl).set('Accept', 'application/json').send({ ...body, current: 'LocalTest123!' });
        status(response, 200);
        assert.equal(response.body.passwordChanged, true);
        await (await users.getById(domainId, uid)).checkPassword('ImpersonatedNew456!');
        await (await users.getById(domainId, adminId)).checkPassword('LocalTest123!');
        assert.equal((await tokens.getSessionListByUid(uid)).length, 0);
    });
    await check('Disabling a managed learner revokes remembered sessions, blocks sign-in across classrooms and preserves their records on recovery', async () => {
        const moderatorId = await users.create('status-admin@example.test', 'status_admin', 'LocalTest123!');
        await users.setSuperAdmin(moderatorId);
        const uid = await users.createInDomain(domainId, 'status-student@example.test', 'status_student', 'LocalTest123!');
        await domains.setUserInDomain(scratchId, uid, { join: true, role: 'default', nAccept: 3 });
        const manager = supertest.agent(httpServer);
        status(await manager.post('/login').send({ uname: 'status_admin', password: 'LocalTest123!' }), 302);
        const managePath = `/d/${domainId}/manage/users`;
        const origin = `http://127.0.0.1:${httpServer.address().port}`;
        const setStatus = (agent, target, state) => agent.post(managePath).set('Origin', origin).set('Accept', 'application/json')
            .send({ operation: 'set_account_status', uid: target, status: state });
        const privatePage = `/d/${scratchId}/home/profile`;
        const login = (agent, uname = 'status_student') => agent.post(`/d/${scratchId}/login`)
            .send({ uname, password: 'LocalTest123!', rememberme: true });
        const device = supertest.agent(httpServer);
        const initial = await login(device);
        status(initial, 302);
        const sid = initial.headers['set-cookie'].map((cookie) => /^sid=([^;]+)/.exec(cookie)?.[1]).find(Boolean);
        assert(sid);
        const savedLogin = () => supertest(httpServer).get(privatePage).set('Cookie', `sid=${sid}`);
        const assertSignedOut = (response) => {
            if (response.status === 302) assert.match(response.headers.location, /\/login\?redirect=/);
            else denied(response);
        };
        status(await savedLogin(), 200);
        denied(await setStatus(student, uid, 'disabled'));
        assert.match((await manager.get(`${managePath}?uid=${uid}`)).headers.location, /\/user\/sudo$/);
        status(await manager.post(`/d/${domainId}/user/sudo`).send({ password: 'LocalTest123!' }), 302);
        denied(await setStatus(manager, adminId, 'disabled'));
        denied(await setStatus(manager, uid, 'misspelled'));
        status(await savedLogin(), 200);
        const workspaces = require('../packages/hydrooj/src/model/workspace').default;
        const foreign = await workspaces.create('status-foreign-workspace', 'Other classroom', adminId);
        await domains.add('status-foreign-class', adminId, '隔离课堂', '', foreign._id);
        const foreignUid = await users.createInDomain('status-foreign-class', 'status-foreign@example.test', 'status_foreign', 'LocalTest123!');
        denied(await setStatus(manager, foreignUid, 'disabled'));
        const roleDomain = 'status-legacy-roles';
        const legacyDefault = PERM.PERM_DEFAULT | (1n << 1000n);
        await domains.add(roleDomain, moderatorId, '历史权限设置', '');
        const roleUid = await users.createInDomain(roleDomain, 'legacy-login@example.test', 'legacy_login', 'LocalTest123!');
        await domains.setUserInDomain(roleDomain, roleUid, { join: true, role: 'default' });
        const canManageRole = async () => {
            const response = await manager.get(managePath).query({ uid: roleUid }).set('Accept', 'application/json');
            status(response, 200);
            return response.body.canManageSelectedAccount;
        };
        await domains.setRoles(roleDomain, { default: legacyDefault, staff: PERM.PERM_ADMIN });
        assert.equal(await canManageRole(), true);
        status(await setStatus(manager, roleUid, 'disabled'), 200);
        status(await setStatus(manager, roleUid, 'active'), 200);
        for (const extra of [PERM.PERM_EDIT_DOMAIN, 1n << 1001n]) {
            await domains.setRoles(roleDomain, { default: legacyDefault | extra });
            assert.equal(await canManageRole(), false);
            denied(await setStatus(manager, roleUid, 'disabled'));
        }
        await domains.setRoles(roleDomain, { default: legacyDefault });
        await domains.setUserRole(roleDomain, roleUid, 'staff');
        assert.equal(await canManageRole(), false);
        denied(await setStatus(manager, roleUid, 'disabled'));
        const original = await users.coll.findOne({ _id: uid });
        const membership = await domains.collUser.findOne({ domainId: scratchId, uid });
        const chat = new WebSocket(`${origin.replace('http:', 'ws:')}/d/${domainId}/class-chat/conn`, {
            origin, headers: { Cookie: `sid=${sid}` },
        });
        try {
            for await (const [data] of on(chat, 'message', { signal: AbortSignal.timeout(8000) })) {
                if (data.toString() === 'ping') chat.send('pong');
                else if (JSON.parse(data.toString()).type === 'ready') break;
            }
            const [result, [closeCode]] = await Promise.all([
                setStatus(manager, uid, 'disabled'), once(chat, 'close', { signal: AbortSignal.timeout(6000) }),
            ]);
            status(result, 200);
            assert.equal(result.body.accountDisabled, true);
            assert.equal(closeCode, 4003, 'The already-open chat connection must be revoked');
        } finally {
            chat.terminate();
        }
        assertSignedOut(await savedLogin());
        assertSignedOut(await supertest(httpServer).get(privatePage).set('Authorization', `Bearer ${sid}`));
        const disabledLogin = await login(supertest.agent(httpServer));
        status(disabledLogin, 403);
        assert.match(disabledLogin.text, /AccountDisabledError|停用|disabled/i);
        denied(await login(supertest.agent(httpServer), 'status-student@example.test'));
        denied(await manager.post(`/d/${domainId}/account/${uid}`).set('Origin', origin).set('Accept', 'application/json'));
        status(await student.get(privatePage), 200);
        const restored = await setStatus(manager, uid, 'active');
        status(restored, 200);
        assert.equal(restored.body.accountDisabled, false);
        assertSignedOut(await savedLogin());
        // A request started before suspension may finish writing its older session after restoration.
        const [lateSid] = await tokens.add(tokens.TYPE_SESSION, 60, { uid, scope: '-1', accountSessionVersion: original.accountSessionVersion || 0 });
        assertSignedOut(await supertest(httpServer).get(privatePage).set('Cookie', `sid=${lateSid}`));
        status(await login(device), 302);
        status(await device.get(privatePage), 200);
        const actual = await users.coll.findOne({ _id: uid });
        for (const field of ['_id', 'priv', 'hash', 'salt']) assert.deepEqual(actual[field], original[field]);
        assert.deepEqual(await domains.collUser.findOne({ domainId: scratchId, uid }), membership);
    });
    console.log(`RESULT ${results.filter(Boolean).length}/${results.length} profile editor checks passed`);
    clearTimeout(timeout);
    if (process.env.PROFILE_TEST_SERVE === '1' && results.every(Boolean)) {
        await users.setById(studentId, { bio: '我喜欢编程，也喜欢探索新的世界。' });
        console.log(`SMOKE ${JSON.stringify({
            origin: `http://localhost:${port}`, student: 'profile_student', admin: 'profile_teacher', password: 'LocalTest123!',
            studentId, adminId, domainId, scratchId, editUrl: `http://localhost:${port}${url}`,
        })}`);
        return;
    }
    process.exit(results.every(Boolean) ? 0 : 1);
}
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().catch((error) => {
            console.error(error.stack);
            process.exit(1);
        });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
