const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

const moduleFile = path.join(__dirname, '../packages/ui-default/components/live_share/whiteboard_eraser.ts');
const source = buildSync({ entryPoints: [moduleFile], write: false, format: 'cjs' }).outputFiles[0].text;
const geometry = { exports: {} };
new Function('module', source)(geometry);
const { clipInk, rectangleOutline, ellipseOutline } = geometry.exports;

function assertPaths(actual, expected) {
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < expected.length; i++) {
        assert.equal(actual[i].length, expected[i].length);
        expected[i].forEach(([x, y], j) => {
            assert.ok(Math.abs(actual[i][j][0] - x) < 1e-6);
            assert.ok(Math.abs(actual[i][j][1] - y) < 1e-6);
        });
    }
}

test('a stationary eraser splits a sparse line at its exact circular intersections', () => {
    assertPaths(clipInk([[[0, 0], [30, 0]]], [15, 4], [15, 4], 5), [
        [[0, 0], [12, 0]], [[18, 0], [30, 0]],
    ]);
    assert.equal(clipInk([[[0, 0], [30, 0]]], [15, 5], [15, 5], 5), null);
});

test('a fast sweeping eraser clips ink between pointer samples and includes its round end', () => {
    assertPaths(clipInk([[[0, 0], [100, 0]]], [50, -20], [50, 20], 5), [
        [[0, 0], [45, 0]], [[55, 0], [100, 0]],
    ]);
    assertPaths(clipInk([[[0, 0], [100, 0]]], [50, -10], [50, -4], 5), [
        [[0, 0], [47, 0]], [[53, 0], [100, 0]],
    ]);
});

test('repeated clipping preserves disconnected pieces and unaffected paths', () => {
    const initial = [[[0, 0], [100, 0]], [[0, 10], [100, 10]]];
    const first = clipInk(initial, [30, 0], [30, 0], 5);
    assertPaths(clipInk(first, [70, 0], [70, 0], 5), [
        [[0, 0], [25, 0]], [[35, 0], [65, 0]], [[75, 0], [100, 0]], [[0, 10], [100, 10]],
    ]);
});

test('fully covered dots and segments are removed at signed canvas coordinates', () => {
    const path = [[[5, -100]], [[6, -100], [10, -100]], [[30, -100]]];
    assertPaths(clipInk(path, [7, -100], [7, -100], 4), [[[30, -100]]]);
    assert.deepEqual(clipInk(path, [5, -100], [30, -100], 4), []);
});

test('an eraser touching a shape outline retains its other sides', () => {
    const rectangle = rectangleOutline(0, 0, 100, 60);
    assertPaths(clipInk([rectangle], [50, 0], [50, 0], 5), [
        [[0, 0], [45, 0]], [[55, 0], [100, 0], [100, 60], [0, 60], [0, 0]],
    ]);
    const ellipse = ellipseOutline(0, 0, 100, 60);
    assert.deepEqual(ellipse[0], ellipse.at(-1));
    assert.equal(clipInk([ellipse], [50, 30], [50, 30], 5), null);
    const remaining = clipInk([ellipse], [100, 30], [100, 30], 5);
    assert.equal(remaining.length, 1);
    assert.ok(remaining[0].some(([x]) => x < 1));
    assert.ok(remaining[0].every(([x, y]) => Math.hypot(x - 100, y - 30) >= 5 - 1e-6));
    assert.notDeepEqual(remaining[0][0], remaining[0].at(-1));
});
