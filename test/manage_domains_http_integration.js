/* Run with node -r @hydrooj/register test/manage_domains_http_integration.js. */
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { PNG } = require('pngjs');
const request = require('supertest');

process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache', 'mongodb-binaries');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-manage-domains-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
Object.assign(process.env, { CI: 'true', NODE_APP_INSTANCE: '0' });
process.argv.push('--port', process.env.MANAGE_DOMAINS_TEST_PORT || '19483', '--host', '127.0.0.1');

async function run() {
    const { UserModel: users, DomainModel: domains, PERM, PRIV, httpServer } = require('hydrooj');
    const workspace = require('../packages/hydrooj/src/model/workspace').default;
    const settings = require('../packages/hydrooj/src/model/system').default;
    const password = randomBytes(24).toString('base64url');
    const createUser = (name, uid) => users.create(name + '@test.invalid', name, password, uid);
    const owner = await createUser('domain_owner', 2);
    const teacher = await createUser('domain_teacher');
    const pupil = await createUser('domain_pupil');
    const peer = await createUser('domain_peer');
    await users.setSuperAdmin(owner);
    await settings.set('workspace.enabled', true);
    await settings.set('workspace.platformAdminUids', [owner]);
    await workspace.create('school-a', '甲工作区', teacher);
    await workspace.create('school-b', '乙工作区', peer);
    await workspace.create('school-c', '丙工作区', peer);
    await domains.add('class-main', teacher, '主要教学课堂', '', 'school-a');
    await domains.add('class-neighbor', peer, '同工作区其他老师的课堂', '', 'school-a');
    await domains.add('class-edit', peer, '获授权的课堂', '', 'school-b');
    await domains.add('class-created', teacher, '旧课堂没有成员行', '', 'school-b');
    await domains.coll.updateOne({ _id: 'class-created' }, { $unset: { createdBy: '' } });
    await domains.collUser.deleteOne({ domainId: 'class-created', uid: teacher });
    await domains.add('class-visit', peer, '旁听课堂', '', 'school-c');
    await domains.addRole('class-edit', 'editor', PERM.PERM_VIEW | PERM.PERM_EDIT_DOMAIN);
    await domains.setUserRole('class-edit', teacher, 'editor', true);
    await workspace.addStudent('school-c', teacher, peer);
    await domains.setUserRole('class-visit', teacher, 'default', true);
    await workspace.addStudent('school-c', pupil, peer);
    await domains.setUserRole('class-visit', pupil, 'default', true);
    await users.setById(teacher, { defaultDomain: 'class-visit' });

    function status(result, expected) {
        assert.equal(result.status, expected, [result.request.method, result.request.url,
            result.status, result.headers.location || result.body?.error?.message].join(' '));
        return result;
    }
    async function login(uname) {
        const agent = request.agent(httpServer);
        status(await agent.post('/login').send({ uname, password }), 302);
        return agent;
    }
    const html = async (agent, url) => new JSDOM(status(await agent.get(url), 200).text).window.document;
    const post = (agent, url) => agent.post(url).set('Host', '127.0.0.1').set('Origin', 'http://127.0.0.1').set('Accept', 'application/json');
    const [asOwner, asTeacher, asPupil] = await Promise.all([login('domain_owner'), login('domain_teacher'), login('domain_pupil')]);
    const teachingHome = '/d/class-visit/';
    const panel = teachingHome + 'manage/domains';
    const roster = doc => Array.from(doc.querySelectorAll('[data-domain-link]'), link => link.dataset.domainId).sort();
    const topLink = doc => doc.querySelector('a.nav__item[href="' + panel + '"]');
    const assertTeachingDomain = doc => {
        assert.equal(doc.querySelector('.nav__logo').getAttribute('href'), teachingHome);
        assert.match(doc.querySelector('.dw-teaching-domain').textContent, /旁听课堂/);
        const switcher = doc.querySelector('.domain-switcher__trigger');
        if (switcher) assert.match(switcher.getAttribute('aria-label'), /旁听课堂/);
    };
    const homepage = await html(asTeacher, teachingHome);
    assert.ok(topLink(homepage), 'The teacher can open the panel when visiting a classroom as a learner');
    assert.equal(topLink(await html(asPupil, teachingHome)), null);
    const teacherPanel = await html(asTeacher, topLink(homepage).getAttribute('href'));
    assertTeachingDomain(teacherPanel);
    assert.deepEqual(roster(teacherPanel), ['class-created', 'class-edit', 'class-main']);
    const ownedUrl = teacherPanel.querySelector('[data-domain-id="class-created"]').getAttribute('href');
    const owned = await html(asTeacher, ownedUrl);
    assert.equal(owned.querySelector('.dw-more'), null);
    const ownedForm = owned.querySelector('[data-domain-form]');
    const ownedFields = Object.fromEntries(new owned.defaultView.FormData(ownedForm));
    ownedFields.name = '旧课堂仍归创建者管理';
    assert.equal(status(await post(asTeacher, ownedForm.getAttribute('action')).type('form').send(ownedFields), 200).body.success, true);
    assert.equal((await domains.coll.findOne({ _id: 'class-created' })).name, ownedFields.name);
    assert.equal(await domains.collUser.countDocuments({ domainId: 'class-created', uid: teacher }), 0);
    assert.ok(teacherPanel.querySelector('#menu-item-manage_domains'));
    const ownerPanel = await html(asOwner, panel);
    assert.deepEqual(roster(ownerPanel), (await domains.coll.distinct('_id')).sort(), 'The platform owner sees every real domain');
    const link = teacherPanel.querySelector('[data-domain-id="class-edit"]').getAttribute('href');
    assert.equal(link, panel + '?targetDomain=class-edit');
    const editor = await html(asTeacher, link);
    assertTeachingDomain(editor);
    assert.equal(editor.querySelector('[data-domain-link][aria-current="true"]').dataset.domainId, 'class-edit');
    const form = editor.querySelector('[data-domain-form]');
    const formUrl = form.getAttribute('action');
    const avatarUrl = editor.querySelector('[data-domain-settings-editor]').dataset.avatarUrl;
    const fields = Object.fromEntries(new editor.defaultView.FormData(form));
    fields.name = '调整后的授权课堂';
    fields.title = '跨域测试海报';
    fields.bulletin = '仅更新目标域';
    const untouched = () => domains.coll.findOne({ _id: 'class-visit' });
    const original = await untouched();
    const roleBefore = await domains.collUser.findOne({ domainId: 'class-visit', uid: teacher });
    const saved = status(await post(asTeacher, formUrl).type('form').send(fields), 200);
    assert.equal(saved.body.success, true);
    const png = new PNG({ width: 64, height: 64 });
    png.data.fill(184);
    const image = PNG.sync.write(png);
    const upload = (client, url, operation) => post(client, url).field('operation', operation)
        .attach('file', image, { filename: 'domain-test.png', contentType: 'image/png' });
    const avatar = status(await upload(asTeacher, avatarUrl, 'upload_avatar'), 200);
    const poster = status(await upload(asTeacher, formUrl, 'upload'), 200);
    assert.ok(avatar.body.avatarUrl);
    assert.ok(poster.body.config.image);
    const after = await html(asTeacher, link);
    assert.equal(after.querySelector('[name=name]').value, fields.name);
    assert.equal(after.querySelector('[name=bulletin]').value, fields.bulletin);
    assert.equal(after.querySelector('[data-domain-avatar]').getAttribute('src'), avatar.body.avatarUrl);
    assert.equal(after.querySelector('[data-poster-image]').getAttribute('src'), poster.body.config.image);
    assertTeachingDomain(after);
    assert.deepEqual(await untouched(), original);
    assert.equal((await users.coll.findOne({ _id: teacher })).defaultDomain, 'class-visit');
    assert.deepEqual(await domains.collUser.findOne({ domainId: 'class-visit', uid: teacher }), roleBefore);

    const forbidden = async (operation) => {
        const r = await operation;
        assert.ok([403, 404].includes(r.status), `${r.request.method} ${r.request.url} returned ${r.status}`);
    };
    const deniedTarget = panel + '?targetDomain=class-visit';
    await forbidden(asTeacher.get(deniedTarget));
    await forbidden(post(asTeacher, panel + '?targetDomain=class-neighbor').type('form').send(fields));
    await forbidden(post(asTeacher, deniedTarget).type('form').send(fields));
    await forbidden(upload(asTeacher, deniedTarget, 'upload_avatar'));
    await forbidden(upload(asPupil, formUrl, 'upload'));
    await forbidden(asPupil.get(link));
    assert.deepEqual(await untouched(), original);
    await domains.setUserRole('class-edit', teacher, 'default', true);
    await forbidden(post(asTeacher, formUrl).type('form').send(fields));
    assert.deepEqual(roster(await html(asTeacher, panel)), ['class-created', 'class-main']);
    await workspace.create('school-new', '新老师工作区', peer);
    const visitor = await users.getById('system', 0);
    await users.setPriv(0, visitor.priv | PRIV.PRIV_REGISTER_USER);
    await settings.set('smtp.verify', false);
    const newcomer = request.agent(httpServer);
    const register = status(await newcomer.post('/register').send({ mail: 'newteacher@example.test' }), 302);
    assert.match(register.headers.location, /^\/register\//);
    status(await newcomer.post(register.headers.location).send({ uname: 'newteacher', password, verifyPassword: password }), 302);
    const newTeacher = await users.getByUname('system', 'newteacher');
    const asPeer = await login('domain_peer');
    const workspaceUrl = '/workspace/school-new';
    status(await asPeer.post(workspaceUrl + '/members').send({ operation: 'add_member', account: 'newteacher', role: 'teacher' }), 302);
    const workspacePage = await html(newcomer, workspaceUrl);
    const createForm = workspacePage.querySelector('input[name=operation][value=create_domain]')?.form;
    assert.ok(createForm, 'Newly registered teachers have access to the workspace creation form');
    for (const domainType of ['oj', 'scratch']) {
        const domainCode = 'new' + domainType;
        const result = await newcomer.post(createForm.getAttribute('action') || workspaceUrl)
            .send({ operation: 'create_domain', domainType, domainCode, name: '新课堂 ' + domainType });
        status(result, 302);
        const created = await domains.get(domainCode);
        assert.ok(created);
        assert.equal(created.createdBy, newTeacher._id, 'Created domain records the actual teacher');
        assert.equal(created.owner, newTeacher._id);
    }
    status(await asPeer.post(workspaceUrl).send({
        operation: 'create_domain', domainType: 'oj', domainCode: 'peerclass', name: '另一位老师的课堂',
    }), 302);
    const newPanel = '/d/newoj/manage/domains';
    assert.equal((await html(newcomer, newPanel)).querySelector('.dw-more')?.getAttribute('href'), '/d/newoj/domain/dashboard');
    await forbidden(newcomer.get(newPanel + '?targetDomain=peerclass'));
    const peerTools = '/d/peerclass/domain/';
    const ownTools = '/d/newoj/domain/';
    for (const route of ['dashboard', 'edit', 'ranking-setting', 'home-poster', 'navigation', 'user', 'permission', 'role']) {
        await forbidden(newcomer.get(peerTools + route));
        status(await newcomer.get(ownTools + route), 200);
    }
    const peerBefore = await domains.coll.findOne({ _id: 'peerclass' });
    const peerMember = { domainId: 'peerclass', uid: newTeacher._id };
    const assigned = await domains.collUser.findOne(peerMember);
    assert.equal(assigned.roleSource, 'workspace');
    await forbidden(post(newcomer, peerTools + 'ranking-setting').type('form').send({ mode: 'all' }));
    await forbidden(upload(newcomer, peerTools + 'home-poster', 'upload'));
    await forbidden(post(newcomer, peerTools + 'avatar').attach('file', image, { filename: 'domain.png', contentType: 'image/png' }));
    await forbidden(post(newcomer, peerTools + 'user').type('form').send({
        operation: 'set_users', uids: [newTeacher._id], role: 'default', join: false,
    }));
    assert.deepEqual(await domains.collUser.findOne(peerMember), assigned);
    assert.deepEqual(await domains.coll.findOne({ _id: 'peerclass' }), peerBefore);
    for (const domainType of ['oj', 'scratch']) {
        const ddoc = await html(newcomer, newPanel + '?targetDomain=new' + domainType);
        assert.deepEqual(Array.from(ddoc.querySelectorAll('[data-domain-link]'), link => link.dataset.domainId).sort(), ['newoj', 'newscratch']);
        const form = ddoc.querySelector('[data-domain-form]');
        const fields = Object.fromEntries(new ddoc.defaultView.FormData(form));
        fields.bulletin = '新老师在控制面板管理 ' + domainType;
        assert.equal(status(await post(newcomer, form.getAttribute('action')).type('form').send(fields), 200).body.success, true);
        assert.equal((await domains.coll.findOne({ _id: 'new' + domainType })).bulletin, fields.bulletin);
    }
    await domains.addRole('peerclass', 'editor', PERM.PERM_VIEW | PERM.PERM_EDIT_DOMAIN);
    status(await asPeer.post(peerTools + 'user').send({
        operation: 'set_users', uids: [newTeacher._id], role: 'editor', join: false,
    }), 302);
    assert.equal((await domains.collUser.findOne(peerMember)).roleSource, 'domain');
    status(await newcomer.get(newPanel + '?targetDomain=peerclass'), 200);
    status(await newcomer.get(peerTools + 'edit'), 200);
    console.log('PASS platform owner sees all domains; cross-workspace teacher can enter from a learner-only classroom, '
        + 'edit/upload only to an authorized domain and retain the teaching domain; pure learners and revoked roles are denied.');
    console.log('PASS new teacher registers, joins as a workspace teacher, creates OJ and Scratch domains through the workspace form, '
        + 'edits both through the control panel, and cannot manage another creator’s domain through the workspace-synced role.');
    console.log('PASS legacy domain settings, poster/avatar uploads, and member/role tools enforce the same ownership and grants.');
}

const timer = setTimeout(() => { console.error('Manage domains integration timed out'); process.exit(1); }, 120000);
let started = false;
process.send = message => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => { clearTimeout(timer); process.exit(0); }, error => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
