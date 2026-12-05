const assert = require('node:assert/strict');
const { test } = require('node:test');
require('@hydrooj/register');
const { roomUsage, platformUsageRange } = require('../packages/hydrooj/src/lib/platform_lesson_usage');
const MIN = 60000;
const span = (a, b) => ({ startAt: new Date(a * MIN), endAt: new Date(b * MIN) });
const observed = (uid, a, b, media = {}) => ({ uid, ...span(a, b), directAv: false, trtcAv: false,
    trtcScreen: false, trtcJoined: false, trtcCameraPixels: 0, trtcScreenPixels: 0, legacyAv: false, ...media });

test('one actual hour with direct AV, concurrent Tencent screen, then fallback; no double counting', () => {
    const sessions = [span(0, 35), span(30, 60)];
    const media = [
        observed(2, 0, 40, { directAv: true }), observed(3, 0, 20, { directAv: true }),
        observed(3, 20, 40, { directAv: true, trtcScreen: true, trtcJoined: true, trtcScreenPixels: 1920 * 1080 }),
        ...[2, 3].map(uid => observed(uid, 40, 60, { trtcAv: true, trtcJoined: true, trtcCameraPixels: 640 * 480 })),
    ];
    const r = roomUsage(sessions, media, 0, 60 * MIN);
    assert.deepEqual([r.classCount, r.classMinutes, r.directMinutes, r.tencentMinutes, r.unknownMinutes], [1, 60, 40, 20, 0]);
    assert.equal(r.tencentResourceMinutes, 20 * 9 + 20 * 2 * 2);
    assert.equal(r.localEstimatePartial, false);
});
test('coverage gaps, overlapping replacement sockets, two subscribed streams, and no extrapolation', () => {
    const r = roomUsage([span(0, 12)], [
        observed(2, 1, 10, { trtcJoined: true }), observed(2, 3, 8, { trtcJoined: true, trtcAv: true,
            trtcCameraPixels: 1280 * 720, trtcScreenPixels: 1920 * 1080 }), observed(3, 0, 5),
    ], 2 * MIN, 11 * MIN);
    assert.equal(r.classMinutes, 9);
    assert.equal(r.tencentMinutes, 5);
    assert.equal(r.tencentResourceMinutes, 5 * (4 + 9) + 3);
    assert.equal(r.unknownMinutes, 4);
    assert(r.localEstimatePartial);
});
test('unknown history or image size has no invented quota, plain snapshots cost zero, solo TRTC time incurs quota', () => {
    const old = roomUsage([span(0, 1)], [], 0, MIN);
    assert.equal(old.tencentResourceMinutes, null);
    assert.equal(old.unknownMinutes, 1);
    const noPixels = roomUsage([], [observed(2, 0, 1, { trtcJoined: true, trtcScreenPixels: -1 })], 0, MIN);
    assert.equal(noPixels.tencentResourceMinutes, null);
    assert(noPixels.localEstimatePartial);
    const solo = roomUsage([], [observed(2, 0, 1, { trtcJoined: true })], 0, MIN);
    assert.equal(solo.classCount, 0);
    assert.equal(solo.tencentResourceMinutes, 1);
    const direct = roomUsage([span(0, 1)], [observed(2, 0, 1, { directAv: true }), observed(3, 0, 1, { directAv: true })], 0, MIN);
    assert.equal(direct.tencentResourceMinutes, 0);
});
test('date ranges include the entire last Beijing date, with today capped at the clock', () => {
    const now = +new Date('2026-12-04T17:00:00Z');
    const r = platformUsageRange(undefined, undefined, now);
    assert.equal(r.dateFrom, '2026-12-01'); assert.equal(r.dateTo, '2026-12-05'); assert.equal(r.end, now);
    assert.equal(platformUsageRange('2026-12-04', '2026-12-04', now).end, +new Date('2026-12-04T16:00:00Z'));
    for (const bad of ['2026-02-31', '2026-12-06', 'hello']) assert.throws(() => platformUsageRange('2026-12-01', bad, now));
});
