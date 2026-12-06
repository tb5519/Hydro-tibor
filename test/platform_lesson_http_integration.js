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
    const { mediaUsage, mediaQuality, screenFallbacks } = require('../packages/hydrooj/src/model/lesson_media_usage');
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

    const traceDay = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const traceTime = i => new Date(+new Date(traceDay + 'T02:00:00Z') + i * 60000);
    const traceRange = { dateFrom: traceDay, dateTo: traceDay };
    const traceRoom = { ...await rooms.findOne({ _id: lesson }), title: '练习讲解', startAt: traceTime(0), endAt: traceTime(60) };
    const reason = { at: traceTime(40), uid: pupil, role: 'student', reason: 'quality',
        evidence: { trigger: 'audio-intermittent', lossPct: 18, jitterMs: 110, badMs: 8000, windowMs: 24000 },
        diagnostics: { at: traceTime(40),
            teacher: { at: traceTime(40), audioSendKbps: 39, cameraSendKbps: 217, cameraReliefKbps: 220, rttMs: 91, recentMinRttMs: 31, pathProtocol: 'udp',
                teacherScreen: { mode: 'detail', kbps: 1094 }, studentScreen: { mode: 'preview', kbps: 72 } },
            student: { at: traceTime(40), rttMs: 130, teacherScreen: { mode: 'detail', kbps: 980 } } } };
    await rooms.insertMany([{ ...traceRoom, _id: 'test-switched', avFallback: reason }, { ...traceRoom, _id: 'test-sampled' },
        { ...traceRoom, _id: 'screens-only' },
        { ...traceRoom, _id: 'old-client', avFallback: { at: traceTime(45), uid: teaching, role: 'teacher', reason: 'unspecified' } }]);
    await mediaQuality.insertMany(Array.from({ length: 21 }, (_, i) => ({ _id: 'q' + i,
        lessonId: 'test-switched', at: traceTime(i), uid: pupil, role: 'student', evidence: { trigger: 'sample', lossPct: i } })));
    await mediaQuality.insertOne({ _id: 'teacher-issue', lessonId: 'test-sampled', at: traceTime(4), uid: teaching, role: 'teacher',
        evidence: { trigger: 'sample', jitterMs: 88 }, diagnostics: { at: traceTime(4),
            teacher: { at: traceTime(4), audioSendKbps: 0, teacherScreen: { mode: 'off' }, studentScreen: { mode: 'off' } } } });
    await mediaUsage.insertMany([teaching, pupil].map(uid => ({ _id: 'verified-' + uid, lessonId: 'test-switched',
        uid, teacherUid: teaching, studentUid: pupil, startAt: traceTime(41), endAt: traceTime(44), trtcAv: true, trtcJoined: true,
        trtcCameraPixels: 0, trtcScreenPixels: 0 })));
    const screenEvent = { teacherUid: teaching, studentUid: pupil, uid: pupil, role: 'student', publisher: 'teacher',
        reason: 'video-loss', badMs: 12000, jitterMs: 170, lossPct: 24, captureWidth: 1920, captureHeight: 1080,
        width: 1280, height: 720, fps: 8, rttMs: 430, limitation: 'bandwidth' };
    await screenFallbacks.insertMany([
        { ...screenEvent, _id: 'screen-single', lessonId: 'test-switched', screenId: 'share-live', at: traceTime(39) },
        { ...screenEvent, _id: 'screen-teacher', lessonId: 'screens-only', screenId: 'teacher-share', at: traceTime(32) },
        { ...screenEvent, _id: 'screen-student', lessonId: 'screens-only', screenId: 'student-share', publisher: 'student',
            role: 'teacher', uid: teaching, at: traceTime(32), reason: 'connect-timeout',
            setup: { stage: 'checking-path', elapsedMs: 12005, localCandidates: 'mapped', remoteCandidates: 'host' } },
        { ...screenEvent, _id: 'screen-outside-day', lessonId: 'screens-only', screenId: 'later-share', at: traceTime(1500) },
    ]);
    const issues = pageDoc(status(await asOwner.get(target).query(traceRange), 200));
    assert.equal(issues.querySelectorAll('.pu-lesson').length, 4);
    assert.match(issues.querySelector('#pu-lesson-old-client').textContent, /切换腾讯 · 老师端 · 客户端未提供具体原因/);
    const switched = issues.querySelector('#pu-lesson-test-switched');
    assert.match(switched.textContent, /10:40:00 · 主音视频切换腾讯 · 老师 → 学员 · 声音反复卡顿/);
    const follow = async (container, label) => {
        const link = [...container.querySelectorAll('a')].find(a => a.textContent.trim() === label);
        assert.ok(link, label);
        return pageDoc(status(await asOwner.get(link.getAttribute('href').split('#')[0]), 200));
    };
    const detail = await follow(switched, '查看详情');
    assert.match(detail.querySelector('.pu-evidence').textContent, /最近 24 秒内异常 8 秒 · 丢包率峰值 18% · 抖动峰值 110 毫秒/);
    assert.match(detail.querySelector('.pu-evidence').textContent, /老师端、学员端已上报腾讯音视频通道/);
    assert.equal(detail.querySelectorAll('.pu-checkpoints li').length, 20);
    assert.match(detail.querySelector('.pu-checkpoints li').textContent, /主音视频切换腾讯/);
    const endpoints = detail.querySelector('.pu-endpoints');
    assert.deepEqual([...endpoints.querySelectorAll('dt')].map(n => n.textContent), ['老师端', '学员端']);
    assert.match(endpoints.textContent, /语音发送 39 kbps · 摄像头发送 217 kbps · 摄像头保护上限 220 kbps · 往返延迟 91 毫秒/);
    assert.match(endpoints.textContent, /发送老师屏幕（高清直连）1094 kbps · 接收学员屏幕（直连小窗）72 kbps/);
    assert.match(endpoints.textContent, /语音发送 未测得 · 往返延迟 130 毫秒/);
    assert.match(endpoints.textContent, /接收老师屏幕（高清直连）980 kbps/);
    assert.match(endpoints.textContent, /同一路径近一分钟最低 31 毫秒 · UDP/);
    assert.match(detail.querySelectorAll('.pu-checkpoints li')[1].textContent, /老师屏幕切换腾讯/);
    const next = await follow(detail, '下一页记录');
    assert.equal(next.querySelectorAll('.pu-checkpoints li').length, 3);
    assert.match([...next.querySelectorAll('.pu-checkpoints li')].at(-1).textContent, /老师 → 学员 · 丢包率峰值 0%/);
    const screenRow = issues.querySelector('#pu-lesson-screens-only');
    assert.match(screenRow.textContent, /老师屏幕 1 次 · 学员屏幕 1 次/);
    assert.doesNotMatch(screenRow.textContent, /主音视频切换腾讯|音视频直连质量异常/);
    const screenDetail = await follow(screenRow, '查看详情');
    const screenList = screenDetail.querySelector('#pu-lesson-screens-only .pu-checkpoints');
    assert.equal(screenList.children.length, 2);
    assert.match(screenList.textContent, /10:32:00老师屏幕切换腾讯 · 老师 → 学员 · 持续丢包影响屏幕画面 · 学员端上报 · 异常 12 秒 · 丢包率 24% · 抖动 170 毫秒/);
    assert.match(screenList.textContent, /发送端采集 1920×1080 · 发送端编码 1280×720 · 接收端解码 8 帧.秒 · 发送端往返延迟 430 毫秒 · 发送端报告编码受带宽限制/);
    assert.match(screenList.textContent, /双方已交换连接信息，正在检查网络路径 · 本端已发现映射地址 · 对端仅见本机候选地址/);
    assert.match(screenList.textContent, /10:32:00学员屏幕切换腾讯 · 学员 → 老师 · 屏幕直连建立超时 · 老师端上报/);
    const sampled = await follow(issues.querySelector('#pu-lesson-test-sampled'), '查看详情');
    assert.match(sampled.querySelector('.pu-checkpoints li').textContent, /学员 → 老师 · 抖动峰值 88 毫秒/);
    assert.match(sampled.querySelector('.pu-endpoints').textContent, /语音发送 0 kbps · 往返延迟 未测得/);
    assert.match(sampled.querySelector('.pu-endpoints').textContent, /双方未共享屏幕/);
    assert.match(sampled.querySelector('.pu-endpoints').textContent, /学员端\s*未收到同期采样/);
    assert.ok(!sampled.querySelector('#pu-lesson-test-sampled').textContent.includes('切换腾讯'));
    assert.equal(doc.querySelectorAll('.pu-lesson').length, 0);
    for (const other of [asAdmin, asTeacher, asPupil]) {
        const denial = status(await other.get(target).query({ ...traceRange, traceLesson: 'test-switched' }), 403);
        assert.ok(!denial.text.includes('声音反复卡顿') && !denial.text.includes('丢包率峰值 18%') && !denial.text.includes('老师屏幕切换腾讯'));
    }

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
    console.log('PASS genuine owner login, final sidebar link, route visibility for admin/teacher/pupil, history, media channels, resource weighting, filtered usage, directional diagnostics, switch evidence and checkpoint pagination');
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
