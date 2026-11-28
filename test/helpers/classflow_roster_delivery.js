const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');

module.exports = async function checkRosterDelivery({ users, teacher, pupil }) {
    const { deliverClassFlowRosters } = require('../../packages/hydrooj/src/model/classflow_delivery');
    const received = [];
    let confirm = false;
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        received.push({ method: req.method, path: req.url, body: JSON.parse(body),
            authenticated: req.headers.authorization === `Bearer ${process.env.CLASSFLOW_SHARED_SECRET}` });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: confirm }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const previousOrigin = process.env.CLASSFLOW_INTERNAL_ORIGIN;
    process.env.CLASSFLOW_INTERNAL_ORIGIN = `http://127.0.0.1:${server.address().port}`;
    const read = () => users.coll.findOne({ _id: pupil }, { projection: { classFlowRosterDelivery: 1 } });
    try {
        await users.coll.updateOne({ _id: pupil }, { $set: {
            classFlowRosterDelivery: { teacherUid: teacher, attempts: 0, nextAttemptAt: new Date(0) },
        } });
        await deliverClassFlowRosters();
        const pending = (await read()).classFlowRosterDelivery;
        assert.equal(pending.attempts, 1);
        assert(pending.nextAttemptAt > new Date());
        confirm = true;
        await deliverClassFlowRosters();
        assert.equal(received.length, 1);
        // A previous process stopped after taking the lease. Two new workers see
        // the same overdue learner notification and only one can acknowledge it.
        await users.coll.updateOne({ _id: pupil }, { $set: {
            'classFlowRosterDelivery.lease': 'previous-process',
            'classFlowRosterDelivery.nextAttemptAt': new Date(0),
        } });
        await Promise.all([deliverClassFlowRosters(), deliverClassFlowRosters()]);
        assert.equal((await read()).classFlowRosterDelivery, undefined);
        const expected = { method: 'POST', path: '/onebyone/internal/roster-changed', body: { sub: String(teacher) }, authenticated: true };
        assert.deepEqual(received, [expected, expected]);
        console.log('PASS roster notification retry, unconfirmed response, expired lease and concurrent workers');
    } finally {
        await users.coll.updateOne({ _id: pupil }, { $unset: { classFlowRosterDelivery: '' } });
        if (previousOrigin === undefined) delete process.env.CLASSFLOW_INTERNAL_ORIGIN;
        else process.env.CLASSFLOW_INTERNAL_ORIGIN = previousOrigin;
        await new Promise((resolve) => server.close(resolve));
    }
};
