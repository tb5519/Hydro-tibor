require('@hydrooj/register');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { MongoClient } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { parseTrtcRoomUsage, TrtcUsageQueue, trtcUsageSettings } = require('../packages/hydrooj/src/lib/platform_trtc_usage');

const header = 'RoomId,Audio,SD,hd,FullHD,2K,4K';
const sample = '\uFEFF' + header + '\r\n"obo,name",1,2,3,4,5,6\r\n"obo,name",2,0,0,0,0,1\r\n';
let server; let mongo;
before(async () => {
    server = await MongoMemoryServer.create();
    mongo = await MongoClient.connect(server.getUri());
});
after(async () => { await mongo?.close(); await server?.stop(); });

test('reads inline official seconds per room, never treats an unsupported payload as zero', () => {
    const parsed = parseTrtcRoomUsage(sample);
    assert.deepEqual(parsed['obo,name'], { audio: 3, sd: 2, hd: 3, fullHd: 4, twoK: 5, fourK: 7 });
    assert.deepEqual(Object.keys(parseTrtcRoomUsage(header)), []);
    for (const invalid of ['', 'https://example.invalid/file.csv', header + '\nbad,1,,3,4,5,6', 'RoomId,Audio\ntest,4']) {
        assert.throws(() => parseTrtcRoomUsage(invalid));
    }
});

test('keeps application signing keys distinct from cloud query credentials', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trtc-usage-settings-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'trtc.json');
    fs.writeFileSync(file, JSON.stringify({ sdkAppId: 123, secretKey: 'test-app-key' }));
    assert.equal(trtcUsageSettings({}, file).credentials, undefined);
    const api = { secretId: 'test-id', secretKey: 'test-api-secret', token: 'test-token' };
    fs.writeFileSync(file, JSON.stringify({ sdkAppId: 123, secretKey: 'test-app-key', cloudApi: api }));
    assert.deepEqual(trtcUsageSettings({}, file), { sdkAppId: 123, credentials: api });
    assert.equal(trtcUsageSettings({ TENCENTCLOUD_SECRET_ID: 'only-id' }, file).credentials, undefined);
});

test('matches padded production room IDs in stored daily reports and new CSV responses', async () => {
    const coll = mongo.db().collection('padded-rooms');
    const id = 'obo_' + '4'.repeat(32);
    const csv = header + '\n' + id + '\t,60,2,0,0,0,0\n' + id + ',5,0,0,0,0,0\n';
    const now = Date.parse('2026-12-05T03:00Z');
    const worker = new TrtcUsageQueue(coll, () => ({ sdkAppId: 134, credentials: { secretId: 'id', secretKey: 'test' } }),
        async () => Response.json({ Response: { Data: csv } }), () => now);
    await coll.insertOne({ _id: '134:2026-12-01', rooms: Object.entries(parseTrtcRoomUsage(csv)), asOf: new Date(now),
        refreshAfter: new Date(now + 60000) });
    await worker.get('2026-12-02');
    await worker.processNext();
    for (const date of ['2026-12-01', '2026-12-02']) {
        const result = await worker.get(date);
        assert.equal(result.status, 'ok');
        assert.deepEqual(Object.keys(result.rooms), [id]);
        assert.equal(result.rooms[id].audio, 65);
        assert.equal(result.rooms[id].sd, 2);
    }
});

test('queues Beijing dates, shares the 15-second limit across workers/apps and retains results across restarts', async () => {
    const coll = mongo.db().collection('concurrency');
    const send = []; const credentials = { secretId: 'test-id', secretKey: 'query-secret', token: 'temporary-token' };
    const fetchUsage = async (url, options) => {
        assert.equal(url, 'https://trtc.tencentcloudapi.com/');
        assert.equal(options.headers['X-TC-Action'], 'DescribeTrtcRoomUsage');
        assert.equal(options.headers['X-TC-Version'], '2019-07-22');
        assert.equal(options.headers['X-TC-Region'], 'ap-guangzhou');
        assert.equal(options.headers['X-TC-Token'], 'temporary-token');
        // Independent vectors from Tencent's Python SDK, tencentcloud-sdk-python-common 3.1.221.
        const signatures = ['a6c7f513676b61783151f1267ce657465d8295b5cc127909e218592b23eba7e7',
            '1d586bd8415f559f05646055b5d76a59c8d996fc0c6bcb9d45524cc7623c0875'];
        assert.equal(options.headers.Authorization, 'TC3-HMAC-SHA256 Credential=test-id/2026-12-01/trtc/tc3_request, SignedHeaders=content-type;host, Signature=' + signatures[send.length]);
        assert.equal(options.redirect, 'error');
        send.push(JSON.parse(options.body));
        return Response.json({ Response: { Data: sample } });
    };
    let now = Date.parse('2026-12-01T17:30Z'); // 12/02 01:30 in Beijing.
    const worker = () => new TrtcUsageQueue(coll, () => ({ sdkAppId: 134, credentials }), fetchUsage, () => now);
    const a = worker(); const b = worker();
    assert.match((await a.get('2026-12-02', 222)).reason, /排队/);
    await Promise.all([a.get('2026-12-01'), b.get('2026-12-01')]);
    assert.equal(send.length, 0);
    await Promise.all([a.processNext(), b.processNext()]);
    assert.equal(send.length, 1);
    assert.deepEqual(send[0], { SdkAppid: 222, StartTime: '2026-12-02 00:00', EndTime: '2026-12-02 01:30' });
    now += 14999;
    await a.processNext();
    assert.equal(send.length, 1);
    now += 1;
    await b.processNext();
    assert.deepEqual(send[1], { SdkAppid: 134, StartTime: '2026-12-01 00:00', EndTime: '2026-12-02 00:00' });
    const result = await worker().get('2026-12-02', 222);
    assert.equal(result.status, 'ok');
    assert.equal(result.rooms['obo,name'].fullHd, 4);
    assert.equal(result.sdkAppId, 222);
    assert.equal(result.asOf.toISOString(), '2026-12-01T17:30:00.000Z');
    assert.match((await b.get('2026-08-01')).reason, /三个月/);
    assert.match((await b.get('2026-12-05')).reason, /尚无/);
    assert.match((await b.get('2026-02-31')).reason, /日期无效/);
    assert.equal(await coll.countDocuments(), 3);
    now += 6 * 60000;
    const denied = new TrtcUsageQueue(coll, () => ({ sdkAppId: 222, credentials }),
        async () => Response.json({ Response: { Error: { Code: 'UnauthorizedOperation' } } }), () => now);
    assert.equal((await denied.get('2026-12-02')).status, 'ok', 'shows the last confirmed data during refresh');
    await denied.processNext();
    assert.deepEqual((await denied.get('2026-12-02')).rooms, result.rooms, 'failed refresh preserves confirmed usage');
    now += 125 * 86400000;
    assert.equal((await worker().get('2026-12-02', 222)).status, 'ok', 'last successful daily usage survives the vendor lookup window');
    assert.equal((await coll.findOne({ _id: '222:2026-12-02' })).purgeAt, undefined);
});

test('missing credentials, denial, throttling, and invalid data surface as unavailable and remain retryable', async () => {
    const coll = mongo.db().collection('errors');
    let now = Date.parse('2026-12-04T02:45Z'); let config = { sdkAppId: 134 };
    let payload; let requests = 0;
    const worker = new TrtcUsageQueue(coll, () => config, async () => {
        requests++; return Response.json({ Response: payload });
    }, () => now);
    assert.match((await worker.get('2026-12-02')).reason, /凭证/);
    assert.equal(await coll.countDocuments(), 0);
    config = { ...config, credentials: { secretId: 'test-id', secretKey: 'test-secret' } };
    for (const [value, reason] of [
        [{ Error: { Code: 'UnauthorizedOperation' } }, /权限/],
        [{ Error: { Code: 'OperationDenied.FreqOverLimit' } }, /限频/],
        [{ Data: 'unexpected' }, /暂不可用/],
    ]) {
        payload = value;
        assert.match((await worker.get('2026-12-02')).reason, /排队/);
        await worker.processNext();
        const result = await worker.get('2026-12-02');
        assert.equal(result.status, 'unavailable'); assert.match(result.reason, reason);
        if (value.Error?.Code === 'OperationDenied.FreqOverLimit') {
            assert.equal(+(await coll.findOne({ _id: '134:2026-12-02' })).dueAt, now + 60000);
        }
        assert.equal(result.rooms, undefined);
        now += 60000;
    }
    payload = { Data: header };
    await worker.get('2026-12-02');
    await worker.processNext();
    const result = await worker.get('2026-12-02');
    assert.equal(result.status, 'ok'); assert.deepEqual(Object.keys(result.rooms), []);
    assert.equal(requests, 4);
});
