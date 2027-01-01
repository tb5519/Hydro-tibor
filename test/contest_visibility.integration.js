/* eslint-disable no-await-in-loop -- Ordered HTTP checks share isolated accounts and contest fixtures. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const supertest = require('supertest');

process.env.CI = 'true';
process.env.NODE_APP_INSTANCE = '0';
process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache/mongodb-binaries');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-contest-visibility-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.argv.push('--port', process.env.CONTEST_VISIBILITY_PORT || '18946', '--host', '127.0.0.1');
const timeout = setTimeout(() => {
    console.error('Contest visibility integration timed out');
    process.exit(2);
}, 120000);

const status = (res, expected, description) => assert.equal(res.status, expected, `${description}: ${res.text?.slice(0, 500)}`);
async function run() {
    const {
        ContestModel: contests, DomainModel: domains, ProblemModel: problems, UserModel: users, PERM, httpServer,
    } = require('hydrooj');
    const source = 'weekly-visibility-source';
    const entry = 'weekly-visibility-entry';
    const password = 'LocalTest123!';
    const create = (name) => users.create(`${name}@example.test`, name, password);
    const teacherId = await create('weekly_teacher');
    const entryTeacherId = await create('weekly_entry_teacher');
    const studentId = await create('weekly_student');
    const sourceStudentId = await create('weekly_source_student');
    await domains.add(source, teacherId, 'Contest source', '');
    await domains.add(entry, entryTeacherId, 'Entry classroom', '');
    const studentPerm = PERM.PERM_VIEW | PERM.PERM_VIEW_PROBLEM | PERM.PERM_VIEW_CONTEST
        | PERM.PERM_ATTEND_CONTEST | PERM.PERM_VIEW_CONTEST_SCOREBOARD | PERM.PERM_VIEW_HOMEWORK;
    await domains.addRole(source, 'student', studentPerm);
    await domains.addRole(entry, 'student', studentPerm);
    await domains.setUserRole(source, sourceStudentId, 'student', true);
    await domains.setUserRole(entry, studentId, 'student', true);

    async function login(uname) {
        const agent = supertest.agent(httpServer);
        status(await agent.post('/login').send({ uname, password }), 302, `login as ${uname}`);
        return agent;
    }
    const teacher = await login('weekly_teacher');
    const entryTeacher = await login('weekly_entry_teacher');
    const student = await login('weekly_student');
    const sourceStudent = await login('weekly_source_student');

    const beginAt = new Date(Date.now() + 3600_000);
    const endAt = new Date(Date.now() + 3 * 3600_000);
    const weeklyTitle = '周赛（12月7日-12月13日）';
    const ordinaryTitle = '期末练习赛';
    const activeTitle = '编程挑战（已开始的测试场次）';
    const pid = await problems.add(source, 'W1', 'Contest fixture question', 'Print 1', teacherId, []);
    const weekly = await contests.add(source, weeklyTitle, '', teacherId, 'ioi', beginAt, endAt, [pid], false,
        { allDomains: true, pinned: true, duration: 2 });
    const ordinary = await contests.add(source, ordinaryTitle, '', teacherId, 'acm', beginAt, endAt, [pid], false,
        { allDomains: true });
    const scheduled = [{ id: weekly, title: weeklyTitle }, { id: ordinary, title: ordinaryTitle }];
    await contests.add(source, activeTitle, '', teacherId, 'ioi', new Date(Date.now() - 3600_000), endAt, [], false,
        { allDomains: true, pinned: true });
    // A previously opened or imported attendance entry must not reveal a rescheduled contest.
    await contests.setStatus(source, weekly, studentId, { attend: 1, entryDomainId: entry });
    await contests.setStatus(source, weekly, sourceStudentId, { attend: 1 });

    const get = (agent, domainId, route, accept = 'text/html') => agent.get(`/d/${domainId}${route}`).set('Accept', accept);
    async function checkContestCard(agent, visible) {
        const items = ['contest', 'homework'].map((type) => ({ type, id: String(ordinary), domainId: source }));
        const response = await agent.post(`/d/${source}/media`).set('Accept', 'application/json').send({ items });
        status(response, 200, 'contest link preview');
        const [contest, homework] = response.body;
        if (visible) assert(contest.includes(ordinaryTitle), 'visible contest title is rendered in its preview');
        else assert.equal(contest, '', 'future contest link has no preview for a learner');
        assert.equal(homework, '', 'an ordinary contest cannot be previewed as homework');
    }

    async function checkPortal(agent, domainId, scheduledVisible) {
        const [homepage, list, ...searches] = await Promise.all([
            get(agent, domainId, '/'),
            get(agent, domainId, '/contest', 'application/json'),
            ...scheduled.map(({ title }) => get(agent, domainId, `/contest?q=${encodeURIComponent(title)}`, 'application/json')),
        ]);
        status(homepage, 200, `homepage for ${domainId}`);
        status(list, 200, `contest list for ${domainId}`);
        for (const [index, { id, title }] of scheduled.entries()) {
            const search = searches[index];
            status(search, 200, `contest search for ${domainId}`);
            assert.equal(homepage.text.includes(title), scheduledVisible, `home title visibility for ${title}`);
            assert.equal(homepage.text.includes(String(id)), scheduledVisible, `home link visibility for ${title}`);
            assert.equal(list.body.tdocs.some((contest) => contest.docId === String(id)), scheduledVisible);
            assert.equal(search.body.tdocs.some((contest) => contest.docId === String(id)), scheduledVisible);
        }
        const pinned = scheduledVisible ? weeklyTitle : activeTitle;
        assert.equal(/<h2 class="ui-pinned-contest__title">([^<]+)<\/h2>/.exec(homepage.text)?.[1], pinned);
        assert.equal(list.body.attendedTdocs.some((contest) => contest.docId === String(weekly)),
            scheduledVisible && (agent === student || agent === sourceStudent));
        assert(list.body.tdocs.some((contest) => contest.title === activeTitle), 'active contest remains listed');
    }

    await checkPortal(sourceStudent, source, false);
    await checkPortal(student, entry, false);
    await checkPortal(entryTeacher, entry, false);
    await checkPortal(teacher, source, true);
    await checkContestCard(sourceStudent, false);
    await checkContestCard(teacher, true);
    const homeworkTitle = '我的作业（个人主页过滤测试）';
    const homework = await contests.add(source, homeworkTitle, '', teacherId, 'homework',
        new Date(Date.now() - 3600_000), endAt, [pid], false);
    await contests.setStatus(source, homework, sourceStudentId, { attend: 1 });
    const profile = await get(sourceStudent, source, `/user/${sourceStudentId}`, 'application/json');
    status(profile, 200, 'student profile');
    assert(!profile.body.tdocs.some((contest) => contest.docId === String(weekly)), 'old participation is hidden in profile');
    assert.deepEqual(profile.body.tdocs, [], 'homework alone does not populate recent activities');
    const emptyProfile = await get(sourceStudent, source, `/user/${sourceStudentId}`);
    status(emptyProfile, 200, 'profile without visible contests');
    assert(emptyProfile.text.includes('暂无参赛记录。'));
    assert(!emptyProfile.text.includes(homeworkTitle));
    assert(!emptyProfile.text.includes('contest-type--homework'));
    const teacherView = await get(teacher, source, `/user/${sourceStudentId}`, 'application/json');
    status(teacherView, 200, 'teacher viewing a student profile');
    assert.deepEqual(teacherView.body.tdocs.map((contest) => contest.docId), [String(weekly)]);
    console.log('PASS Both future contests are hidden from student home, history, list and search; source teacher retains access');

    for (const [agent, domainId] of [[student, entry], [sourceStudent, source], [entryTeacher, entry]]) {
        for (const { id, title } of scheduled) {
            for (const suffix of ['', '/problems', '/scoreboard', '/scoreboard/html']) {
                const response = await get(agent, domainId, `/contest/${id}${suffix}`, 'application/json');
                status(response, 404, `blocked early access to ${title} in ${domainId}${suffix}`);
                assert(!response.text.includes(title));
            }
            status(await get(agent, domainId, `/p/${pid}?tid=${id}`, 'application/json'), 404, 'contest-scoped question');
        }
    }
    for (const { id } of scheduled) {
        const earlyJoin = await entryTeacher.post(`/d/${entry}/contest/${id}`)
            .set('Accept', 'application/json').send({ operation: 'attend' });
        status(earlyJoin, 404, 'entry-only manager cannot register through the saved link before opening');
        assert(!(await contests.getStatus(source, id, entryTeacherId))?.attend);
        status(await get(teacher, source, `/contest/${id}`), 200, 'teacher preview');
        status(await get(teacher, source, `/contest/${id}/edit`), 200, 'teacher editing');
    }
    console.log('PASS Direct contest, problems, score and registration links enforce the same rule');

    const reachedStart = new Date();
    await Promise.all(scheduled.map(({ id }) => contests.edit(source, id, { beginAt: reachedStart })));
    await checkPortal(sourceStudent, source, true);
    await checkPortal(student, entry, true);
    await checkContestCard(sourceStudent, true);
    for (const { id } of scheduled) {
        status(await get(student, entry, `/contest/${id}`), 200, 'contest opens to the same student session');
    }
    const openProfile = await get(sourceStudent, source, `/user/${sourceStudentId}`, 'application/json');
    status(openProfile, 200, 'student profile after opening');
    assert.deepEqual(openProfile.body.tdocs.map((contest) => contest.docId), [String(weekly)]);
    await contests.setStatus(source, ordinary, sourceStudentId, { attend: 1 });
    const mixedProfile = await get(sourceStudent, source, `/user/${sourceStudentId}`);
    status(mixedProfile, 200, 'profile with contest and homework participation');
    assert(mixedProfile.text.includes(weeklyTitle) && mixedProfile.text.includes(`/contest/${weekly}`));
    assert(mixedProfile.text.includes(ordinaryTitle) && mixedProfile.text.includes(`/contest/${ordinary}`));
    assert(mixedProfile.text.indexOf(ordinaryTitle) < mixedProfile.text.indexOf(weeklyTitle), 'newer contests remain first');
    assert(!mixedProfile.text.includes(homeworkTitle));
    assert.equal((await contests.getStatus(source, homework, sourceStudentId)).attend, 1);
    console.log('PASS Profile recent activities show contests only and preserve homework participation');
    console.log('PASS Both contests become accessible at their scheduled start, including through a shared classroom');
    clearTimeout(timeout);
    process.exit(0);
}

let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().catch((error) => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
