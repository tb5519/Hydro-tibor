const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');

module.exports = async function checkStudentCalendar({ anonymous, teacher, teacherId, pupil, otherStudent, pupilId, otherPupilId, secret }) {
    const path = '/classflow/my-schedule';
    const month = '2030-01';
    const empty = { available: false, month, timeZone: 'Asia/Shanghai', nextLesson: null, lessons: [] };
    const event = { startAt: '2030-01-09T02:00:00Z', endAt: '2030-01-09T03:00:00Z', title: '小组课' };
    const received = [];
    let unavailable = false;
    let scheduledDuration = 130;
    let scheduledEndAt;
    const upstream = createServer(async (req, res) => {
        let serialized = '';
        for await (const chunk of req) serialized += chunk;
        const body = JSON.parse(serialized);
        received.push({ method: req.method, path: req.url, body, signed: req.headers.authorization === `Bearer ${secret}` });
        res.writeHead(unavailable ? 503 : 200, { 'Content-Type': 'application/json' });
        if (req.url === '/onebyone/internal/next-student-lesson-duration') {
            res.end(JSON.stringify({ durationMinutes: scheduledDuration, scheduledEndAt, privateNote: 'do not return' }));
            return;
        }
        const result = body.uid === pupilId ? { ...empty, available: true,
            nextLesson: { ...event, internalMemo: 'private' },
            lessons: [{ ...event, status: 'scheduled', classmates: ['private'] }] } : empty;
        res.end(JSON.stringify(result));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const previous = process.env.CLASSFLOW_INTERNAL_ORIGIN;
    process.env.CLASSFLOW_INTERNAL_ORIGIN = `http://127.0.0.1:${upstream.address().port}`;
    try {
        const guest = await anonymous.get(path);
        assert.equal(guest.status, 302);
        assert.match(guest.headers.location, /\/login[?]/);
        const filtered = await pupil.get(path).redirects(3).query({ month, uid: otherPupilId });
        assert.equal(filtered.status, 400, filtered.headers.location || filtered.text.slice(0, 120));
        assert.equal((await pupil.get(path).redirects(3).query({ month: '2030-13' })).status, 400);
        assert.equal(received.length, 0);

        const own = await pupil.get(path).redirects(3).query({ month });
        assert.equal(own.status, 200);
        assert.match(own.headers['cache-control'], /no-store/);
        assert.deepEqual(own.body, { ...empty, available: true, nextLesson: event, lessons: [{ ...event, status: 'scheduled' }] });
        const other = await otherStudent.get(path).redirects(3);
        assert.equal(other.status, 200);
        assert.deepEqual(other.body, empty);
        assert.deepEqual(received, [
            { method: 'POST', path: '/onebyone/api/student-calendar', body: { uid: pupilId, month }, signed: true },
            { method: 'POST', path: '/onebyone/api/student-calendar', body: { uid: otherPupilId }, signed: true },
        ]);

        delete process.env.CLASSFLOW_SHARED_SECRET;
        try {
            const disabled = await pupil.get(path).redirects(3).query({ month });
            assert.equal(disabled.status, 200);
            assert.deepEqual(disabled.body, empty);
            assert.equal(received.length, 2);
        } finally {
            process.env.CLASSFLOW_SHARED_SECRET = secret;
        }

        unavailable = true;
        const offline = await pupil.get(path).redirects(3).query({ month });
        assert.equal(offline.status, 503);
        assert.match(offline.headers['cache-control'], /no-store/);
        assert.equal(offline.body.error, 'calendar_unavailable');
        console.log('PASS authenticated learners get only their own calendar, private fields removed, month validation and retryable service outage');

        const durationPath = '/d/class-a/lesson';
        const query = { studentUid: pupilId };
        const beforeAuthorization = received.length;
        assert.equal((await pupil.get(durationPath).query(query)).status, 403);
        assert.equal((await teacher.get(durationPath).query({ studentUid: otherPupilId })).status, 403);
        assert.equal((await teacher.get(durationPath).query({ studentUid: 'wrong' })).status, 400);
        assert.equal(received.length, beforeAuthorization);

        assert.deepEqual((await teacher.get(durationPath).query(query)).body, { durationMinutes: null });
        unavailable = false;
        const duration = await teacher.get(durationPath).query(query);
        assert.equal(duration.status, 200);
        assert.match(duration.headers['cache-control'], /private, no-store/);
        assert.deepEqual(duration.body, { durationMinutes: 130 });
        assert.deepEqual(received.at(-1), { method: 'POST', path: '/onebyone/internal/next-student-lesson-duration',
            body: { sub: String(teacherId), uid: pupilId }, signed: true });
        for (const value of [null, '90', 0, 1441]) {
            scheduledDuration = value;
            assert.deepEqual((await teacher.get(durationPath).query(query)).body, { durationMinutes: null });
        }
        console.log('PASS classroom suggestions use the authorized teacher and learner, return only a valid duration, and fall back when unavailable');

        scheduledDuration = 130;
        scheduledEndAt = new Date(Date.now() + 55 * 60_000).toISOString();
        const suggestion = (await teacher.get(durationPath).query(query)).body;
        assert.equal(suggestion.durationMinutes, 130);
        assert.match(suggestion.scheduleEndToken, /^[a-f0-9]{48}$/);
        assert.deepEqual(Object.keys(suggestion).sort(), ['durationMinutes', 'scheduleEndToken']);
        const origin = new URL(process.env.CLASSFLOW_ISSUER);
        const tabId = 'lesson-schedule-countdown-teacher';
        async function post(pathname, body, agent = teacher) {
            const response = await agent.post(pathname).set('Host', origin.host).set('Origin', origin.origin).send(body);
            assert.equal(response.status, 200, response.text.slice(0, 240));
            return response.body.lesson;
        }
        const start = { operation: 'create', studentUid: pupilId, tabId, durationMinutes: 130 };
        const manual = await post(durationPath, start);
        assert.equal(manual.scheduledEndAt, undefined);
        await post(durationPath, { operation: 'end', lessonId: manual._id });
        const edited = await post(durationPath, { ...start, durationMinutes: 131, scheduleEndToken: suggestion.scheduleEndToken });
        assert.equal(edited.scheduledEndAt, undefined);
        await post(durationPath, { operation: 'end', lessonId: edited._id });
        const timed = await post(durationPath, { ...start, scheduleEndToken: suggestion.scheduleEndToken });
        assert.equal(timed.scheduledEndAt, scheduledEndAt);
        assert.equal(Date.parse(timed.endAt) - Date.parse(timed.startAt), 130 * 60_000);
        const rejoined = await post(`${durationPath}/resume`, { tabId: 'lesson-schedule-teacher-refreshed' });
        assert.equal(rejoined.scheduledEndAt, scheduledEndAt);
        const inbox = await pupil.get(`${durationPath}/inbox`);
        assert.equal(inbox.status, 200, inbox.text.slice(0, 240));
        const invitation = inbox.body.lessons.find((lesson) => lesson._id === timed._id);
        assert.ok(invitation);
        assert.equal(invitation.scheduledEndAt, undefined);
        const joined = await post(durationPath, { operation: 'join', lessonId: timed._id, tabId: 'lesson-schedule-countdown-pupil', studentConfirmed: true }, pupil);
        assert.equal(joined.scheduledEndAt, scheduledEndAt);
        const resumed = await post(`${durationPath}/resume`, { tabId: 'lesson-schedule-pupil-refreshed' }, pupil);
        assert.equal(resumed.scheduledEndAt, scheduledEndAt);
        assert.equal(resumed.endAt, timed.endAt);
        assert.equal((await post(durationPath, { operation: 'end', lessonId: timed._id })).scheduledEndAt, undefined);
        console.log('PASS an unedited ClassFlow suggestion preserves its absolute finish for both joined participants, including after a refresh');
    } finally {
        if (previous === undefined) delete process.env.CLASSFLOW_INTERNAL_ORIGIN;
        else process.env.CLASSFLOW_INTERNAL_ORIGIN = previous;
        await new Promise((resolve) => upstream.close(resolve));
    }
};

module.exports.checkPreview = async function checkSchedulePreview({ request, httpServer, users, teacherUid, pupilUid, systemPupilUid, password, secret, params }) {
    const month = '2030-01';
    const snapshot = { available: true, month, timeZone: 'Asia/Shanghai',
        nextLesson: { startAt: '2030-01-10T08:00:00Z', endAt: '2030-01-10T09:00:00Z', title: '一对一课程' }, lessons: [] };
    const recipients = [];
    const service = createServer(async (req, res) => {
        let content = '';
        for await (const chunk of req) content += chunk;
        const payload = JSON.parse(content);
        if (req.url !== '/onebyone/api/student-calendar' || req.headers.authorization !== 'Bearer ' + secret) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
        }
        recipients.push(payload.uid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([pupilUid, systemPupilUid].includes(payload.uid) ? snapshot : { ...snapshot, available: false }));
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const originalOrigin = process.env.CLASSFLOW_INTERNAL_ORIGIN;
    process.env.CLASSFLOW_INTERNAL_ORIGIN = 'http://127.0.0.1:' + service.address().port;
    const browser = request.agent(httpServer);
    try {
        assert.equal((await browser.post('/login').send({ uname: 'legacy_classroom_owner', password })).status, 302);
        const own = await browser.get('/d/classic/classflow/my-schedule').query({ month });
        assert.equal(own.status, 200);
        assert.equal(own.body.available, false);
        // The teacher's home cannot request one of the roster accounts directly.
        assert.equal((await browser.get('/d/classic/classflow/my-schedule').query({ month, uid: pupilUid })).status, 400);
        assert.deepEqual(recipients, [teacherUid]);
        const switchAccount = await browser.post('/d/classic/account/' + pupilUid)
            .set('Origin', process.env.CLASSFLOW_ISSUER).set('Sec-Fetch-Site', 'same-origin');
        assert.equal(switchAccount.status, 302);
        assert.match(switchAccount.headers.location, /\/d\/classic\/user\//);
        for (const classroom of ['classic', 'system', 'legacy-alt']) {
            const home = await browser.get('/d/' + classroom + '/classflow/my-schedule').query({ month });
            assert.equal(home.status, 200, classroom + ': ' + home.text.slice(0, 160));
            assert.match(home.headers['cache-control'], /private, no-store/);
            assert.deepEqual(home.body, snapshot);
        }
        assert.deepEqual(recipients, [teacherUid, pupilUid, pupilUid, pupilUid]);
        assert.equal((await browser.get('/d/classic/classflow/my-schedule').query({ month, uid: teacherUid })).status, 400);
        // SSO and teacher-only mutations remain unavailable in a preview session.
        assert.equal((await browser.get('/manage/classflow')).status, 403);
        assert.equal((await browser.get('/classflow/student-management')).status, 403);
        assert.equal((await browser.get('/classflow/authorize').query(params)).status, 403);

        // A legacy pupil registered solely in the system/Python domain can be
        // previewed by the account manager through the usual verified switch.
        const systemPreview = request.agent(httpServer);
        assert.equal((await systemPreview.post('/login').send({ uname: 'legacy_classroom_owner', password })).status, 302);
        const switchUrl = '/d/system/account/' + systemPupilUid;
        const needPassword = await systemPreview.get(switchUrl);
        assert.equal(needPassword.status, 302);
        assert.match(needPassword.headers.location, /\/user\/sudo$/);
        const verified = await systemPreview.post(needPassword.headers.location).send({ password });
        assert.equal(verified.status, 302);
        assert.match(verified.headers.location, /\/account\//);
        assert.equal((await systemPreview.get(verified.headers.location)).status, 302);
        const systemHome = await systemPreview.get('/d/system/classflow/my-schedule').query({ month });
        assert.equal(systemHome.status, 200, systemHome.text.slice(0, 160));
        assert.deepEqual(systemHome.body, snapshot);

        await users.setAccountDisabled(teacherUid, true);
        assert.equal((await browser.get('/d/classic/classflow/my-schedule').query({ month })).status, 403);
        assert.equal((await systemPreview.get('/d/system/classflow/my-schedule').query({ month })).status, 403);
        assert.deepEqual(recipients, [teacherUid, pupilUid, pupilUid, pupilUid, systemPupilUid]);
        console.log('PASS teacher preview reads only the switched learner across classroom and system home; direct teacher and revoked-session isolation');
    } finally {
        await users.setAccountDisabled(teacherUid, false);
        if (originalOrigin === undefined) delete process.env.CLASSFLOW_INTERNAL_ORIGIN;
        else process.env.CLASSFLOW_INTERNAL_ORIGIN = originalOrigin;
        await new Promise((resolve) => service.close(resolve));
    }
};
