const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');

module.exports = async function checkQuickCreate({ users, domains, classicAdmin, legacyOwner, localTeacher, legacyTeacher, password }) {
    const tokens = require('../../packages/hydrooj/src/model/token').default;
    const { deliverClassFlowRosters } = require('../../packages/hydrooj/src/model/classflow_delivery');
    const { getClassFlowTeacher } = require('../../packages/hydrooj/src/model/classflow');
    const studentId = 841;
    const learnerPassword = 'LocalOnlyLearnerPassword!42';
    const query = (uid, id = studentId) => '/d/classic/classflow/student-management?teacher=' + uid + '&student=' + id;
    const url = query(legacyOwner);
    const fields = { uname: 'quick_source_learner', domainCode: 'classic', displayName: '选择的同学',
        password: learnerPassword, verifyPassword: learnerPassword };
    const post = (agent, target, data) => agent.post(target).set('Origin', process.env.CLASSFLOW_ISSUER).type('form').send(data);
    const key = legacyOwner + ':' + studentId;
    const account = () => users.coll.findOne({ 'classFlowOrigin.key': key });
    const received = [];
    let canLookup = false;
    let confirm = false;
    const service = createServer(async (req, res) => {
        let text = '';
        for await (const part of req) text += part;
        const body = JSON.parse(text);
        received.push({ path: req.url, body, authenticated: req.headers.authorization === 'Bearer ' + process.env.CLASSFLOW_SHARED_SECRET });
        res.setHeader('Content-Type', 'application/json');
        if (req.url.endsWith('/student-create-target')) {
            const found = body.sub === String(legacyOwner) && body.studentId === studentId;
            res.statusCode = canLookup ? (found ? 200 : 404) : 503;
            res.end(JSON.stringify(found && canLookup ? { studentId, displayName: '原档案名字', username: fields.uname } : { ok: false }));
        } else if (req.url.endsWith('/roster-changed')) {
            if (!confirm) return req.socket.destroy();
            res.end(JSON.stringify({ ok: true }));
        } else {
            res.statusCode = 404;
            res.end('{}');
        }
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const originalOrigin = process.env.CLASSFLOW_INTERNAL_ORIGIN;
    process.env.CLASSFLOW_INTERNAL_ORIGIN = 'http://127.0.0.1:' + service.address().port;
    try {
        // A stale/unverified POST goes through a GET-only challenge and never replays child credentials.
        const needsProof = await post(classicAdmin, url, fields);
        assert.equal(needsProof.status, 302);
        const sudoPath = needsProof.headers.location;
        assert.match(sudoPath, /\/user\/sudo$/);
        const sessions = await tokens.getSessionListByUid(legacyOwner);
        const challenge = sessions.find((session) => session.sudoArgs)?.sudoArgs;
        assert.equal(challenge.method, 'get');
        assert.deepEqual(challenge.args, {});
        assert.equal(new URL(challenge.redirect, process.env.CLASSFLOW_ISSUER).pathname, '/d/classic/classflow/student-management');
        assert(!JSON.stringify(sessions).includes(learnerPassword));
        assert.equal(received.length, 0);
        assert.equal(await account(), null);
        const verified = await classicAdmin.post(sudoPath).send({ password });
        assert.equal(verified.status, 302);
        assert.equal(verified.headers.location, challenge.redirect);
        assert.equal((await classicAdmin.get(challenge.redirect)).status, 503);
        assert.equal((await post(classicAdmin, url, fields)).status, 503);
        assert.equal(await account(), null);

        canLookup = true;
        const form = await classicAdmin.get(challenge.redirect);
        assert.equal(form.status, 200);
        assert.match(form.text, /原档案名字/);
        assert.match(form.text, /value="classic"/);
        assert(!form.text.includes('value="class-c"'));
        assert.equal((await localTeacher.get(url)).status, 403);
        assert.equal((await localTeacher.get(query(legacyTeacher))).status, 409);
        assert.equal((await classicAdmin.get(query(legacyOwner, studentId + 1))).status, 409);
        assert.equal((await post(classicAdmin, url, { ...fields, domainCode: 'class-c' })).status, 403);
        const invalid = await post(classicAdmin, url, { ...fields, verifyPassword: 'mismatch' });
        assert.equal(invalid.status, 200);
        assert.match(invalid.text, /两次输入的密码不一致/);
        assert(!invalid.text.includes(learnerPassword));
        assert.equal(await account(), null);

        const secondName = 'quick_retry_learner';
        const results = await Promise.all([post(classicAdmin, url, fields), post(classicAdmin, url, { ...fields, uname: secondName })]);
        assert(results.every((result) => [200, 302].includes(result.status)));
        const created = await account();
        assert(created);
        assert.equal(await users.coll.countDocuments({ uname: { $in: [fields.uname, secondName] } }), 1);
        assert.equal(created.classFlowOrigin.ready, true);
        assert(created.classFlowRosterDelivery);
        assert(!JSON.stringify(created).includes(learnerPassword));
        const learner = require('supertest').agent(require('hydrooj').httpServer);
        assert.equal((await learner.post('/login').send({ uname: created.uname, password: learnerPassword })).status, 302);
        assert.equal((await learner.get('/d/classic/home/profile')).status, 200);
        assert.equal((await domains.collUser.findOne({ domainId: 'classic', uid: created._id })).displayName, fields.displayName);
        assert.equal((await getClassFlowTeacher(legacyOwner)).students.find((s) => s.uid === created._id).classflowStudentId, studentId);
        assert.equal((await getClassFlowTeacher(legacyTeacher)).students.find((s) => s.uid === created._id)?.classflowStudentId, undefined);
        const waiting = await classicAdmin.get(url);
        assert.equal(waiting.status, 200);
        assert.match(waiting.text, /正在等待 ClassFlow 确认对应/);
        assert(!waiting.text.includes('已对应原有 ClassFlow 学员档案'));
        assert(!waiting.text.includes(learnerPassword));

        confirm = true;
        await users.coll.updateOne({ _id: created._id }, { $set: { 'classFlowRosterDelivery.nextAttemptAt': new Date(0) } });
        await deliverClassFlowRosters(created._id);
        assert.equal((await account()).classFlowRosterDelivery, undefined);
        const completed = await classicAdmin.get(url);
        assert.equal(completed.status, 200);
        assert.match(completed.text, /已对应原有 ClassFlow 学员档案/);
        assert(completed.text.includes(created.uname));
        const previousEvents = received.length;
        assert.equal((await post(classicAdmin, url, { ...fields, uname: 'do_not_create' })).status, 200);
        assert.equal(received.length, previousEvents);
        assert.equal(await users.coll.countDocuments({ uname: 'do_not_create' }), 0);
        const notices = received.filter((r) => r.path.endsWith('/roster-changed'));
        assert(notices.length >= 2);
        for (const r of notices) assert.deepEqual(r.body, { sub: String(legacyOwner), studentId, uid: created._id });
        assert(received.every((r) => r.authenticated));
        assert(!JSON.stringify(received).includes(learnerPassword));
        console.log('PASS domain-prefixed administrator shortcut, GET-only verification, teacher/domain isolation, idempotent creation, retry after disconnected delivery, verified confirmation and credential isolation');
    } finally {
        if (originalOrigin === undefined) delete process.env.CLASSFLOW_INTERNAL_ORIGIN;
        else process.env.CLASSFLOW_INTERNAL_ORIGIN = originalOrigin;
        await new Promise((resolve) => service.close(resolve));
    }
};
