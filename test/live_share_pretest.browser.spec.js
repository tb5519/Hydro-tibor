const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { before, after, it } = require('node:test');
const { build, transformSync } = require('esbuild');

let playwright;
for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
    try { playwright = require(location); break; } catch {}
}
const webkit = process.env.LIVE_SHARE_BROWSER === 'webkit';
const engine = webkit ? playwright?.webkit : playwright?.chromium;
const executablePath = (webkit ? [engine?.executablePath()] : [process.env.HERO_CHROMIUM_PATH, engine?.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')])
    .find((p) => p && fs.existsSync(p));
const root = path.resolve(__dirname, '..');
const protocol = { exports: {} };
vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, 'packages/hydrooj/src/lib/live_share.ts'), 'utf8'), {
    loader: 'ts', format: 'cjs',
}).code, { module: protocol, exports: protocol.exports, require, URL, Buffer });
let browser; let javascript;
before(async () => {
    assert(executablePath, 'Install Playwright and the selected browser');
    const result = await build({ stdin: { resolveDir: path.join(root, 'packages/ui-default/components'), loader: 'jsx', contents: `
        export * from './live_share/broadcast_adapters';
        export * from './live_share/editor';
        export * from './live_share/mirror';
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import DataInput from './scratchpad/DataInputComponent';
        function Pretest() {
            const [input, setInput] = useState('1\\n10');
            const [result, setResult] = useState('');
            window.fillSample = setInput;
            window.output = setResult;
            return <><DataInput title="输入" titleArt="inputTitle" value={input} onChange={setInput} />
                <DataInput title="输出" titleArt="outputTitle" html value={result} /></>;
        }
        export function mount() { createRoot(document.querySelector('#pretest')).render(<Pretest/>); }
    ` }, jsx: 'automatic', bundle: true, format: 'iife', globalName: 'Live', write: false, loader: { '.css': 'empty' },
        plugins: [{ name: 'browser-dependencies', setup(builder) {
            builder.onResolve({ filter: /^monaco-editor\/|^vj\// }, (args) => ({ path: args.path, namespace: 'test' }));
            builder.onLoad({ filter: /.*/, namespace: 'test' }, ({ path: module }) => ({ contents: module.startsWith('monaco-editor/')
                ? 'module.exports = window.monaco || {};'
                : 'export const load = async () => ({monaco:window.monaco}); export const request = {get:async()=>({}),post:async()=>({})};' }));
        } }],
    });
    javascript = result.outputFiles[0].text;
    browser = await engine.launch({ executablePath, headless: true });
});
after(async () => { await browser?.close(); });

for (const broadcast of [true, false]) it(`${broadcast ? 'broadcast' : 'shared editing'} displays the real pretest input and output across skin changes and resync`, {
    timeout: 30000,
}, async (t) => {
    const context = await browser.newContext({ viewport: { width: 960, height: 640 } });
    t.after(() => context.close());
    const source = await context.newPage(); const viewer = await context.newPage();
    const cssFolder = path.join(root, 'packages/ui-default/public');
    const css = path.join(cssFolder, fs.readdirSync(cssFolder).find((f) => /^theme-.*\.css$/.test(f)));
    await context.route('**/*', (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/theme.css') return route.fulfill({ path: css, contentType: 'text/css' });
        if (pathname === '/adapter.js') return route.fulfill({ body: javascript, contentType: 'application/javascript' });
        if (!['/source', '/viewer'].includes(pathname)) return route.abort();
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/theme.css"></head>
            <body>${pathname === '/source' ? `<div id="scratchpad" style="position:absolute;inset:60px auto auto 60px;width:780px;height:240px">
            <div class="scratchpad__coding-area" id="pretest" data-scratchpad-skin="true" style="display:flex;width:100%;height:100%;--scratchpad-reading-text:#d4e6f7;--scratchpad-reading-surface:#182332;--ui-v2-text:#d4e6f7;--ui-v2-surface:#182332"></div></div>
            <div data-private><textarea class="scratchpad__data-input">PRIVATE-PRETEST</textarea></div><textarea>PRIVATE-UNRELATED</textarea>`
            : '<div id="stage" style="position:absolute;inset:0"></div>'}
            <script src="/adapter.js"></script></body></html>` });
    });
    const errors = []; const packets = [];
    for (const page of [source, viewer]) page.on('pageerror', (error) => errors.push(error.message));
    await Promise.all([source.goto('http://localhost/source'), viewer.goto('http://localhost/viewer')]);
    await source.evaluate(() => Live.mount());
    const original = source.locator('#pretest textarea');
    const remote = viewer.locator('textarea[data-live-share-editor]');
    await original.waitFor();
    await viewer.evaluate((readOnly) => {
        const pageId = 'pretest-page-001'; const container = document.querySelector('#stage');
        window.outbox = [];
        if (readOnly) window.adapter = Live.attachBroadcastViewer({ pageId, container, sendDrawing: () => {} });
        else {
            const mirror = Live.attachViewerMirror({ pageId, container, sendCommand: () => {} });
            const editors = Live.attachViewerEditors({ pageId, container, getNodeRect: (id) => mirror.getEditorRect(id),
                send: (data) => window.outbox.push(['editor', data]) });
            window.adapter = { receive(kind, data) { (kind === 'mirror' ? mirror : editors).receive(data); } };
        }
    }, broadcast);
    await source.evaluate((readOnly) => {
        const pageId = 'pretest-page-001';
        window.outbox = [];
        const send = (kind, data) => { window.outbox.push([kind, data]); };
        if (readOnly) window.adapter = Live.attachBroadcastSource({ pageId, send });
        else {
            const editors = Live.attachSourceEditors({ pageId, send: (data) => send('editor', data) });
            const mirror = Live.attachSourceMirror({ pageId, send: (data) => send('mirror', data), sendAck: () => {} });
            window.adapter = { receive(kind, data) { editors.receive(data); }, snapshot() { editors.snapshot(); mirror.snapshot(); } };
        }
    }, broadcast);
    async function flush() {
        for (let i = 0; i < 3; i++) {
            await source.waitForTimeout(90);
            for (const [from, to] of [[source, viewer], [viewer, source]]) {
                const events = await from.evaluate(() => window.outbox.splice(0));
                packets.push(...events);
                for (const [kind, data] of events) if (kind === 'editor') {
                    protocol.exports.validateRelayData(from === source ? 'student' : 'teacher', kind, data, 'pretest-page-001');
                }
                if (events.length) await to.evaluate((batch) => batch.forEach(([kind, data]) => window.adapter.receive(kind, data)), events);
            }
        }
        assert.deepEqual(errors, []);
    }
    await flush();
    await remote.waitFor({ state: 'visible', timeout: 2500 });
    assert.equal(await remote.count(), 1);
    assert.equal(await remote.inputValue(), '1\n10');
    assert.equal(await remote.evaluate((n) => n.readOnly), broadcast);
    const color = (el) => el.evaluate((n) => getComputedStyle(n).color);
    const expected = await original.boundingBox(); const actual = await remote.boundingBox();
    for (const key of ['x', 'y', 'width', 'height']) assert(Math.abs(actual[key] - expected[key]) < 2, `${key}: ${actual[key]} vs ${expected[key]}`);
    assert.equal(await color(original), 'rgb(212, 230, 247)');
    assert.equal(await color(remote), await color(original));
    // The problem statement's sample button updates React state without a native input event.
    await source.evaluate(() => window.fillSample('3\n1 2 3'));
    await flush();
    assert.equal(await original.inputValue(), '3\n1 2 3');
    assert.equal(await remote.inputValue(), '3\n1 2 3');
    await original.fill('');
    await flush();
    assert.equal(await remote.inputValue(), '');
    await original.pressSequentially('2');
    await source.keyboard.insertText('\n12 34\n56 78');
    await source.evaluate(() => window.output('46\n134'));
    await flush();
    assert.equal(await remote.inputValue(), '2\n12 34\n56 78');
    assert.equal(await viewer.frameLocator('iframe').first().locator('.scratchpad__data-output pre').innerText({ timeout: 2000 }), '46\n134');
    if (!broadcast) {
        await remote.fill('4\n1024');
        await flush();
        assert.equal(await original.inputValue(), '4\n1024');
    }
    // Drop the last edit in transit. A fresh snapshot must restore it without further typing.
    await original.fill('7\n35 42');
    await source.waitForFunction(() => window.outbox.some(([, data]) => data.type === 'edit:update'), null, { timeout: 2000 });
    await source.evaluate(() => {
        window.outbox.length = 0;
        const pane = document.querySelector('#pretest');
        pane.style.setProperty('--scratchpad-reading-text', '#243852');
        pane.style.setProperty('--scratchpad-reading-surface', '#ffffff');
    });
    await flush();
    assert.equal(await color(remote), 'rgb(36, 56, 82)');
    await source.evaluate(() => window.adapter.snapshot());
    await flush();
    assert.equal(await remote.inputValue(), '7\n35 42');
    assert.doesNotMatch(JSON.stringify(packets), /PRIVATE-PRETEST|PRIVATE-UNRELATED/);
});
