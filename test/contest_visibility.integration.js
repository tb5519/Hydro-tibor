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
        | PERM.PERM_ATTEND_CONTEST | PERM.PERM_VIEW_CONTEST_SCOREBOARD;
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
    const ordinaryTitle = '未来普通练习赛';
    const activeTitle = '周赛（已开始的测试场次）';
    const spacedTitle = '\u3000周赛（标题前有全角空格）';
    const pid = await problems.add(source, 'W1', 'Weekly fixture question', 'Print 1', teacherId, []);
    const weekly = await contests.add(source, weeklyTitle, '', teacherId, 'ioi', beginAt, endAt, [pid], false,
        { allDomains: true, pinned: true, duration: 2 });
    const spacedWeekly = await contests.add(source, spacedTitle, '', teacherId, 'ioi', beginAt, endAt, [], false, { allDomains: true });
    const ordinary = await contests.add(source, ordinaryTitle, '', teacherId, 'ioi', beginAt, endAt, [], false,
        { allDomains: true });
    await contests.add(source, activeTitle, '', teacherId, 'ioi', new Date(Date.now() - 3600_000), endAt, [], false,
        { allDomains: true, pinned: true });
    // A previously opened or imported attendance entry must not reveal a rescheduled contest.
    await contests.setStatus(source, weekly, studentId, { attend: 1, entryDomainId: entry });
    await contests.setStatus(source, weekly, sourceStudentId, { attend: 1 });

    const get = (agent, domainId, route, accept = 'text/html') => agent.get(`/d/${domainId}${route}`).set('Accept', accept);
    async function checkPortal(agent, domainId, weeklyVisible) {
        const [homepage, list, search] = await Promise.all([
            get(agent, domainId, '/'),
            get(agent, domainId, '/contest', 'application/json'),
            get(agent, domainId, `/contest?q=${encodeURIComponent(weeklyTitle)}`, 'application/json'),
        ]);
        status(homepage, 200, `homepage for ${domainId}`);
        status(list, 200, `contest list for ${domainId}`);
        status(search, 200, `contest search for ${domainId}`);
        assert.equal(homepage.text.includes(weeklyTitle), weeklyVisible, 'home title visibility');
        assert.equal(homepage.text.includes(String(weekly)), weeklyVisible, 'home contest link visibility');
        const pinned = weeklyVisible ? weeklyTitle : activeTitle;
        assert.equal(/<h2 class="ui-pinned-contest__title">([^<]+)<\/h2>/.exec(homepage.text)?.[1], pinned);
        assert.equal(list.body.tdocs.some((contest) => contest.docId === String(weekly)), weeklyVisible);
        assert.equal(search.body.tdocs.some((contest) => contest.docId === String(weekly)), weeklyVisible);
        assert.equal(list.body.attendedTdocs.some((contest) => contest.docId === String(weekly)),
            weeklyVisible && (agent === student || agent === sourceStudent));
        assert.equal(list.body.tdocs.some((contest) => contest.docId === String(spacedWeekly)), agent === teacher,
            'a leading ideographic space follows the same rule in the contest list as on the detail page');
        assert(list.body.tdocs.some((contest) => contest.docId === String(ordinary)), 'ordinary upcoming contest remains listed');
        assert(list.body.tdocs.some((contest) => contest.title === activeTitle), 'active weekly contest remains listed');
    }

    await checkPortal(sourceStudent, source, false);
    await checkPortal(student, entry, false);
    await checkPortal(entryTeacher, entry, false);
    await checkPortal(teacher, source, true);
    const profile = await get(sourceStudent, source, `/user/${sourceStudentId}`, 'application/json');
    status(profile, 200, 'student profile');
    assert(!profile.body.tdocs.some((contest) => contest.docId === String(weekly)), 'old participation is hidden in profile');
    console.log('PASS Future weekly contests are hidden from student home, history, list and search; source teacher retains access');

    for (const [agent, domainId] of [[student, entry], [sourceStudent, source], [entryTeacher, entry]]) {
        for (const suffix of ['', '/problems', '/scoreboard', '/scoreboard/html']) {
            const response = await get(agent, domainId, `/contest/${weekly}${suffix}`, 'application/json');
            status(response, 404, `blocked early access to ${domainId}${suffix}`);
            assert(!response.text.includes(weeklyTitle));
        }
        status(await get(agent, domainId, `/contest/${spacedWeekly}`, 'application/json'), 404, 'weekly title with a leading ideographic space');
        status(await get(agent, domainId, `/p/${pid}?tid=${weekly}`, 'application/json'), 404, 'contest-scoped question');
        status(await get(agent, domainId, `/contest/${ordinary}`), 200, 'ordinary upcoming detail');
    }
    const earlyJoin = await entryTeacher.post(`/d/${entry}/contest/${weekly}`)
        .set('Accept', 'application/json').send({ operation: 'attend' });
    status(earlyJoin, 404, 'entry-only manager cannot register through the saved link before opening');
    assert(!(await contests.getStatus(source, weekly, entryTeacherId))?.attend);
    status(await get(teacher, source, `/contest/${weekly}`), 200, 'teacher preview');
    status(await get(teacher, source, `/contest/${weekly}/edit`), 200, 'teacher editing');
    console.log('PASS Direct contest, problems, score and registration links enforce the same rule');

    await contests.edit(source, weekly, { beginAt: new Date() });
    await checkPortal(sourceStudent, source, true);
    await checkPortal(student, entry, true);
    status(await get(student, entry, `/contest/${weekly}`), 200, 'weekly opens to the same student session');
    const openProfile = await get(sourceStudent, source, `/user/${sourceStudentId}`, 'application/json');
    status(openProfile, 200, 'student profile after opening');
    assert(openProfile.body.tdocs.some((contest) => contest.docId === String(weekly)));
    console.log('PASS The weekly contest becomes accessible at its scheduled start, including through a shared classroom');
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
