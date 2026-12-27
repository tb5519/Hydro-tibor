const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { build, buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
let playwright;
for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
    try { playwright = require(location); break; } catch { /* Local test runtime. */ }
}
const executablePath = [process.env.HERO_CHROMIUM_PATH, playwright?.chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find(file => file && fs.existsSync(file));

let browser; let adapters; let recorder;
before(async () => {
    assert(executablePath, 'Chromium is required for Scratch latency checks');
    const options = { absWorkingDir: root, bundle: true, write: false, format: 'iife', platform: 'browser',
        loader: { '.css': 'empty', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"production"' } };
    adapters = buildSync({ ...options, globalName: 'Frames', entryPoints: ['packages/ui-default/components/live_share/frames.ts'] }).outputFiles[0].text;
    recorder = (await build({ ...options, entryPoints: ['packages/ui-default/components/live_share/frame_capture.ts'],
        plugins: [{ name: 'capture-only', setup(builder) {
            builder.onResolve({ filter: /^\.\/vendor$/ }, args => args.importer.endsWith('/mirror.ts')
                ? { path: path.join(root, 'packages/ui-default/components/live_share/capture_vendor.js') } : undefined);
        } }],
    })).outputFiles[0].text;
    browser = await playwright.chromium.launch({ executablePath, headless: true });
});
after(async () => browser?.close());

async function fixture(t) {
    const page = await browser.newPage();
    t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://scratch-latency.test/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/capture.js') return route.fulfill({ contentType: 'application/javascript', body: recorder });
        const body = url.pathname === '/scratch-editor/editor.html'
            ? '<svg width="500" height="300"><path id="block" stroke="blue"/></svg><output>0</output><script src="/capture.js"></script>'
            : '<iframe sandbox="allow-scripts" width="520" height="350" src="/scratch-editor/editor.html#channel=latency-scratch"></iframe><div id="teacher"></div>';
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' + body });
    });
    await page.goto('https://scratch-latency.test/');
    await page.addScriptTag({ content: adapters });
    await page.evaluate(() => {
        window.statuses = []; window.sequences = []; window.buffered = 0; window.sentStale = false;
        const common = { pageId: 'scratch-latency', onStatus: message => statuses.push(message) };
        const viewer = Frames.attachViewerFrames({ ...common, container: document.querySelector('#teacher'),
            getNodeRect: () => ({ x: 550, y: 0, width: 520, height: 350 }) });
        Frames.attachSourceFrames({ ...common, getBufferedAmount: () => window.buffered, send(data) {
            const packet = data.packet;
            if (packet && JSON.stringify(packet).includes('stale-step')) window.sentStale = true;
            if (packet && (packet.type !== 'rrweb-chunk' || packet.index === 0)) {
                for (let i = 0; i < (packet.events?.length || 1); i++) sequences.push(packet.sequence + i);
            }
            viewer.receive(data);
        } });
    });
    const child = page.frames().find(frame => frame.url().includes('/scratch-editor/editor.html'));
    const replay = page.frameLocator('#teacher iframe');
    await replay.locator('output').waitFor({ timeout: 5000 });
    await child.evaluate(() => {
        window.addEventListener('message', ({ source, data }) => {
            if (source === parent && data?.type === 'live-share-capture' && data.action === 'flow') {
                window.blocked = data.blocked;
            }
        });
    });
    async function setBlocked(blocked) {
        const start = await page.evaluate(value => { window.buffered = value ? 256 * 1024 : 0; return Date.now(); }, blocked);
        await child.waitForFunction(value => window.blocked === value, blocked, { timeout: 3000 });
        return start;
    }
    async function checkDelivery() {
        const { statuses, sequences } = await page.evaluate(() => ({ statuses, sequences }));
        assert(sequences.length > 1);
        assert.deepEqual(sequences, Array.from({ length: sequences.length }, (_, i) => i + 1));
        assert(statuses.every(message => message === '画面已同步'), statuses.join(', '));
        assert.deepEqual(errors, []);
        return statuses.length;
    }
    return { page, child, replay, checkDelivery, setBlocked };
}

// Approx. 18 KiB per SVG mutation. Two changes will not fit in a 32 KiB
// batch. A fixed 150 ms pause used to add ~3 s of lag even at 210 KiB/s.
async function updateSvg(child, count, interval) {
    return child.evaluate(async ({ count, interval }) => {
        const block = document.querySelector('#block');
        const output = document.querySelector('output');
        for (let i = 1; i <= count; i++) {
            await new Promise(resolve => setTimeout(resolve, interval));
            block.setAttribute('d', 'M0 ' + i + ' ' + 'l1 0 l-1 0 '.repeat(1650));
            output.firstChild.nodeValue = String(i);
        }
        return { lastChange: Date.now(), finalPath: block.getAttribute('d') };
    }, { count, interval });
}

async function waitForReplay(page, text, start) {
    const result = await page.waitForFunction(({ text, start }) => {
        const output = document.querySelector('#teacher iframe')?.contentDocument?.querySelector('output');
        return output?.textContent === text && Date.now() - start;
    }, { text, start }, { timeout: 8000 });
    return result.jsonValue();
}

test('Scratch SVG changes below the relay bandwidth keep up with the learner', { timeout: 30000 }, async t => {
    const { page, child, replay, checkDelivery } = await fixture(t);
    const { lastChange, finalPath } = await updateSvg(child, 48, 85);
    const lag = await waitForReplay(page, '48', lastChange);
    assert.equal(await replay.locator('#block').getAttribute('d'), finalPath);
    assert.equal(await checkDelivery(), 1, 'normal traffic should not need replacement snapshots');
    t.diagnostic(`Last SVG change reached the teacher after ${lag} ms`);
    assert(lag < 1500, `the teacher was still replaying stale SVG changes ${lag} ms after the learner stopped`);
});

test('Scratch resumes at the latest block tree after the upload queue drains', { timeout: 20000 }, async t => {
    const { page, child, replay, checkDelivery, setBlocked } = await fixture(t);
    await setBlocked(true);
    const before = await page.evaluate(() => sequences.length);
    await child.evaluate(async () => {
        const svg = document.querySelector('svg');
        const output = document.querySelector('output');
        for (let i = 0; i < 22; i++) {
            svg.innerHTML = `<g id="stale-step-${i}"><path d="M10 ${i} H90"/></g>`;
            output.firstChild.nodeValue = 'stale-step-' + i;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        svg.innerHTML = '<g id="sprite"><path id="latest" d="M0 0 L40 90 Z"/></g>';
        output.firstChild.nodeValue = '最后一步';
    });
    assert.equal(await page.evaluate(() => sequences.length), before, 'the blocked socket must not keep receiving changes');
    assert.equal(await replay.locator('output').textContent(), '0');
    const resumed = await setBlocked(false);
    const lag = await waitForReplay(page, '最后一步', resumed);
    assert.equal(await page.evaluate(() => sentStale), false, 'no stale structural deltas should follow recovery');
    assert.equal(await replay.locator('#sprite > #latest').getAttribute('d'), 'M0 0 L40 90 Z');
    assert.equal(await replay.locator('#block').count(), 0);
    assert.equal(await checkDelivery(), 2, 'resume with a single replacement snapshot');
    t.diagnostic(`Recovered the latest Scratch state ${lag} ms after upload resumed`);
    assert(lag < 1500);
    await child.evaluate(() => {
        document.querySelector('#latest').setAttribute('d', 'M40 20 H80');
        document.querySelector('output').firstChild.nodeValue = '恢复后继续';
    });
    await waitForReplay(page, '恢复后继续', resumed);
    assert.equal(await replay.locator('#sprite > #latest').getAttribute('d'), 'M40 20 H80');
    assert.equal(await checkDelivery(), 2, 'subsequent changes should use the new node IDs');
});

test('a small Scratch edit after an upload stall reuses the existing tree', { timeout: 15000 }, async t => {
    const { page, child, replay, checkDelivery, setBlocked } = await fixture(t);
    await setBlocked(true);
    const before = await page.evaluate(() => sequences.length);
    await child.evaluate(() => {
        document.querySelector('#block').setAttribute('d', 'M10 50 H100');
        document.querySelector('output').firstChild.nodeValue = '移动一步';
    });
    // Hold the socket past the point at which a large backlog requires a new tree.
    await page.waitForTimeout(2000);
    assert.equal(await page.evaluate(() => sequences.length), before);
    assert.equal(await replay.locator('output').textContent(), '0');
    const resumed = await setBlocked(false);
    const lag = await waitForReplay(page, '移动一步', resumed);
    assert.equal(await replay.locator('#block').getAttribute('d'), 'M10 50 H100');
    assert.equal(await checkDelivery(), 1, 'one small edit should not force a full Scratch reload');
    t.diagnostic(`Recovered the small SVG edit ${lag} ms after upload resumed`);
    assert(lag < 1500);
});

test('sustained Scratch overload skips outdated frames without losing the final SVG', { timeout: 20000 }, async t => {
    const { page, child, replay, checkDelivery } = await fixture(t);
    const { lastChange, finalPath } = await updateSvg(child, 145, 20);
    const lag = await waitForReplay(page, '145', lastChange);
    assert.equal(await replay.locator('#block').getAttribute('d'), finalPath);
    assert(await checkDelivery() >= 2, 'the recorder should catch up with a fresh snapshot');
    t.diagnostic(`Last overloaded SVG change reached the teacher after ${lag} ms`);
    assert(lag < 2500, `the teacher was still replaying old changes ${lag} ms after input stopped`);
});
