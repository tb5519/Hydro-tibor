/* Real HTTP requests, judge callback and ranking writes against an isolated Mongo database. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { ObjectId } = require('mongodb');
const supertest = require('supertest');

process.env.CI = 'true';
process.env.NODE_APP_INSTANCE = '0';
process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache/mongodb-binaries');
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-cross-domain-homework-'));
os.homedir = () => testHome;
fs.mkdirSync(path.join(testHome, '.hydro'));
fs.writeFileSync(path.join(testHome, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.argv.push('--host', '127.0.0.1', '--port', process.env.HOMEWORK_CROSS_DOMAIN_TEST_PORT || '19679');
const timeout = setTimeout(() => { console.error('Cross-domain homework test timed out'); process.exit(1); }, 120000);

function response(res, expected = 200) {
    assert.equal(res.status, expected, `${res.request.method} ${res.request.url} -> ${res.status}: ${res.text?.slice(0, 800)}`);
    return res.body;
}
function denied(res) {
    assert(res.status >= 400 && res.status < 500, `${res.request.method} ${res.request.url} -> ${res.status}`);
}
function assertQueueTimes(row, firstAc, latest, recent) {
    assert.equal(row.completedAt, firstAc?.getTimestamp().getTime() ?? 0);
    assert.equal(row.lastSubmittedAt, latest?.getTimestamp().getTime() ?? 0);
    assert.equal(row.recentlyCompleted, recent);
}
async function run() {
    const { UserModel: users, DomainModel: domains, ProblemModel: problems, ContestModel: contests,
        RecordModel: records, httpServer, PERM, STATUS } = require('hydrooj');
    const { JudgeResultCallbackContext } = require('../packages/hydrooj/src/handler/judge');
    const db = require('../packages/hydrooj/src/service/db').default;
    const password = 'LocalTest123!';
    const createUser = (uname) => users.create(`${uname}@example.test`, uname, password);
    const foreignOwner = await createUser('cross_owner');
    const teacherId = await createUser('cross_teacher');
    const studentId = await createUser('cross_student');
    const otherStudentId = await createUser('cross_other');
    const cpp = 'crosscpp';
    const py = 'crosspython';
    const foreign = 'crossforeign';
    await Promise.all([
        domains.add(cpp, teacherId, 'C++ fixture', ''), domains.add(py, teacherId, 'Python fixture', ''),
        domains.add(foreign, foreignOwner, 'Other teacher bank', ''),
    ]);
    const studentPerms = PERM.PERM_VIEW | PERM.PERM_VIEW_PROBLEM | PERM.PERM_SUBMIT_PROBLEM | PERM.PERM_VIEW_HOMEWORK
        | PERM.PERM_ATTEND_HOMEWORK | PERM.PERM_VIEW_CONTEST | PERM.PERM_ATTEND_CONTEST | PERM.PERM_VIEW_RECORD;
    for (const id of [cpp, py]) await domains.addRole(id, 'learner', studentPerms);
    await Promise.all([
        domains.edit(cpp, { langs: 'cc.cc17', defaultCodeLang: 'cc.cc17' }),
        domains.edit(py, { langs: 'py.py3', defaultCodeLang: 'py.py3', _join: { method: domains.JOIN_METHOD_ALL, role: 'learner' } }),
        domains.setUserRole(cpp, studentId, 'learner', true), domains.setUserRole(cpp, otherStudentId, 'learner', true),
    ]);
    async function problem(id, title, owner) {
        const pid = await problems.add(id, 'P1001', title, 'Print 1.', owner, [], { difficulty: 2 });
        await problems.edit(id, pid, { config: 'type: default\ntime: 1s\nmemory: 256m\n' });
        return pid;
    }
    const [cppPid, pyPid, foreignPid] = await Promise.all([
        problem(cpp, 'C++ addition', teacherId), problem(py, 'Python addition', teacherId), problem(foreign, 'Unrelated', foreignOwner),
    ]);
    assert.equal(cppPid, pyPid);
    async function login(uname) {
        const agent = supertest.agent(httpServer);
        response(await agent.post('/login').send({ uname, password }), 302);
        return agent;
    }
    const [teacher, student, other] = await Promise.all([login('cross_teacher'), login('cross_student'), login('cross_other')]);
    const get = (agent, url) => agent.get(url).set('Accept', 'application/json');
    const post = (agent, url, payload) => agent.post(url).set('Accept', 'application/json').send(payload);
    const p = (domainId, docId) => ({ domainId, docId });
    const choices = [p(py, pyPid), p(cpp, cppPid)];
    const persist = (url, selected, agent = teacher) => post(agent, url, {
        operation: 'update', title: 'Mixed-bank programming homework', assignedUsers: String(studentId),
        problemSources: JSON.stringify(selected),
    });
    const banks = response(await get(teacher, `/d/${py}/p`)).homeworkDestinations;
    assert.deepEqual(banks.map((item) => item.id), [py, cpp]);
    const createUrl = banks.find((item) => item.id === cpp).url;
    assert(createUrl.startsWith(`/d/${cpp}/`));
    const prefill = response(await get(teacher, createUrl).query({ sourceDomain: py, sourcePids: String(pyPid) }));
    assert.deepEqual(prefill.homeworkSourceDomains.map((item) => item.id), [cpp, py]);
    assert.deepEqual(prefill.homeworkProblems, [{ ...choices[0], pid: 'P1001', title: 'Python addition' }]);
    const search = (agent, sourceDomain) => get(agent, prefill.homeworkSourceSearchUrl).query({ sourceDomain, q: 'addition' });
    assert.deepEqual(response(await search(teacher, py)).pdocs, prefill.homeworkProblems);
    denied(await search(teacher, foreign));
    denied(await search(student, py));
    denied(await persist(createUrl, [p(foreign, foreignPid)]));
    console.log('PASS owned source and destination banks, search, shortcut prefill, foreign bank and learner restrictions');

    // The original Python bank is the bootstrap system domain, created by Hydro's UID 1.
    // The platform owner teaching in C0001 did not create that domain.
    const legacyCpp = 'C0001';
    const tenant = 'tenantbank';
    assert.equal((await domains.get('system')).owner, 1);
    assert.equal(foreignOwner, 2);
    await users.setSuperAdmin(foreignOwner);
    await domains.add(legacyCpp, foreignOwner, 'C++训练', '');
    await domains.coll.updateMany({ _id: { $in: ['system', legacyCpp] } }, { $unset: { createdBy: '', workspaceId: '' } });
    await domains.edit('system', { name: 'Python训练', langs: 'py.py3' });
    await domains.add(tenant, teacherId, 'Independent workspace', '', 'another-workspace');
    await domains.setUserRole(legacyCpp, studentId, 'default', true);
    const legacyPid = await problem('system', 'Legacy Python addition', foreignOwner);
    const tenantPid = await problem(tenant, 'Separate tenant addition', teacherId);
    const owner = await login('cross_owner');
    const ownerCreate = `/d/${legacyCpp}/homework/create`;
    const ownerSources = response(await get(owner, ownerCreate));
    assert.equal(ownerSources.homeworkSourceDomains[0].id, legacyCpp);
    assert(ownerSources.homeworkSourceDomains.some((bank) => bank.id === 'system' && bank.name === 'Python训练'),
        'The legacy Python bank must be available from the platform owner’s C++ homework');
    assert(!ownerSources.homeworkSourceDomains.some((bank) => [tenant, cpp].includes(bank.id)));
    const browseFromCpp = (agent, sourceDomain) => get(agent, ownerSources.homeworkSourceSearchUrl).query({ sourceDomain, q: 'addition' });
    const legacyChoice = { domainId: 'system', docId: legacyPid, pid: 'P1001', title: 'Legacy Python addition' };
    assert.deepEqual(response(await browseFromCpp(owner, 'system')).pdocs, [legacyChoice]);
    const sourceBank = response(await get(owner, '/d/system/p'));
    const destination = sourceBank.homeworkDestinations.find((bank) => bank.id === legacyCpp);
    assert(destination, 'The original system bank can send selected problems to the owner’s C++ classroom');
    assert(!sourceBank.homeworkDestinations.some((bank) => bank.id === tenant));
    const prefilled = response(await get(owner, destination.url).query({ sourceDomain: 'system', sourcePids: String(legacyPid) }));
    assert.deepEqual(prefilled.homeworkProblems, [legacyChoice]);
    const saved = response(await persist(destination.url, [p('system', legacyPid)], owner));
    const legacyHomework = response(await get(owner, `/d/${legacyCpp}/homework/${saved.tid}/edit`));
    assert.deepEqual(legacyHomework.homeworkProblems, [legacyChoice]);
    denied(await browseFromCpp(owner, tenant));
    denied(await browseFromCpp(owner, cpp));
    denied(await persist(ownerCreate, [p(tenant, tenantPid)], owner));
    denied(await search(teacher, tenant)); // This teacher owns the bank, but it belongs to another workspace.
    denied(await search(teacher, 'system'));
    denied(await persist(createUrl, [p('system', legacyPid)]));
    console.log('PASS original system Python bank, C++ owner shortcut and assignment, isolated tenants and ordinary teacher restrictions');

    const created = response(await persist(createUrl, [...choices, choices[0]]));
    assert(ObjectId.isValid(created.tid));
    const tid = new ObjectId(created.tid);
    const homeworkUrl = `/d/${cpp}/homework/${tid}`;
    const editUrl = `${homeworkUrl}/edit`;
    const assignment = await contests.get(cpp, tid);
    assert.equal(assignment.pids.length, 2);
    const [alias, local] = assignment.pids;
    assert.equal(local, cppPid);
    assert.notEqual(alias, local);
    const wrapper = await problems.get(cpp, alias, undefined, true);
    assert.deepEqual(wrapper.reference, { domainId: py, pid: pyPid });
    assert.equal(wrapper.hidden, true);
    assert.equal(wrapper.homeworkReference, true);
    const editing = response(await get(teacher, editUrl));
    assert.deepEqual(editing.homeworkProblems.map(({ domainId, docId }) => p(domainId, docId)), choices);
    response(await persist(editUrl, choices));
    assert.deepEqual((await contests.get(cpp, tid)).pids, [alias, cppPid]);
    denied(await persist(editUrl, [p(foreign, foreignPid)]));
    denied(await persist(editUrl, choices, student));
    const wrapperCount = () => problems.getMulti(cpp, { homeworkReference: true }, undefined, true).toArray();
    assert.equal((await wrapperCount()).length, 1);
    console.log('PASS overlapping source identifiers, preserved order, idempotent edit and assignment privacy');

    const targetUrl = (pid, submit = false) => `/d/${cpp}/p/${pid}${submit ? '/submit' : ''}?tid=${tid}`;
    denied(await get(other, targetUrl(alias)));
    denied(await get(student, `/d/${cpp}/p/${alias}`));
    const pyMembership = () => domains.collUser.findOne({ domainId: py, uid: studentId, join: true });
    assert.equal(await pyMembership(), null);
    const coursePage = await student.get(homeworkUrl).set('Accept', 'text/html');
    response(coursePage);
    assert(coursePage.text.includes(`/d/${cpp}/p/${alias}?tid=${tid}`), 'The assigned problem opens inside the learner’s own classroom');
    const editor = response(await get(student, targetUrl(alias)));
    assert.deepEqual(editor.pdoc.config.langs, ['py.py3']);
    assert.equal(editor.codeLang, 'py.py3');
    assert.equal(editor.pdoc.title, 'Python addition');
    const localEditor = response(await get(student, targetUrl(local)));
    assert.deepEqual(localEditor.pdoc.config.langs, ['cc.cc17']);
    assert.equal(localEditor.codeLang, 'cc.cc17');
    console.log('PASS assigned C++ URL serves the Python problem and the correct editor language');

    const rating = async () => (await domains.collUser.findOne({ domainId: cpp, uid: studentId }))?.rpInfo?.problem || 0;
    const before = await rating();
    const pretest = response(await post(student, targetUrl(alias, true), { lang: 'py.py3', code: 'print(1)', pretest: true, input: ['1'] }));
    const pretestRid = new ObjectId(pretest.rid);
    const pretestTask = await db.collection('task').findOne({ rid: pretestRid });
    assert.equal(pretestTask.source, `${py}/${pyPid}`);
    assert.equal(pretestTask.domainId, cpp);
    await JudgeResultCallbackContext.end(cpp, pretestRid, { status: STATUS.STATUS_ACCEPTED, score: 100 });
    assert.equal((response(await get(student, homeworkUrl))).homeworkProgress.acceptedProblems, 0);
    assert.equal(await rating(), before);
    const solved = new Map();
    async function solve(id, lang, code) {
        const submitted = response(await post(student, targetUrl(id, true), { lang, code }));
        assert(ObjectId.isValid(submitted.rid));
        const rid = new ObjectId(submitted.rid);
        const rdoc = await records.get(cpp, rid);
        assert(rdoc.contest.equals(tid));
        assert.equal(rdoc.practiceContest, undefined);
        assert.equal(rdoc.uid, studentId);
        assert.equal(rdoc.domainId, cpp);
        assert.equal(rdoc.pid, id);
        assert.equal(rdoc.lang, lang);
        await JudgeResultCallbackContext.end(cpp, rid, { status: STATUS.STATUS_ACCEPTED, score: 100, time: 5, memory: 1024 });
        assert.equal((await records.get(cpp, rid)).status, STATUS.STATUS_ACCEPTED);
        solved.set(id, rid);
        const award = await db.collection('ranking.awardEvent').findOne({ rid });
        assert.equal(award.contestFactor, 1);
        assert.equal(award.difficulty, 2);
        if (id === alias) assert.deepEqual(award.canonicalProblem, { domainId: py, pid: pyPid });
        return response(await get(student, homeworkUrl)).homeworkProgress;
    }
    assert.equal((await solve(alias, 'py.py3', 'print(1)')).acceptedProblems, 1);
    assert((await rating()) > before, 'The foreign homework problem earns ordinary problem RP in the target classroom');
    const afterBorrowed = await rating();
    assert.deepEqual(await solve(local, 'cc.cc17', 'int main() { return 0; }'), {
        acceptedProblems: 2, totalProblems: 2, percent: 100, done: true, started: true,
    });
    assert((await rating()) > afterBorrowed, 'The local problem with the same numeric ID earns independent RP');
    assert.equal(await pyMembership(), null);
    console.log('PASS ordinary records, real judge callbacks, distinct RP, completed homework and no automatic source membership');

    const origin = `http://127.0.0.1:${httpServer.address().port}`;
    response(await post(student, `/d/${cpp}/domain/join`, { target: py }).set('Origin', origin));
    assert(await pyMembership());
    const sourcePage = response(await get(student, `/d/${py}/p/${pyPid}`));
    assert.equal(sourcePage.homeworkAccepted, true);
    const list = response(await get(student, `/d/${py}/p`));
    assert.equal(list.homeworkAccepted[pyPid], true);
    const [detailHtml, listHtml] = await Promise.all([`/d/${py}/p/${pyPid}`, `/d/${py}/p`]
        .map((url) => student.get(url).set('Accept', 'text/html')));
    response(detailHtml);
    response(listHtml);
    assert.match(detailHtml.text, /class="record-status--text [^"]*">AC<\/span>/);
    assert.match(listHtml.text, /class="record-status--text [^"]*">Accepted<\/span>/);
    assert.equal(await records.coll.countDocuments({ domainId: py, uid: studentId }), 0);
    const otherPage = response(await get(other, `/d/${cpp}/p/${cppPid}`));
    assert(!otherPage.homeworkAccepted);
    console.log('PASS independent source join exposes the learner’s homework AC in both source views without copying submissions');

    const homeworkList = `/d/${cpp}/homework`;
    const queueRows = async (agent, query = {}) => (response(await get(agent, homeworkList).query(query))).homeworkQueue.questions;
    const foreignMembership = () => domains.collUser.findOne({ domainId: py, uid: otherStudentId, join: true });
    const queuePrefill = response(await get(teacher, createUrl).query({ uid: studentId, sourceDomain: py, sourcePids: pyPid }));
    assert.equal(queuePrefill.homeworkQueue, true);
    assert.equal(queuePrefill.assignedUsers, String(studentId));
    assert.deepEqual(queuePrefill.homeworkProblems, prefill.homeworkProblems);
    assert.deepEqual(queuePrefill.homeworkStudentOptions.map(({ uid }) => uid).sort(), [studentId, otherStudentId].sort());
    const composeHtml = await teacher.get(createUrl).set('Accept', 'text/html').query({ uid: studentId, sourceDomain: py, sourcePids: pyPid });
    response(composeHtml);
    assert.match(composeHtml.text, /给学员添加题目/);
    assert.match(composeHtml.text, /name="operation" value="add_problems"/);
    assert(!composeHtml.text.includes('name="homeworkCategory"'));

    const addProblems = (agent, recipients, entries) => post(agent, createUrl, {
        operation: 'add_problems', assignedUsers: recipients.join(','), problemSources: JSON.stringify(entries),
    });
    const queueDoc = (uid) => contests.getMulti(cpp, { rule: 'homework', homeworkQueueUid: uid }).toArray();
    const initialRows = await queueRows(student);
    assert.deepEqual(initialRows.map(({ key }) => key).sort(), [alias, local].sort());
    assert(initialRows.every(({ completed, score, hasSubmission }) => completed && score === 100 && hasSubmission));
    assert.equal((await queueRows(other)).length, 0);

    const workspace = (agent, uid) => agent.get(homeworkList).set('Accept', 'text/html').query({ uid, workspace: 1 });
    async function teacherWorkspace(uid) {
        const res = await workspace(teacher, uid);
        response(res);
        assert.match(res.headers['cache-control'], /no-store/);
        assert.doesNotMatch(res.text, /<html\b|<!doctype|data-homework-queue-learner/i);
        const fragment = JSDOM.fragment(res.text);
        assert.equal(fragment.children.length, 1);
        const panel = fragment.firstElementChild;
        assert(panel.matches(`.homework-queue__workspace[data-homework-workspace-uid="${uid}"]`));
        assert.equal(panel.querySelector('.homework-queue__add').getAttribute('href'), `${homeworkList}/create?uid=${uid}`);
        return panel;
    }
    const filled = await teacherWorkspace(studentId);
    assert.doesNotMatch(filled.textContent, /cross_other/);
    const removals = [...filled.querySelectorAll('[data-homework-question-remove]')];
    assert.deepEqual(removals.map((form) => Number(form.elements.pid.value)).sort(), [alias, local].sort());
    assert(removals.every((form) => form.elements.uid.value === String(studentId) && form.getAttribute('action') === homeworkList));
    const reviews = [...filled.querySelectorAll('.homework-queue__open')];
    assert.equal(reviews.length, 2);
    assert(reviews.every((link) => new URL(link.getAttribute('href'), origin).searchParams.get('reviewUid') === String(studentId)));
    const empty = await teacherWorkspace(otherStudentId);
    assert.doesNotMatch(empty.textContent, /cross_student|Python addition/);
    assert.equal(empty.querySelector('[data-homework-question]'), null);
    denied(await workspace(other, studentId));
    denied(await workspace(teacher, foreignOwner));
    console.log('PASS teacher-only learner workspace fragments, empty queue, scoped actions and roster restrictions');

    denied(await addProblems(student, [otherStudentId], [choices[0]]));
    denied(await addProblems(teacher, [studentId, foreignOwner], [choices[0]]));
    denied(await addProblems(teacher, [studentId], [p(foreign, foreignPid)]));
    response(await addProblems(teacher, [studentId, otherStudentId], [choices[0], choices[0]]));

    const [studentQueue] = await queueDoc(studentId);
    const [otherQueue] = await queueDoc(otherStudentId);
    assert.deepEqual(studentQueue.assignedUsers, [studentId]);
    assert.deepEqual(otherQueue.assignedUsers, [otherStudentId]);
    assert.notEqual(String(studentQueue.docId), String(otherQueue.docId));
    assert.deepEqual(studentQueue.pids, [alias]);
    const addedFromForm = await teacher.post(createUrl).type('form').send({
        operation: 'add_problems', assignedUsers: String(studentId), problemSources: JSON.stringify(choices),
    });
    response(addedFromForm, 302);
    assert.equal(addedFromForm.headers.location, `${homeworkList}?uid=${studentId}`);
    assert.equal((await queueDoc(studentId)).length, 1);
    const expanded = await contests.get(cpp, studentQueue.docId);
    assert.deepEqual(expanded.pids, [alias, local]);
    assert.deepEqual(expanded.homeworkQueueAssignedAt[alias], studentQueue.homeworkQueueAssignedAt[alias]);
    assert(expanded.homeworkQueueAssignedAt[local] >= expanded.homeworkQueueAssignedAt[alias]);
    assert.deepEqual((await contests.get(cpp, tid)).pids, assignment.pids);
    assert((await queueRows(student)).every(({ completed }) => completed));
    assert.equal((await queueRows(student)).length, 2);
    const teacherRows = await queueRows(teacher, { uid: studentId });
    assert.equal(teacherRows.length, 2);
    assert(teacherRows.every((item) => !Object.hasOwn(item, 'score')));
    for (const row of [...initialRows, ...teacherRows]) assertQueueTimes(row, solved.get(row.key), solved.get(row.key), true);
    assert.equal((await queueRows(other, { uid: studentId })).length, 1);

    // An earlier AC in the source bank predates today's homework retry. The
    // same numeric pid in the local bank must keep its own recent completion.
    const olderAc = ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 9 * 86400);
    await records.coll.insertOne({
        _id: olderAc, domainId: py, uid: studentId, pid: pyPid, status: STATUS.STATUS_ACCEPTED, score: 100,
    });
    for (const rows of [await queueRows(student), await queueRows(teacher, { uid: studentId })]) {
        assertQueueTimes(rows.find((row) => row.key === alias), olderAc, solved.get(alias), false);
        assertQueueTimes(rows.find((row) => row.key === local), solved.get(local), solved.get(local), true);
    }
    await records.coll.deleteOne({ _id: olderAc });
    console.log('PASS first acceptance and latest submission remain distinct across homework retries and source banks');

    const [pending] = await queueRows(other);
    assert.equal(pending.completed, false);
    assertQueueTimes(pending, null, null, false);
    assert.equal(pending.score, null);
    assert.equal(pending.hasSubmission, false);
    assert.equal(pending.key, alias);
    assert(pending.href.startsWith(`/d/${cpp}/p/${alias}?`));
    assert.equal(await foreignMembership(), null);
    const pendingEditor = response(await get(other, pending.href));
    assert.equal(pendingEditor.pdoc.title, 'Python addition');
    assert.equal(pendingEditor.codeLang, 'py.py3');
    denied(await get(student, pending.href));
    assert.equal(await foreignMembership(), null);

    const pendingSubmit = new URL(pending.href, origin);
    pendingSubmit.pathname += '/submit';
    async function submitQueue(extra = {}) {
        const result = response(await post(other, pendingSubmit.pathname + pendingSubmit.search, {
            lang: 'py.py3', code: 'print(1)', ...extra,
        }));
        return new ObjectId(result.rid);
    }
    const testRid = await submitQueue({ pretest: true, input: ['1'] });
    await JudgeResultCallbackContext.end(cpp, testRid, { status: STATUS.STATUS_ACCEPTED, score: 100 });
    const [afterTest] = await queueRows(other);
    assert.equal(afterTest.hasSubmission, false);
    assert.equal(afterTest.score, null);
    assertQueueTimes(afterTest, null, null, false);
    assertQueueTimes((await queueRows(teacher, { uid: otherStudentId }))[0], null, null, false);

    // Names intentionally disagree with activity order, including two idle
    // learners created in reverse name order. The self-test above must not count.
    const attemptedId = await createUser('cross_aa_attempt');
    const oldPendingId = await createUser('cross_ab_pending');
    const idleB = await createUser('cross_ac_idle_b');
    const idleA = await createUser('cross_ac_idle_a');
    const extraLearners = [attemptedId, oldPendingId, idleB, idleA];
    await Promise.all(extraLearners.map((uid) => domains.setUserRole(cpp, uid, 'learner', true)));
    const olderEnd = new Date(Date.now() + 86400000);
    const olderTid = await contests.add(cpp, 'Roster order', '', teacherId, 'homework',
        new Date(Date.now() - 86400000), olderEnd, [alias], false, {
            assignedUsers: [attemptedId, oldPendingId], penaltySince: olderEnd, penaltyRules: {},
        });
    await Promise.all([attemptedId, oldPendingId].map((uid) => contests.attend(cpp, olderTid, uid)));
    const failedAt = ObjectId.createFromTime(solved.get(local).getTimestamp().getTime() / 1000 - 60);
    await records.coll.insertOne({
        _id: failedAt, domainId: cpp, uid: attemptedId, pid: alias, contest: olderTid,
        status: STATUS.STATUS_WRONG_ANSWER, score: 0,
    });
    const expectedOrder = [studentId, attemptedId, otherStudentId, oldPendingId, idleA, idleB];
    async function assertRoster(order, uid) {
        const res = await teacher.get(homeworkList).set('Accept', 'text/html').query(uid ? { uid } : {});
        response(res);
        const page = JSDOM.fragment(res.text);
        const links = [...page.querySelectorAll('[data-homework-queue-learner]')];
        const learnerId = (link) => Number(new URL(link.getAttribute('href'), origin).searchParams.get('uid'));
        assert.deepEqual(links.map(learnerId), order);
        const selected = uid || order[0];
        assert.deepEqual(links.filter((link) => link.getAttribute('aria-current') === 'page').map(learnerId), [selected]);
        assert.equal(page.querySelector('[data-homework-workspace-uid]').dataset.homeworkWorkspaceUid, String(selected));
    }
    await assertRoster(expectedOrder);
    await assertRoster(expectedOrder, oldPendingId);
    const failedPanel = await teacherWorkspace(attemptedId);
    assert.match(failedPanel.querySelector('#homework-queue-pending').textContent, /Python addition/);
    assert(failedPanel.querySelector('.homework-queue__submitted time'));
    response(await addProblems(teacher, [oldPendingId], [choices[1]]));
    await assertRoster([studentId, attemptedId, oldPendingId, otherStudentId, idleA, idleB]);
    response(await post(teacher, homeworkList, { operation: 'remove_problem', uid: oldPendingId, pid: local }));
    await assertRoster(expectedOrder);
    console.log('PASS teacher roster prioritizes submissions, then recent pending assignments, retaining selection and dynamic switching');

    const errorRid = await submitQueue();
    const [submitted] = await queueRows(other);
    assert.equal(submitted.hasSubmission, true);
    assert.equal(submitted.score, null);
    assertQueueTimes(submitted, null, errorRid, false);
    await JudgeResultCallbackContext.end(cpp, errorRid, { status: STATUS.STATUS_SYSTEM_ERROR, score: 90 });
    assert.equal((await queueRows(other))[0].score, null);

    let lastWrong;
    for (const [graded, expected] of [[0, 0], [65.5, 65.5], [30, 65.5]]) {
        const rid = await submitQueue();
        lastWrong = rid;
        await JudgeResultCallbackContext.end(cpp, rid, { status: STATUS.STATUS_WRONG_ANSWER, score: graded });
        const [row] = await queueRows(other);
        assert.equal(row.hasSubmission, true);
        assert.equal(row.completed, false);
        assert.equal(row.score, expected);
        assertQueueTimes(row, null, rid, false);
    }
    assertQueueTimes((await queueRows(teacher, { uid: otherStudentId }))[0], null, lastWrong, false);

    const queueRid = await submitQueue();
    assert((await records.get(cpp, queueRid)).contest.equals(otherQueue.docId));
    await JudgeResultCallbackContext.end(cpp, queueRid, { status: STATUS.STATUS_ACCEPTED, score: 100 });
    const [passed] = await queueRows(other);
    assert.equal(passed.completed, true);
    assert.equal(passed.score, 100);
    assertQueueTimes(passed, queueRid, queueRid, true);
    assertQueueTimes((await queueRows(teacher, { uid: otherStudentId }))[0], queueRid, queueRid, true);
    assert.equal(await foreignMembership(), null);

    const remove = (agent, uid, pid) => post(agent, homeworkList, { operation: 'remove_problem', uid, pid });
    denied(await remove(other, studentId, alias));
    response(await remove(teacher, studentId, alias));
    assert.equal((await contests.get(cpp, studentQueue.docId)).homeworkQueueAssignedAt[alias], undefined);
    assert.deepEqual((await queueRows(student)).map(({ key }) => key), [local]);
    assert.deepEqual((await queueRows(other)).map(({ key }) => key), [alias]);
    assert.deepEqual((await contests.get(cpp, tid)).pids, assignment.pids);
    response(await addProblems(teacher, [studentId], [choices[0]]));
    const readded = await contests.get(cpp, studentQueue.docId);
    assert(readded.homeworkQueueAssignedAt[alias] > studentQueue.homeworkQueueAssignedAt[alias]);
    assert.equal((await queueRows(student)).find(({ key }) => key === alias).completed, true);
    console.log('PASS learner queues, multi-recipient adding, deduplication, legacy AC, direct cross-bank judging, private scope and remove/re-add');

    const legacyOnlyPid = await problems.add(cpp, 'P1002', 'Legacy without a start time', 'Print 1.', teacherId, []);
    await problems.edit(cpp, legacyOnlyPid, { config: 'type: default\ntime: 1s\nmemory: 256m\n' });
    const legacyEnd = new Date(Date.now() + 86400000);
    const legacyOnlyTid = await contests.add(cpp, 'Older homework', '', teacherId, 'homework',
        new Date(Date.now() - 86400000), legacyEnd, [legacyOnlyPid], false, {
            assignedUsers: [studentId], penaltySince: legacyEnd, penaltyRules: {},
        });
    await contests.attend(cpp, legacyOnlyTid, studentId);
    assert.equal((await contests.getStatus(cpp, legacyOnlyTid, studentId)).startAt, undefined);
    const legacyRow = (await queueRows(student)).find(({ key }) => key === legacyOnlyPid);
    assert.equal(legacyRow.completed, false);
    assert.match(legacyRow.href, /homeworkQueue=1/);
    const homepage = response(await get(student, `/d/${cpp}/`)).assignedHomeworkProgress;
    assert.deepEqual({ total: homepage.total, completed: homepage.completed, pending: homepage.pending }, { total: 3, completed: 2, pending: 1 });
    assert.deepEqual(homepage.items[0], { url: legacyRow.href, title: legacyRow.title, completed: false });
    const reviewRow = (await queueRows(teacher, { uid: studentId })).find(({ key }) => key === legacyOnlyPid);
    assert.equal(response(await get(teacher, reviewRow.href)).homeworkReview.returnUrl, `${homeworkList}?uid=${studentId}`);
    denied(await get(other, legacyRow.href));
    assert.equal((await contests.getStatus(cpp, legacyOnlyTid, studentId)).startAt, undefined);
    response(await get(student, legacyRow.href));
    const legacyStart = (await contests.getStatus(cpp, legacyOnlyTid, studentId)).startAt;
    assert(legacyStart instanceof Date);
    response(await get(student, legacyRow.href));
    assert.deepEqual((await contests.getStatus(cpp, legacyOnlyTid, studentId)).startAt, legacyStart);
    console.log('PASS old assignments open directly for their learner, and teacher review returns to the same learner');

    if (process.env.HOMEWORK_CROSS_SERVE === '1') {
        response(await post(teacher, editUrl, { operation: 'add_students', assignedUsers: String(otherStudentId) }));
        assert.equal(await domains.collUser.findOne({ domainId: py, uid: otherStudentId, join: true }), null);
        console.log('SMOKE', JSON.stringify({ origin, teacher: 'cross_teacher', studentWithoutPython: 'cross_other',
            studentWithPython: 'cross_student', password, editUrl, homeworkUrl, editorUrl: targetUrl(alias),
            composeUrl: `${createUrl}?sourceDomain=${py}&sourcePids=${pyPid}`, bankUrl: `/d/${py}/p` }));
    }
}
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => {
            clearTimeout(timeout);
            if (process.env.HOMEWORK_CROSS_SERVE !== '1') process.exit(0);
        }, (error) => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
