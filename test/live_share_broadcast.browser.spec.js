const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { build } = require('esbuild');
const stylus = require('stylus');
const root = path.resolve(__dirname, '..');
let playwright;
for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
    try { playwright = require(location); break; } catch {}
}
const webkit = process.env.LIVE_SHARE_BROWSER === 'webkit';
const engine = webkit ? playwright?.webkit : playwright?.chromium;
const executablePath = (webkit ? [engine?.executablePath()] : [process.env.HERO_CHROMIUM_PATH, engine?.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')])
    .find((p) => p && fs.existsSync(p));
let browser; let server; let origin;
before(async () => {
    assert(executablePath, (webkit ? 'WebKit' : 'Chromium') + ' is required');
    const result = await build({ stdin: { resolveDir: path.join(root, 'packages/ui-default/components/live_share'), contents:
        "export * from './broadcast_adapters'; export { installBroadcastController } from './broadcast_controller'; export { createTeacherShareControls } from './share_controls';" },
        bundle: true, format: 'iife', globalName: 'Broadcast', write: false, loader: { '.css': 'empty' },
        plugins: [{ name: 'browser-dependencies', setup(builder) {
            builder.onResolve({ filter: /^monaco-editor\// }, () => ({ path: 'monaco', namespace: 'test' }));
            builder.onResolve({ filter: /^vj\// }, (args) => ({ path: args.path, namespace: 'test' }));
            builder.onLoad({ filter: /.*/, namespace: 'test' }, ({ path: module }) => ({ contents: module === 'monaco'
                ? 'module.exports = window.monaco || {};'
                : module.includes('monaco') ? 'export const load = async () => ({ monaco: window.monaco });'
                    : 'export const request = { get: async () => ({}), post: async () => ({}) };' }));
        } }],
    });
    const javascript = result.outputFiles[0].text;
    const css = stylus.render(fs.readFileSync(path.join(root, 'packages/ui-default/components/live_share.page.styl'), 'utf8'));
    const monacoFolder = path.join(root, 'node_modules/monaco-editor/min/vs');
    server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        if (pathname === '/adapter.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(javascript); return; }
        if (pathname.startsWith('/vs/')) {
            const file = path.resolve(monacoFolder, pathname.slice(4));
            if (!file.startsWith(`${monacoFolder}${path.sep}`) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
            res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.ttf') ? 'font/ttf' : 'application/javascript');
            res.end(fs.readFileSync(file)); return;
        }
        const source = pathname === '/teacher';
        res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
            *{box-sizing:border-box}body{margin:0;font:20px/1.7 Arial;background:#eef1f5}main{margin:20px;padding:28px;background:white}
            #editor{width:700px;height:260px}p{margin:24px 0}#stage{position:absolute;left:0;top:0;width:1100px;height:850px;transform-origin:0 0}
            ${css}</style></head><body>${source ? `<main><h1>老师课堂</h1><p id="focus">编程学习从输出固定内容开始。接下来一起写代码。</p>
            <button id="button" onclick="window.clicks=(window.clicks||0)+1">老师正常操作</button><a id="link" href="/next">下一题</a>
            <select name="lang" id="language"><option value="c">C</option><option value="py.py3">Python 3</option><option value="cpp">C++</option></select>
            <div data-private>PRIVATE-TEACHER-SECRET</div><input name="token" value="PRIVATE-TEACHER-TOKEN"><div class="teacher-assistant" data-teacher-assistant>PRIVATE-ASSISTANT</div>
            ${['voice-call-toast', 'voice-call-card', 'voice-call-floating'].map(name => `<div class="${name}" data-live-share-private style="position:fixed;bottom:10px;width:160px;height:40px;background:red">PRIVATE-VOICE</div>`).join('')}
            <div id="editor"></div><div style="height:1400px"></div></main>` : '<textarea id="draft">原本的学员草稿</textarea><div id="stage"></div>'}
            <script src="/vs/loader.js"></script><script>require.config({paths:{vs:'/vs'}});require(['vs/editor/editor.main'],function(){var s=document.createElement('script');s.src='/adapter.js';s.onload=function(){window.ready=true};document.head.append(s)});</script></body></html>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    browser = await engine.launch({ executablePath, headless: true });
});
after(async () => { await browser?.close(); if (server) await new Promise((resolve) => server.close(resolve)); });

it('teacher broadcasts the real page to two readonly viewers with live code, notes and question pens', { timeout: 60000 }, async (t) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 850 } }); t.after(() => context.close());
    const teacher = await context.newPage(); const first = await context.newPage(); const second = await context.newPage();
    await second.setViewportSize({ width: 800, height: 650 });
    const pages = [teacher, first, second]; const errors = []; const sourcePackets = []; const questions = [];
    for (const page of pages) page.on('pageerror', (error) => errors.push(error.message));
    await Promise.all(pages.map((page, i) => page.goto(`${origin}/${i ? `student${i}` : 'teacher'}`)));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.ready)));
    let active = true; t.after(() => { active = false; }); let delivery = Promise.resolve();
    for (const [i, page] of [first, second].entries()) {
        await page.exposeFunction('sendQuestion', (packet) => {
            questions.push(packet); const data = { ...packet, strokeId: `u${i + 1}-${packet.strokeId}` };
            delivery = delivery.then(async () => { if (!active) return;
                await teacher.evaluate((p) => window.adapter.receive('drawing', p, 'student'), data);
                await (i ? first : second).evaluate((p) => window.adapter.receive('drawing', p, 'student'), data);
            });
        });
        await page.evaluate(() => {
            window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'broadcast-page-123', container: document.querySelector('#stage'),
                sendDrawing: (packet) => window.sendQuestion(packet), onViewport: ({ width, height }) => {
                    const stage = document.querySelector('#stage'); stage.style.width = `${width}px`; stage.style.height = `${height}px`;
                    stage.style.transform = `scale(${Math.min(1, innerWidth / width)})`; window.synced = true;
                } }); window.adapter.setConnected(true);
        });
    }
    await teacher.exposeFunction('sendPacket', (kind, data) => {
        sourcePackets.push({ kind, data }); delivery = delivery.then(async () => { if (!active) return;
            await Promise.all([first, second].map((page) => page.evaluate(({ kind, data }) => window.adapter.receive(kind, data), { kind, data })));
        });
    });
    await teacher.evaluate(() => {
        document.querySelector('#language').value = 'py.py3';
        window.editor = monaco.editor.create(document.querySelector('#editor'), { value: 'print("hello")\nprint("world")', language: 'python', fontSize: 18 });
        window.adapter = Broadcast.attachBroadcastSource({ pageId: 'broadcast-page-123', annotationScope: { sessionId: 'broadcast-lesson-123', url: location.href },
            send: (kind, data) => { window.sendPacket(kind, data); } });
        window.adapter.setConnected(true);
    });
    await Promise.all([first, second].map((p) => p.waitForFunction(() => window.synced && monaco.editor.getEditors().some(e => e.getValue().includes('hello')))));
    const wire = JSON.stringify(sourcePackets);
    assert(!wire.includes('PRIVATE-TEACHER-SECRET')); assert(!wire.includes('PRIVATE-TEACHER-TOKEN')); assert(!wire.includes('PRIVATE-ASSISTANT'));
    for (const page of [first, second]) {
        const replay = page.frameLocator('iframe').first();
        assert.equal(await replay.locator('#language').inputValue(), 'py.py3', 'initial selected language matches the source property');
        for (const selector of ['.teacher-assistant', '.voice-call-toast', '.voice-call-card', '.voice-call-floating']) {
            assert.equal(await replay.locator(selector).evaluate(n => getComputedStyle(n).display), 'none', 'blocked UI has no visible empty shell');
        }
        assert.equal(await page.locator('.ide-runtime__shared-run').count(), 0, 'readonly broadcast adds no remote run button');
        assert.equal(await page.locator('[data-ide-runtime]:visible').count(), 0, 'no runtime UI appears without a source runtime');
    }
    await teacher.selectOption('#language', 'cpp');
    await Promise.all([first, second].map(async (page) => {
        // rrweb can replace its sandbox document while the initial snapshot settles.
        // Re-resolve the frame each time instead of retaining a promise in that old document.
        for (let attempt = 0; attempt < 100; attempt++) {
            if (await page.frameLocator('iframe').first().locator('#language').inputValue().catch(() => '') === 'cpp') return;
            await page.waitForTimeout(30);
        }
        assert.fail('language changes must keep matching the source');
    }));
    await teacher.click('#button'); assert.equal(await teacher.evaluate(() => window.clicks), 1);
    await teacher.evaluate(() => window.editor.setValue('print("直播修改")'));
    await Promise.all([first, second].map((p) => p.waitForFunction(() => monaco.editor.getEditors()[0].getValue() === 'print("直播修改")')));
    for (const page of [first, second]) assert.equal(await page.evaluate(() => monaco.editor.getEditors()[0].getOption(monaco.editor.EditorOption.readOnly)), true);
    await teacher.evaluate(() => {
        const p = document.querySelector('#focus'); p.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
        const range = document.createRange(); range.setStart(p.firstChild, 4); range.setEnd(p.firstChild, 16);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
        p.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
    });
    await first.waitForSelector('[data-share-annotation-id]');
    await teacher.keyboard.press('Shift+Enter');
    await teacher.keyboard.type('课堂重点');
    await Promise.all([first, second].map((p) => p.waitForFunction(() => [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '课堂重点'))));
    assert.equal(await first.locator('[data-share-annotation-input]').count(), 0);
    // A student's click is a pen tap; the mirrored button cannot act on either page.
    await first.frameLocator('iframe').first().locator('#button').click({ force: true });
    assert.equal(await teacher.evaluate(() => window.clicks), 1);
    await first.mouse.move(420, 110); await first.mouse.down(); await first.mouse.move(580, 140, { steps: 8 }); await first.mouse.up();
    await Promise.all([teacher, second].map((p) => p.waitForFunction(() => [...document.querySelectorAll('[data-share-drawing-stroke]')].some(n => n.getBoundingClientRect().width > 50 && getComputedStyle(n).visibility === 'visible'))));
    for (const page of pages) {
        const colors = await page.locator('[data-share-drawing-role="student"] path:nth-child(2)').evaluateAll(nodes => nodes.map(n => n.getAttribute('stroke')));
        assert(colors.length && colors.every(color => color === '#1599b3'), 'learner question ink stays teal on its own view, the teacher and other learners');
    }
    assert(questions.length > 2); assert(questions.every((p) => ['start', 'move', 'end'].includes(p.phase)));
    await first.keyboard.press('Shift+Enter'); assert(!questions.some((p) => p.phase === 'note'));
    assert.equal(await first.locator('#draft').inputValue(), '原本的学员草稿');
    assert.equal(sourcePackets.filter(p => p.kind === 'drawing').length, 0, 'student ink must never retransmit from the source');
    // Teacher Shift+Enter annotates code without altering the program or exposing an editor to viewers.
    await teacher.evaluate(() => { window.editor.focus(); window.editor.setSelection(new monaco.Selection(1, 1, 1, 6)); });
    await teacher.keyboard.press('Shift+Enter');
    await teacher.waitForFunction(() => document.activeElement?.hasAttribute('data-share-annotation-input'));
    await teacher.keyboard.type('代码重点');
    await Promise.all([first, second].map((p) => p.waitForFunction(() => [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '代码重点'))));
    assert.equal(await teacher.evaluate(() => window.editor.getValue()), 'print("直播修改")');
    // Right-button pen notes are also teacher-authored and streamed live.
    const editorBox = await teacher.locator('#editor').boundingBox();
    await teacher.mouse.move(editorBox.x + 90, editorBox.y + 70); await teacher.mouse.down({ button: 'right' });
    await teacher.mouse.move(editorBox.x + 250, editorBox.y + 100, { steps: 6 }); await teacher.mouse.up({ button: 'right' });
    await teacher.keyboard.press('Shift+Enter'); await teacher.keyboard.type('画笔重点');
    await Promise.all([first, second].map((p) => p.waitForFunction(() => [...document.querySelectorAll('[data-share-drawing-note-input]')].some(n => n.value === '画笔重点' && n.readOnly && getComputedStyle(n).visibility === 'visible'))));
    for (const page of pages) {
        const colors = await page.locator('[data-share-drawing-role="teacher"] path:nth-child(2)').evaluateAll(nodes => nodes.map(n => n.getAttribute('stroke')));
        assert(colors.length && colors.every(color => color === '#9272e5'), 'teacher ink remains purple on all displays');
    }
    assert(sourcePackets.filter(p => p.kind === 'drawing').some(p => p.data.anchor?.kind === 'editor'));
    // A reconnect/late audience full snapshot restores both note types and current code.
    await second.evaluate(() => { window.adapter.dispose(); window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'broadcast-page-123',
        container: document.querySelector('#stage'), sendDrawing: (p) => window.sendQuestion(p) }); window.adapter.setConnected(true); });
    await teacher.evaluate(() => window.adapter.snapshot()); await delivery;
    await second.waitForFunction(() => [...document.querySelectorAll('[data-share-drawing-note-input]')].some(n => n.value === '画笔重点')
        && [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '代码重点')
        && [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '课堂重点'));

    const resize = '[data-share-drawing-note-resize]';
    const grip = await teacher.locator(resize).boundingBox();
    const size = (page) => page.locator('[data-share-drawing-note]').evaluate((node) => [node.offsetWidth, node.offsetHeight]);
    const [width, height] = await size(teacher);
    await teacher.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await teacher.mouse.down();
    await teacher.mouse.move(grip.x + grip.width / 2 + 120, grip.y + grip.height / 2 + 60, { steps: 5 });
    await teacher.mouse.up();
    const resized = await size(teacher);
    assert.deepEqual(resized, [width + 120, height + 60]);
    for (const page of [first, second]) {
        assert.equal(await page.locator(resize).count(), 0, 'viewer pen access does not allow resizing teacher notes');
        await page.waitForFunction(([w, h]) => {
            const note = document.querySelector('[data-share-drawing-note]');
            return note?.offsetWidth === w && note.offsetHeight === h;
        }, resized);
    }

    // A teacher can leave this question and return in the same lesson. Fresh DOM,
    // editor and page IDs must rebuild all three durable annotation kinds.
    active = false; await delivery;
    await teacher.evaluate(() => adapter.dispose());
    await teacher.reload(); await teacher.waitForFunction(() => window.ready);
    for (const page of [first, second]) await page.evaluate(() => {
        adapter.dispose(); window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'broadcast-page-return',
            container: document.querySelector('#stage'), sendDrawing: (p) => window.sendQuestion(p) });
    });
    active = true;
    await teacher.evaluate(() => {
        window.editor = monaco.editor.create(document.querySelector('#editor'), { value: 'print("直播修改")', language: 'python', fontSize: 18 });
        window.adapter = Broadcast.attachBroadcastSource({ pageId: 'broadcast-page-return', annotationScope: { sessionId: 'broadcast-lesson-123', url: location.href },
            send: (kind, data) => window.sendPacket(kind, data) });
    });
    for (const page of [first, second]) await page.waitForFunction(() => [...document.querySelectorAll('[data-share-drawing-note-input]')].some(n => n.value === '画笔重点')
        && [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '代码重点')
        && [...document.querySelectorAll('[data-share-annotation-text]')].some(n => n.textContent === '课堂重点'));
    assert.equal(await teacher.locator('[data-share-annotation-input]').count(), 2);
    for (const page of pages) assert.deepEqual(await size(page), resized, 'returning to the page restores the last teacher-selected size');

    // Even a full-height note cannot fit this many lines. A viewer may scroll the note, never the teacher's page.
    const input = '[data-share-drawing-note-input]';
    const overflow = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    await teacher.locator(input).fill(overflow);
    await first.waitForFunction((text) => {
        const node = document.querySelector('[data-share-drawing-note-input]');
        return node?.value === text && node.readOnly && node.scrollHeight > node.clientHeight;
    }, overflow);
    await first.locator(input).hover();
    await first.mouse.wheel(0, 180);
    await first.waitForFunction(() => document.querySelector('[data-share-drawing-note-input]').scrollTop > 0);
    assert.equal(await teacher.evaluate(() => window.scrollY), 0, 'scrolling overflow stays local to the viewer');

    assert.deepEqual(errors, []);
    await Promise.all(pages.map((p) => p.evaluate(() => window.adapter.dispose())));
});

for (const failure of [false, true]) it(`freezes visible Monaco and Scratch after ${failure ? 'a replay failure' : 'a network interruption'} without allowing viewer input or relays`, { timeout: 30000 }, async (t) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 850 } });
    t.after(() => context.close());
    const teacher = await context.newPage(); const student = await context.newPage();
    const errors = []; const questions = []; let delivery = Promise.resolve(); let active = true;
    t.after(() => { active = false; });
    for (const page of [teacher, student]) page.on('pageerror', (error) => errors.push(error.message));
    await Promise.all([teacher.goto(`${origin}/teacher`), student.goto(`${origin}/student-freeze`)]);
    await Promise.all([teacher, student].map((page) => page.waitForFunction(() => window.ready)));
    await student.exposeFunction('sendQuestion', (packet) => questions.push(packet));
    await student.evaluate(() => {
        window.statuses = [];
        window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'freeze-page-123', container: document.querySelector('#stage'),
            sendDrawing: (packet) => window.sendQuestion(packet), onReady: () => { window.synced = true; },
            onStatus: (status) => { statuses.push(status); if (status.includes('同步中断')) adapter.setConnected(false); } });
    });
    await teacher.exposeFunction('sendPacket', (kind, data) => {
        delivery = delivery.then(() => active && student.evaluate(({ kind, data }) => adapter.receive(kind, data), { kind, data }));
    });
    await teacher.evaluate(() => {
        // A real child-frame replay is provided below; the source placeholder has
        // the same geometry contract as the controlled Scratch iframe.
        const frame = document.createElement('iframe'); frame.src = 'about:blank';
        frame.setAttribute('data-live-share-frame', 'freeze-frame-123');
        frame.style.cssText = 'position:absolute;left:750px;top:350px;width:300px;height:200px'; document.body.append(frame);
        window.editor = monaco.editor.create(document.querySelector('#editor'), { value: 'print("保留老师代码")', language: 'python', fontSize: 18 });
        window.adapter = Broadcast.attachBroadcastSource({ pageId: 'freeze-page-123', send: (kind, data) => window.sendPacket(kind, data) });
    });
    await student.waitForFunction(() => window.synced && monaco.editor.getEditors()[0]?.getValue() === 'print("保留老师代码")');
    await student.evaluate(() => {
        const element = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
        const relay = (sequence, event) => adapter.receive('mirror', { type: 'frame', id: 'freeze-frame-123', packet: { type: 'rrweb', sequence, event } });
        relay(1, { type: 4, timestamp: Date.now(), data: { width: 300, height: 200, href: location.href } });
        relay(2, { type: 2, timestamp: Date.now(), data: { initialOffset: { top: 0, left: 0 }, node: {
            type: 0, id: 1, childNodes: [element(2, 'html', {}, [element(3, 'head'), element(4, 'body', {
                style: 'margin:0;background:#fcdf87;font:22px system-ui;color:#243650',
            }, [element(5, 'div', { id: 'scratch-stage' }, [{ type: 3, id: 6, textContent: 'Scratch 舞台仍在这里' }])])])],
        } } });
    });
    const child = student.locator('[data-live-share-frame-viewer="freeze-frame-123"]');
    await child.waitFor({ state: 'visible' });
    await child.frameLocator('iframe').locator('#scratch-stage').waitFor();
    await student.mouse.move(430, 120); await student.mouse.down(); await student.mouse.move(560, 150, { steps: 4 }); await student.mouse.up();
    await student.waitForTimeout(100);
    assert(questions.length > 0, 'the same real viewer accepts temporary learner ink before freezing');
    await delivery;
    await student.evaluate((fail) => {
        window.oldChildFrame = document.querySelector('[data-live-share-frame-viewer] iframe');
        window.oldChildDoc = oldChildFrame.contentDocument;
        window.oldEditor = monaco.editor.getEditors()[0];
        window.frozenRect = document.querySelector('[data-live-share-frame-viewer]').getBoundingClientRect().toJSON();
        if (fail) adapter.receive('mirror', { type: 'rrweb', sequence: 999999, event: { type: 3, timestamp: Date.now(),
            data: { source: 0, adds: [], removes: [], attributes: [], texts: [] } } });
        else adapter.setConnected(false);
    }, failure);
    if (failure) await student.waitForFunction(() => statuses.some((status) => status.includes('同步中断')));
    const beforeFrozenInput = questions.length;
    await teacher.evaluate(() => { editor.setValue('print("冻结后不应显示这次更新")'); document.querySelector('#focus').textContent = '冻结后不应显示新页面内容'; });
    await delivery;
    await student.evaluate(() => adapter.receive('mirror', { type: 'frame-remove', id: 'freeze-frame-123' }));
    await student.mouse.move(420, 120); await student.mouse.down(); await student.mouse.move(590, 170, { steps: 8 }); await student.mouse.up();
    const box = await child.boundingBox();
    assert(box, 'a failed mirror must retain the visible Scratch surface while awaiting a replacement');
    await student.mouse.move(box.x + 20, box.y + 25); await student.mouse.down();
    await student.mouse.move(box.x + 160, box.y + 60, { steps: 6 }); await student.mouse.up();
    await student.keyboard.press('Shift+Enter'); await student.keyboard.type('不得发送');
    await student.waitForTimeout(300);
    assert.equal(questions.length, beforeFrozenInput, 'no learner pen events escape either frozen page or child frame');
    assert.equal(await student.evaluate(() => document.querySelector('[data-live-share-viewer]').inert), true);
    assert.equal(await child.isVisible(), true);
    assert.equal(await child.frameLocator('iframe').locator('#scratch-stage').textContent(), 'Scratch 舞台仍在这里');
    assert.deepEqual(await child.evaluate((node) => node.getBoundingClientRect().toJSON()), await student.evaluate(() => frozenRect));
    assert.equal(await student.evaluate(() => oldChildFrame.isConnected && oldChildFrame.contentDocument === oldChildDoc), true,
        'the opaque child replay is retained in place, rather than removed or navigated');
    assert.equal(await student.evaluate(() => oldEditor.getValue()), 'print("保留老师代码")');
    assert.equal(await student.evaluate(() => oldEditor.getDomNode().getBoundingClientRect().width > 600
        && getComputedStyle(oldEditor.getDomNode()).visibility === 'visible'), true, 'Monaco remains a visible frozen image');
    assert.equal(await student.locator('#draft').inputValue(), '原本的学员草稿');
    active = false; await delivery;
    await Promise.all([teacher, student].map((page) => page.evaluate(() => adapter.dispose())));
    assert.equal(await student.locator('#stage').evaluate((node) => node.childElementCount), 0);
    assert.equal(await student.evaluate(() => oldChildFrame.isConnected), false);
    assert.equal(await student.evaluate(() => monaco.editor.getEditors().length), 0, 'disposing the replacement fallback releases its editor');
    assert.deepEqual(errors, []);
});

it('recovers the last missed teacher edit in a read-only broadcast while both pages stay connected', { timeout: 30000 }, async (t) => {
    const context = await browser.newContext(); t.after(() => context.close());
    const teacher = await context.newPage(); const learner = await context.newPage();
    await Promise.all([teacher.goto(`${origin}/teacher`), learner.goto(`${origin}/student`)]);
    await Promise.all([teacher, learner].map((page) => page.waitForFunction(() => window.ready)));
    let dropFinalEdit = false; let dropped = 0; let repairs = 0; let deliver = Promise.resolve();
    await teacher.exposeFunction('relay', (kind, data) => {
        if (dropFinalEdit && kind === 'editor' && data.type === 'edit:update' && !data.document) {
            dropFinalEdit = false; dropped++; return;
        }
        deliver = deliver.then(() => learner.evaluate(({ kind, data }) => adapter.receive(kind, data), { kind, data }));
    });
    await learner.exposeFunction('requestSnapshot', async () => {
        repairs++;
        await teacher.evaluate(() => adapter.snapshot());
    });
    await learner.evaluate(() => {
        window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'classroom-editor-repair', container: document.querySelector('#stage'),
            sendDrawing() {}, onEditorResync: () => window.requestSnapshot() });
    });
    try {
        await teacher.evaluate(() => {
            window.editor = monaco.editor.create(document.querySelector('#editor'), {
                value: '# 奇数\nfor i in range(8):', language: 'python',
            });
            window.adapter = Broadcast.attachBroadcastSource({ pageId: 'classroom-editor-repair', send: window.relay });
        });
        await learner.waitForFunction(() => monaco.editor.getEditors()[0]?.getValue() === '# 奇数\nfor i in range(8):');
        const initialRepairs = repairs;
        dropFinalEdit = true;
        await teacher.evaluate(() => editor.executeEdits('typing', [{ range: new monaco.Range(1, 5, 2, 1), text: '' }]));
        const expected = await teacher.evaluate(() => editor.getValue());
        assert.equal(expected, '# 奇数for i in range(8):');
        await learner.waitForFunction((value) => monaco.editor.getEditors()[0]?.getValue() === value, expected, { timeout: 10000 });
        assert.equal(dropped, 1); assert.equal(repairs, initialRepairs + 1, 'a content mismatch requests a read-only refresh');
        assert.equal(await learner.locator('#draft').inputValue(), '原本的学员草稿');
        assert(await learner.evaluate(() => monaco.editor.getEditors()[0].getOption(monaco.editor.EditorOption.readOnly)));
    } finally {
        await teacher.evaluate(() => window.adapter?.dispose());
        await deliver;
        await learner.evaluate(() => window.adapter?.dispose());
    }
});

it('records the actual content iframe and its Monaco registry inside a persistent host', { timeout: 60000 }, async (t) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 850 } }); t.after(() => context.close());
    const host = await context.newPage(); const learner = await context.newPage(); const errors = [];
    for (const page of [host, learner]) page.on('pageerror', (error) => errors.push(error.message));
    await Promise.all([host.goto(`${origin}/host`), learner.goto(`${origin}/student`)]);
    await Promise.all([host.waitForFunction(() => window.ready), learner.waitForFunction(() => window.ready)]);
    const childNavigation = host.waitForEvent('framenavigated', { predicate: (frame) => frame.url().endsWith('/teacher') });
    await host.evaluate(() => {
        const child = document.createElement('iframe'); child.id = 'application'; child.src = '/teacher';
        child.style.cssText = 'position:fixed;inset:0;border:0;width:100%;height:100%'; document.body.append(child);
    });
    const child = await childNavigation;
    await child.waitForFunction(() => window.ready);
    let active = true; t.after(() => { active = false; }); let deliveries = Promise.resolve();
    await host.exposeFunction('deliverSource', (kind, data) => {
        deliveries = deliveries.then(async () => {
            if (active) await learner.evaluate(({ kind, data }) => window.adapter.receive(kind, data), { kind, data });
        });
    });
    await learner.evaluate(() => {
        window.adapter = Broadcast.attachBroadcastViewer({ pageId: 'nested-content-page', container: document.querySelector('#stage'),
            sendDrawing() {}, onViewport() { window.synced = true; } });
        window.adapter.setConnected(true);
    });
    await child.evaluate(() => {
        window.editor = monaco.editor.create(document.querySelector('#editor'), { value: 'print("nested runtime")', language: 'python' });
        window.adapter = Broadcast.attachBroadcastSource({ pageId: 'nested-content-page', send: (kind, data) => parent.deliverSource(kind, data) });
        window.adapter.setConnected(true);
    });
    await learner.waitForFunction(() => window.synced && monaco.editor.getEditors().some((editor) => editor.getValue().includes('nested runtime')));
    assert.equal(await learner.frameLocator('iframe').first().locator('h1').innerText(), '老师课堂');
    assert.equal(await learner.frameLocator('iframe').first().locator('#application').count(), 0, 'the shell itself is never captured');
    await child.evaluate(() => editor.setValue('print("live child changes")'));
    await learner.waitForFunction(() => monaco.editor.getEditors().some((editor) => editor.getValue().includes('live child changes')));
    await child.evaluate(() => adapter.dispose());
    await deliveries;
    assert.deepEqual(errors, []);
});

it('the teacher pen switch clears both learners on every screen and keeps old ink out after reconnect', { timeout: 45000 }, async (t) => {
    const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ viewport: { width: 1100, height: 850 } })));
    const pages = await Promise.all(contexts.map(context => context.newPage()));
    const [teacher, first, second] = pages;
    for (const page of pages) page.setDefaultTimeout(6000);
    const room = { sessionId: 'room-pen-permissions', pageId: 'teacher-lesson-page', teacherUid: 10, teacherName: '老师', studentUids: [11, 12] };
    let penVersion = 0;
    const ink = [];
    let queue = Promise.resolve(); let closed = false;
    t.after(async () => { closed = true; await queue; await Promise.all(contexts.map(context => context.close())); });
    const deliver = (page, message) => page.evaluate(m => window.share.receive(m), message);
    async function relay(index, message) {
        const senderUid = 10 + index;
        if (message.type === 'test:reconnect') {
            await deliver(pages[index], { type: 'ready' });
            await announce(pages[index], index);
        } else if (message.type === 'broadcast:viewer-pen') {
            assert.equal(index, 0); assert.equal(message.viewerPenVersion, penVersion);
            penVersion++;
            await Promise.all(pages.map(page => deliver(page, { ...message, viewerPenVersion: penVersion })));
        } else if (message.type === 'broadcast:sync') {
            await deliver(teacher, { type: 'broadcast:resync', ...room });
        } else if (message.type === 'broadcast:relay') {
            if (index && message.kind === 'drawing') ink.push(message);
            const packet = { ...message, senderUid };
            if (message.kind === 'drawing') packet.data = { ...message.data, strokeId: 'u' + senderUid + '-' + message.data.strokeId };
            await Promise.all(pages.filter(page => page !== pages[index]).map(page => deliver(page, packet)));
        }
    }
    await Promise.all(pages.map(async (page, index) => {
        await page.goto(origin + (index ? '/student' + index : '/teacher'));
        await page.waitForFunction(() => window.ready);
        await page.exposeFunction('sendPacket', message => {
            queue = queue.then(() => { if (!closed) return relay(index, message); });
        });
        await page.evaluate(({ index, pageId }) => {
            const teacher = index === 0;
            const controls = teacher && Broadcast.createTeacherShareControls({ userId: 10, onSwitch() {}, onEnd() {},
                onToggleViewerDrawing() { window.share.toggleViewerDrawing(); } });
            window.share = Broadcast.installBroadcastController({ uid: 10 + index, canTeach: teacher, pageGrant: 'local-fixture' }, {
                send(message) { window.sendPacket(message); return true; },
                pageId: () => pageId, ready: () => true, sharing: () => false, connect() {},
                reconnect() { window.sendPacket({ type: 'test:reconnect' }); },
                onActiveChange() { if (controls && window.share?.teacherRoom) controls.update({ mode: 'broadcast', viewerDrawingAllowed: window.share.viewerDrawingAllowed }); },
            }, { loadAdapters: async () => Broadcast, loadSourceAdapters: async () => Broadcast });
        }, { index, pageId: room.pageId });
    }));
    const announce = (page, index) => deliver(page, { ...room, type: index ? 'broadcast:view' : 'broadcast:started', viewerPenVersion: penVersion });
    await Promise.all(pages.map(announce));
    for (const page of [first, second]) await page.locator('.teacher-broadcast-stage[data-ready=true]').waitFor();
    const toggle = teacher.getByRole('button', { name: '允许学员批注' });
    assert.equal(await toggle.getAttribute('title'), '关闭并清除学员批注');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    // Route the three independent pointers through the browser's normal event
    // capture. The teacher can click while a learner still holds the mouse.
    const studentPointer = (page, type, x, y) => page.locator('[data-live-share-viewer]').last().dispatchEvent(type,
        { pointerId: 4, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y });
    async function drawStudent(page, y, release = true) {
        await studentPointer(page, 'pointerdown', 240, y);
        await studentPointer(page, 'pointermove', 355, y + 12);
        if (release) await studentPointer(page, 'pointerup', 355, y + 12);
    }
    const teacherInk = '[data-share-drawing-role="teacher"]';
    const studentInk = '[data-share-drawing-role="student"]';
    async function waitStrokeCounts(count) {
        await Promise.all(pages.map(page => page.waitForFunction(({ studentInk, teacherInk, count }) =>
            document.querySelectorAll(studentInk).length === count && !!document.querySelector(teacherInk), { studentInk, teacherInk, count })));
    }
    await teacher.mouse.move(240, 95); await teacher.mouse.down({ button: 'right' });
    await teacher.mouse.move(355, 107, { steps: 5 }); await teacher.mouse.up({ button: 'right' });
    await teacher.keyboard.press('Shift+Enter');
    await teacher.locator('[data-share-drawing-note-input]:focus').fill('老师标注保留');
    await drawStudent(first, 115);
    await drawStudent(second, 125, false);
    await waitStrokeCounts(2);
    const oldStart = ink.find(m => m.data.phase === 'start');
    assert.ok(oldStart);
    await teacher.bringToFront(); await toggle.click();
    await waitStrokeCounts(0);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await Promise.all([first, second].map(page => page.getByText('老师已关闭学员画笔').waitFor({ state: 'attached' })));
    await queue;
    const closedCount = ink.length;
    await studentPointer(second, 'pointermove', 440, 165); await studentPointer(second, 'pointerup', 440, 165);
    await drawStudent(first, 150);
    await queue; assert.equal(ink.length, closedCount);
    const delayed = { ...oldStart, senderUid: 11, viewerPenVersion: 0, data: { ...oldStart.data, strokeId: 'delayed-old-ink' } };
    await Promise.all(pages.map(page => deliver(page, delayed)));
    await waitStrokeCounts(0);
    const previousStage = await second.locator('.teacher-broadcast-stage[data-ready=true]').elementHandle();
    await deliver(second, { type: 'broadcast:paused', ...room });
    await announce(second, 2);
    await second.waitForFunction(oldStage => !oldStage.isConnected && !!document.querySelector('.teacher-broadcast-stage[data-ready=true]'), previousStage);
    await previousStage.dispose();
    await second.getByText('老师已关闭学员画笔').waitFor({ state: 'attached' });
    await drawStudent(second, 145); await queue; assert.equal(ink.length, closedCount);
    await teacher.bringToFront(); await toggle.click();
    await Promise.all([first, second].map(page => page.getByText('按住鼠标左键拖动，圈出你的问题').waitFor({ state: 'attached' })));
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await Promise.all(pages.map(page => deliver(page, delayed)));
    await waitStrokeCounts(0);
    await drawStudent(second, 160);
    await waitStrokeCounts(1);
    assert.equal(ink.at(-1).viewerPenVersion, 2);
    for (const page of pages) assert.equal(await page.locator('[data-share-drawing-note-input]').first().inputValue(), '老师标注保留');
});
