/* HTTP, Mongo and the normal judge callback run against isolated local fixtures. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { load } = require('cheerio');
const { ObjectId } = require('mongodb');
const supertest = require('supertest');

process.env.CI = 'true';
process.env.NODE_APP_INSTANCE = '0';
process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache/mongodb-binaries');
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-sequential-training-'));
os.homedir = () => testHome;
fs.mkdirSync(path.join(testHome, '.hydro'));
fs.writeFileSync(path.join(testHome, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.argv.push('--host', '127.0.0.1', '--port', process.env.TRAINING_SEQUENCE_TEST_PORT || '19713');
const timeout = setTimeout(() => { console.error('Sequential training test timed out'); process.exit(1); }, 120000);

function response(res, expected = 200) {
    assert.equal(res.status, expected, `${res.request.method} ${res.request.url} returned ${res.status}: ${res.text?.slice(0, 700)}`);
    return res.body;
}
function denied(res) {
    assert(res.status >= 400 && res.status < 500, `${res.request.method} ${res.request.url} returned ${res.status}`);
}
const get = (agent, url) => agent.get(url).set('Accept', 'application/json');
const post = (agent, url, fields) => agent.post(url).set('Accept', 'application/json').send(fields);
async function page(agent, url) {
    const res = await agent.get(url).set('Accept', 'text/html');
    response(res);
    return load(res.text);
}
function problemLink($, chapter, pid) {
    return $(`#training-section-detail-${chapter} tr[data-pid="${pid}"] .col--problem-name a`).attr('href');
}
async function run() {
    const { UserModel: users, DomainModel: domains, ProblemModel: problems, RecordModel: records, httpServer, PERM, STATUS } = require('hydrooj');
    const document = require('../packages/hydrooj/src/model/document');
    const { JudgeResultCallbackContext } = require('../packages/hydrooj/src/handler/judge');
    const domainId = 'trainingtest';
    const base = `/d/${domainId}`;
    const password = 'LocalTest123!';
    const createUser = (name) => users.create(`${name}@example.test`, name, password);
    const teacherUid = await createUser('seq_teacher');
    const learnerUid = await createUser('seq_learner');
    await domains.add(domainId, teacherUid, 'Training fixture', '');
    await domains.addRole(domainId, 'student', PERM.PERM_VIEW | PERM.PERM_VIEW_TRAINING | PERM.PERM_VIEW_PROBLEM
        | PERM.PERM_SUBMIT_PROBLEM | PERM.PERM_VIEW_RECORD);
    await domains.setUserRole(domainId, learnerUid, 'student', true);
    async function login(name) {
        const agent = supertest.agent(httpServer);
        response(await agent.post('/login').send({ uname: name, password }), 302);
        return agent;
    }
    const [teacher, learner] = await Promise.all([login('seq_teacher'), login('seq_learner')]);
    const pids = [];
    for (const name of ['one', 'two', 'early', 'remaining', 'final']) {
        const pid = await problems.add(domainId, `SEQ${name}`, `Exercise ${name}`, 'Print 1.', teacherUid);
        await problems.edit(domainId, pid, { config: 'type: default\ntime: 1s\nmemory: 256m\n' });
        pids.push(pid);
    }
    const [one, two, early, remaining, final] = pids;
    const dag = [
        { _id: 90, title: 'First chapter', requireNids: [], pids: [one, two] },
        { _id: 5, title: 'Second chapter', requireNids: [], pids: [early, remaining] },
        { _id: 42, title: 'Third chapter', requireNids: [90], pids: [final] },
    ];
    const fields = { title: 'Sequential practice', content: 'Practice in order.', description: 'Fixture.',
        dag: JSON.stringify(dag), pin: 0, allowSelfEnroll: 'on' };
    const createUrl = `${base}/training/create`;
    const newForm = await page(teacher, createUrl);
    assert.equal(newForm('[name="initialAttendCount"]').length, 0);
    const switchSelector = 'input[type="checkbox"][name="requireSequentialChapters"]';
    assert.equal(newForm(switchSelector).length, 1);
    assert.equal(newForm(switchSelector).is(':checked'), false);
    denied(await post(teacher, createUrl, {
        ...fields, requireSequentialChapters: 'on', dag: JSON.stringify([{ ...dag[0], _id: -1 }]),
    }));
    const result = response(await post(teacher, createUrl, { ...fields, requireSequentialChapters: 'on' }));
    assert(ObjectId.isValid(result.tid));
    const tid = new ObjectId(result.tid);
    const planUrl = `${base}/training/${tid}`;
    const editUrl = `${planUrl}/edit`;
    const planKey = { domainId, docType: document.TYPE_TRAINING, docId: tid };
    const stored = () => document.coll.findOne(planKey);
    const created = await stored();
    assert.equal(created.requireSequentialChapters, true);
    assert.equal(created.initialAttendCount, undefined);
    assert.equal(created.initialAttendActualCount, undefined);
    // Legacy plans may still carry an artificial starting count. Enrollment must remain real.
    await document.coll.updateOne(planKey, { $set: { initialAttendCount: 876543, initialAttendActualCount: 0 } });
    const editForm = await page(teacher, editUrl);
    assert.equal(editForm('[name="initialAttendCount"]').length, 0);
    assert.equal(editForm(switchSelector).is(':checked'), true);
    denied(await post(learner, editUrl, fields));
    response(await post(learner, planUrl, { operation: 'enroll' }));
    assert.equal((await stored()).attend, 1);
    const overview = async () => response(await get(learner, planUrl));
    const scoped = (pid, chapter, suffix = '') => `${base}/p/${pid}${suffix}?trainingId=${tid}&chapterId=${chapter}`;
    const plain = (pid) => `${base}/p/${pid}`;
    const submit = { lang: 'py.py3', code: 'print(1)' };
    const pretest = { ...submit, pretest: true, input: ['1'] };
    const submitAndAccept = async (url) => {
        const { rid } = response(await post(learner, url, submit));
        assert(ObjectId.isValid(rid));
        await JudgeResultCallbackContext.end(domainId, new ObjectId(rid), { status: STATUS.STATUS_ACCEPTED, score: 100, time: 5, memory: 1024 });
        assert.equal((await records.get(domainId, new ObjectId(rid))).status, STATUS.STATUS_ACCEPTED);
    };

    let state = await overview();
    assert(state.nsdict[90].isOpen);
    assert(state.nsdict[5].isInvalid);
    assert(state.nsdict[42].isInvalid);
    const before = await page(learner, planUrl);
    const openLink = new URL(problemLink(before, 90, one), 'http://localhost');
    assert.equal(openLink.searchParams.get('trainingId'), String(tid));
    assert.equal(openLink.searchParams.get('chapterId'), '90');
    assert.equal(problemLink(before, 5, early), undefined);
    const preview = await page(teacher, `${planUrl}?uid=${learnerUid}`);
    const list = await page(learner, `${base}/training`);
    const files = await page(teacher, `${planUrl}/file`);
    assert.equal(list('.training-card.is-enrolled .training-card__title').text().trim(), fields.title);
    assert.equal(files('button[name="upload_file"]').length, 1);
    for (const $ of [list, before, preview, files]) {
        assert.equal($('[data-training-participant-count]').length, 0);
        const visible = $('body').clone().find('script, style').remove().end().text();
        assert.doesNotMatch(visible, /Enrollees|参加人数|參加人數|87654[34]/);
    }
    console.log('PASS enrollment works without exposing legacy participant counts on training pages');
    const previewLink = new URL(problemLink(preview, 5, early), 'http://localhost');
    assert.match(previewLink.pathname, /\/p\//);
    assert.equal(previewLink.searchParams.has('trainingId'), false);
    assert.equal(previewLink.searchParams.has('chapterId'), false);
    response(await get(teacher, previewLink.pathname));
    console.log('PASS saved chapter order, student-only unlocks, scoped problem links and direct teacher preview');

    // Changing a problem or chapter in a bookmarked URL must re-check the current learner’s progress.
    response(await get(learner, scoped(one, 90)));
    const exercise = await page(learner, openLink.pathname + openLink.search);
    const submitSetting = exercise('script').text().match(/"postSubmitUrl"\s*:\s*"([^"]+)"/);
    assert(submitSetting, 'The learner editor must expose a submission URL');
    const editorSubmit = new URL(submitSetting[1], 'http://localhost');
    assert.equal(editorSubmit.searchParams.get('trainingId'), String(tid));
    assert.equal(editorSubmit.searchParams.get('chapterId'), '90');
    response(await get(learner, plain(early)));
    const beforeDenied = await records.coll.countDocuments({ domainId, uid: learnerUid });
    for (const [pid, chapter] of [[early, 5], [early, 90], [one, 999]]) {
        denied(await get(learner, scoped(pid, chapter)));
        denied(await get(learner, scoped(pid, chapter, '/submit')));
        denied(await post(learner, scoped(pid, chapter, '/submit'), submit));
        denied(await post(learner, scoped(pid, chapter, '/submit'), pretest));
    }
    assert.equal(await records.coll.countDocuments({ domainId, uid: learnerUid }), beforeDenied);
    await submitAndAccept(`${plain(early)}/submit`);
    await submitAndAccept(editorSubmit.pathname + editorSubmit.search);
    denied(await get(learner, scoped(early, 5)));
    state = await overview();
    assert(state.nsdict[90].isProgress);
    assert(state.nsdict[5].isInvalid);
    assert(!state.nsdict[5].isDone);
    assert.equal(state.nsdict[5].progress, 0);
    assert.equal(state.trainingVisibleDoneCount, 1);
    console.log('PASS locked and mismatched contexts reject viewing, pretests and submissions; direct bank access still works');

    await submitAndAccept(scoped(two, 90, '/submit'));
    // No intervening plan-page visit is needed to refresh cached progress or unlock the saved link.
    const unlocked = response(await get(learner, scoped(remaining, 5)));
    assert.equal(unlocked.pdoc.docId, remaining);
    const allowedPretest = response(await post(learner, scoped(remaining, 5, '/submit'), pretest));
    assert(ObjectId.isValid(allowedPretest.rid));
    state = await overview();
    assert(state.nsdict[90].isDone);
    assert(state.nsdict[5].isProgress);
    assert.equal(state.nsdict[5].progress, 50);
    assert.equal(state.trainingVisibleDoneCount, 3);
    assert(state.nsdict[42].isInvalid);
    const after = await page(learner, planUrl);
    const nextLink = new URL(problemLink(after, 5, remaining), 'http://localhost');
    assert.equal(nextLink.searchParams.get('chapterId'), '5');
    assert.equal(nextLink.searchParams.get('trainingId'), String(tid));
    await submitAndAccept(scoped(remaining, 5, '/submit'));
    response(await get(learner, scoped(final, 42)));
    assert((await overview()).nsdict[5].isDone);
    console.log('PASS real judge callbacks open the next chapter immediately and preserve earlier independent AC credit');

    // An unchecked form omits the field. Existing dependency metadata must survive toggling the switch.
    response(await post(teacher, editUrl, fields));
    assert.equal((await stored()).requireSequentialChapters, false);
    assert.deepEqual((await stored()).dag, dag);
    assert.equal((await page(teacher, editUrl))(switchSelector).is(':checked'), false);
    const otherUid = await createUser('seq_other');
    await domains.setUserRole(domainId, otherUid, 'student', true);
    const other = await login('seq_other');
    response(await post(other, planUrl, { operation: 'enroll' }));
    const assertCustomRules = async () => {
        const custom = response(await get(other, planUrl));
        assert(custom.nsdict[90].isOpen);
        assert(custom.nsdict[5].isOpen);
        assert(custom.nsdict[42].isInvalid);
        const html = await page(other, planUrl);
        const freeLink = new URL(problemLink(html, 5, early), 'http://localhost');
        assert.equal(freeLink.searchParams.has('trainingId'), false);
    };
    await assertCustomRules();
    await document.coll.updateOne(planKey, { $unset: { requireSequentialChapters: '' } });
    await assertCustomRules();
    response(await post(teacher, editUrl, { ...fields, requireSequentialChapters: 'on' }));
    assert((response(await get(other, planUrl))).nsdict[5].isInvalid);
    assert((await overview()).nsdict[5].isDone);
    console.log('PASS edits preserve custom prerequisites, pre-feature plans stay optional and one learner’s AC does not unlock another’s plan');
    if (process.env.TRAINING_SEQUENCE_SERVE === '1') {
        console.log('SMOKE', JSON.stringify({ origin: `http://127.0.0.1:${httpServer.address().port}`, teacher: 'seq_teacher',
            freshLearner: 'seq_other', progressedLearner: 'seq_learner', password, editUrl, planUrl }));
    }
}
let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => {
            clearTimeout(timeout);
            if (process.env.TRAINING_SEQUENCE_SERVE !== '1') process.exit(0);
        }, (error) => { console.error(error.stack); process.exit(1); });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
