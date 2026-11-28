const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');

module.exports = async function checkStudentCalendar({ anonymous, pupil, otherStudent, pupilId, otherPupilId, secret }) {
    const path = '/classflow/my-schedule';
    const month = '2030-01';
    const empty = { available: false, month, timeZone: 'Asia/Shanghai', nextLesson: null, lessons: [] };
    const event = { startAt: '2030-01-09T02:00:00Z', endAt: '2030-01-09T03:00:00Z', title: '小组课' };
    const received = [];
    let unavailable = false;
    const upstream = createServer(async (req, res) => {
        let serialized = '';
        for await (const chunk of req) serialized += chunk;
        const body = JSON.parse(serialized);
        received.push({ method: req.method, path: req.url, body, signed: req.headers.authorization === `Bearer ${secret}` });
        res.writeHead(unavailable ? 503 : 200, { 'Content-Type': 'application/json' });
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
    } finally {
        if (previous === undefined) delete process.env.CLASSFLOW_INTERNAL_ORIGIN;
        else process.env.CLASSFLOW_INTERNAL_ORIGIN = previous;
        await new Promise((resolve) => upstream.close(resolve));
    }
};
