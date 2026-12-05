/* Local Hydro, MongoDB and HTTP sessions. Run with node test/platform_lesson_http_integration.js. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { JSDOM } = require('jsdom');
const request = require('supertest');

process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache', 'mongodb-binaries');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-platform-usage-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro', 'addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
Object.assign(process.env, { CI: 'true', NODE_APP_INSTANCE: '0' });
for (const key of ['TENCENTCLOUD_SECRET_ID', 'TENCENTCLOUD_SECRET_KEY', 'TENCENTCLOUD_SESSION_TOKEN', 'TRTC_SDK_APP_ID']) {
    delete process.env[key];
}
process.argv.push('--port', process.env.PLATFORM_USAGE_TEST_PORT || '19471', '--host', '127.0.0.1');

async function check() {
    const { UserModel: users, DomainModel: domains, httpServer } = require('hydrooj');
    const workspace = require('../packages/hydrooj/src/model/workspace').default;
    const system = require('../packages/hydrooj/src/model/system').default;
    const { classes } = require('../packages/hydrooj/src/model/class_time');
    const { rooms } = require('../packages/hydrooj/src/model/lesson');
    const { mediaUsage } = require('../packages/hydrooj/src/model/lesson_media_usage');
    await system.set('workspace.enabled', true);
    const password = randomBytes(24).toString('base64url');
    const account = (name, uid) => users.create(name + '@test.invalid', name, password, uid);
    const owner = await account('platform_owner', 2);
    const admin = await account('platform_other_admin');
    const teaching = await account('platform_teacher');
    const idle = await account('platform_idle_teacher');
    const former = await account('platform_former_teacher');
    await users.setSuperAdmin(owner);
    await users.setSuperAdmin(admin);
    await users.setById(admin, { displayName: '唐老师' });
    await system.set('workspace.platformAdminUids', [owner, admin]);
    await workspace.create('usage-school', '用量测试', teaching);
    await domains.add('usage-a', teaching, '用量测试域', '', 'usage-school');
    await domains.setJoin('usage-a', owner, true);
    // Exercise the owner-only usage link from a panel this second administrator may actually open.
    await domains.setUserRole('usage-a', admin, 'root', true);
    await users.setById(owner, { defaultDomain: 'usage-a' });
    await workspace.addMember('usage-school', idle, 'teacher');
    const pupil = await users.createInDomain('usage-a', 'usage-pupil@test.invalid', 'platform_pupil', password);
    await workspace.addStudent('usage-school', pupil, teaching);

    const instant = minutes => new Date(Date.UTC(2024, 0, 12, 2, minutes));
    const lesson = 'http-metered-lesson';
    const historical = 'http-unmetered-lesson';
    const base = { domainId: 'usage-a', workspaceId: 'usage-school', uid: pupil, day: '2024-01-12', source: 'lesson' };
    await rooms.insertOne({ _id: lesson, domainId: 'usage-a', workspaceId: 'usage-school', teacherUid: teaching, studentUid: pupil,
        participantUids: [teaching, pupil], teacherName: 'platform_teacher', studentName: 'platform_pupil', status: 'ended',
        mediaProvider: 'trtc', startAt: instant(0), endAt: instant(60) });
    await classes.insertMany([
        { ...base, _id: lesson, lessonId: lesson, externalId: lesson, teacherUid: teaching, startAt: instant(0), endAt: instant(60) },
        { ...base, _id: historical, lessonId: historical, externalId: historical, teacherUid: former, startAt: instant(80), endAt: instant(90) },
    ]);
    for (const uid of [teaching, pupil]) {
        const peer = { lessonId: lesson, domainId: 'usage-a', workspaceId: 'usage-school', teacherUid: teaching, studentUid: pupil,
            uid, connectionId: 'fixture-' + uid, legacyAv: false };
        await mediaUsage.insertMany([
            { ...peer, _id: 'direct-' + uid, startAt: instant(0), endAt: instant(40), directAv: true, trtcAv: false,
                trtcScreen: uid === teaching, trtcJoined: uid === teaching, trtcCameraPixels: 0, trtcScreenPixels: uid === teaching ? 1280 * 720 : 0 },
            { ...peer, _id: 'cloud-' + uid, startAt: instant(40), endAt: instant(55), directAv: false, trtcAv: true,
                trtcScreen: false, trtcJoined: true, trtcCameraPixels: 0, trtcScreenPixels: 0 },
        ]);
    }

    const panel = '/d/usage-a/manage/domains';
    const target = '/d/usage-a/manage/platform/usage';
    const range = { dateFrom: '2024-01-12', dateTo: '2024-01-12' };
    const status = (response, code) => {
        assert.equal(response.status, code, response.status + ' ' + (response.headers.location || response.text.replace(/<[^>]*>/g, ' ').slice(0, 260)));
        return response;
    };
    async function login(uname, expectedLanding) {
        const agent = request.agent(httpServer);
        const result = status(await agent.post('/login').send({ uname, password }), 302);
        if (expectedLanding) assert.equal(result.headers.location, expectedLanding);
        return agent;
    }
    const asOwner = await login('platform_owner', '/d/usage-a/');
    const asAdmin = await login('platform_other_admin', '/platform');
    const asTeacher = await login('platform_teacher');
    const asPupil = await login('platform_pupil');
    const pageDoc = r => new JSDOM(r.text).window.document;
    const menuKey = 'menu-item-manage_platform_usage';
    const menuIds = doc => [...doc.querySelectorAll('.section.side [id^="menu-item-"]')].map(node => node.id);
    const overview = pageDoc(status(await asOwner.get(panel), 200));
    assert.equal(menuIds(overview).at(-1), menuKey);
    const platformNav = '.nav__list--main a[href$="/platform"]';
    assert.equal(overview.querySelector(platformNav), null);
    assert.ok(pageDoc(status(await asAdmin.get(panel), 200)).querySelector(platformNav));
    const ownerLink = overview.getElementById(menuKey).querySelector('a').getAttribute('href');
    assert.equal(ownerLink, target);
    const response = status(await asOwner.get(ownerLink).query(range), 200);
    assert.match(response.headers['cache-control'], /no-store/);
    const doc = pageDoc(response);
    assert.equal(menuIds(doc).at(-1), menuKey);
    const workspaceLink = doc.querySelector('.pu-heading a');
    assert.equal(workspaceLink.textContent.trim(), '工作区管理');
    status(await asOwner.get(workspaceLink.getAttribute('href')), 200);
    const tableRows = [...doc.querySelectorAll('.pu-report tbody tr')];
    const rowFor = uid => tableRows.find(row => row.querySelector('.pu-id').textContent === 'UID ' + uid);
    const cells = (uid) => [...rowFor(uid).querySelectorAll('td')].map(td => td.textContent.trim().replace(/\s+/g, ''));
    assert.deepEqual(cells(teaching), ['1', '60', '40', '15', '5', '190部分可估', '待核对']);
    assert.deepEqual(cells(former), ['1', '10', '未记录', '未记录', '10', '未记录', '待核对']);
    assert.deepEqual(cells(idle), ['0', '0', '0', '0', '0', '0', '0']);
    assert.equal(rowFor(pupil), undefined);

    for (const agent of [asAdmin, asTeacher]) {
        assert.ok(!menuIds(pageDoc(status(await agent.get(panel), 200))).includes(menuKey));
    }
    for (const agent of [asAdmin, asTeacher, asPupil]) {
        const denied = status(await agent.get(target).query(range), 403);
        assert.ok(!denied.text.includes('pu-report'));
    }
    const anonymous = status(await request(httpServer).get(target).query(range), 302);
    assert.match(anonymous.headers.location, /\/login\?redirect=/);
    const earlier = pageDoc(status(await asOwner.get(target).query({ dateFrom: '2024-01-11', dateTo: '2024-01-11' }), 200));
    assert.ok(![...earlier.querySelectorAll('.pu-id')].some(item => item.textContent === 'UID ' + former));
    assert.equal(earlier.querySelector('input[name=dateFrom]').value, '2024-01-11');
    console.log('PASS genuine owner login, final sidebar link, route visibility for admin/teacher/pupil, history, media channels, resource weighting, zero and filtered usage');
}

const timer = setTimeout(() => { console.error('Platform usage HTTP test timed out'); process.exit(1); }, 120000);
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        check().then(() => { clearTimeout(timer); process.exit(0); }, error => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
