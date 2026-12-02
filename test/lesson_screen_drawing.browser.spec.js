const assert = require('node:assert/strict');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { chromium, webkit } = require('playwright');
const esbuild = require('esbuild');

const program = esbuild.buildSync({ stdin: {
    resolveDir: path.resolve(__dirname, '../packages/ui-default/components'),
    contents: "export { mountLessonScreenView } from './lesson/screen_view'; export { showLessonScreenMarks } from './lesson/screen_marks'; export { attachTemporaryDrawing } from './live_share/drawing';",
}, bundle: true, write: false, format: 'iife', globalName: 'Ink' }).outputFiles[0].text;
const engines = process.env.LESSON_MAC_BROWSERS === '1' ? { chromium, webkit } : { chromium };
const browsers = {};
before(async () => {
    for (const [name, engine] of Object.entries(engines)) browsers[name] = await engine.launch({
        ...(name === 'chromium' && process.env.HERO_CHROMIUM_PATH && { executablePath: process.env.HERO_CHROMIUM_PATH }),
    });
});
after(async () => Promise.all(Object.values(browsers).map(browser => browser.close())));

function nearPosition(start, x, y) {
    assert.equal(start.width, 1280); assert.equal(start.height, 960);
    assert.ok(Math.abs(start.packet.points[0][0] - x) < 5 && Math.abs(start.packet.points[0][1] - y) < 5,
        JSON.stringify({ expected: [x, y], actual: start.packet.points }));
}

for (const name of Object.keys(engines)) it(name + ' draws only on the expanded desktop, maps the actual pixels and supports direct text', async t => {
    const page = await browsers[name].newPage({ viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(3500);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    t.after(() => page.close());
    await page.goto('about:blank');
    await page.setContent('<body><div id="dock" style="width:200px"><div id="student"></div></div><div id="ordinary"></div><input id="outside">');
    await page.addScriptTag({ content: program });
    await page.evaluate(() => {
        window.marks = []; window.otherPen = [];
        Ink.attachTemporaryDrawing({ container: document.getElementById('ordinary'), teacher: true, scopeDocument: true,
            pageId: 'normal-platform', send: packet => otherPen.push(packet) });
        window.view = Ink.mountLessonScreenView(document, document.getElementById('student'), () => {}, mark => marks.push(mark));
        document.querySelector('#dock').append(view.dock);
        const frame = document.createElement('canvas');
        frame.width = 1600; frame.height = 1200; frame.dataset.lessonScreenDetail = '';
        view.picture.append(frame); view.setDetail(true); view.update(true, true, true);
    });
    const expand = page.locator('[data-lesson-screen-float]');
    const surface = page.locator('[data-lesson-screen-ink]');
    const note = surface.locator('[data-share-drawing-note-input]');
    const stroke = surface.locator('[data-share-drawing-stroke]');
    const picture = page.locator('.lesson-screen-view__picture');
    assert.equal(await surface.isVisible(), false);
    await expand.click();
    await surface.waitFor({ state: 'visible' });
    let bounds = await surface.boundingBox();
    const viewport = await picture.boundingBox();
    assert.ok(bounds.x > viewport.x + 20, '4:3 desktop has horizontal letterboxing');
    const rightStroke = async(x, y) => {
        await page.mouse.move(x, y); await page.mouse.down({ button: 'right' });
        await page.mouse.move(x + 12, y + 10, { steps: 2 }); await page.mouse.up({ button: 'right' });
    };
    await rightStroke(viewport.x + 10, viewport.y + 25);
    assert.equal(await page.evaluate(() => marks.length + otherPen.length), 0, 'letterbox belongs to neither ink surface');

    await page.mouse.move(bounds.x + bounds.width / 4, bounds.y + bounds.height / 3);
    await page.keyboard.press('Shift+Enter');
    await note.fill('先看这里');
    await page.waitForFunction(() => marks.some(m => m.packet.note?.text === '先看这里'));
    nearPosition(await page.evaluate(() => marks[0]), 320, 320);
    await surface.locator('[data-share-drawing-note-delete]').click();
    await note.waitFor({ state: 'detached' });

    await rightStroke(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.keyboard.press('Shift+Enter');
    await note.fill('第二行');
    await page.waitForFunction(() => marks.some(m => m.packet.note?.text === '第二行'));
    nearPosition(await page.evaluate(() => marks.filter(m => m.packet.phase === 'start').at(-1)), 640, 480);
    assert.equal(await stroke.count(), 1, 'pinning a stroke reuses it');
    await page.locator('[data-lesson-screen-original]').click();
    await picture.evaluate(p => { p.scrollTop = 200; p.scrollLeft = 300; });
    await page.waitForFunction(() => Math.abs(document.querySelector('[data-lesson-screen-ink]').getBoundingClientRect().width - 1600) < 1);
    bounds = await surface.boundingBox();
    const rect = await picture.boundingBox();
    assert.ok(bounds.x < rect.x - 200 && bounds.y < rect.y - 100);
    const x = rect.x + 100; const y = rect.y + 100;
    await rightStroke(x, y);
    nearPosition(await page.evaluate(() => marks.filter(m => m.packet.phase === 'start').at(-1)),
        (x - bounds.x) / bounds.width * 1280, (y - bounds.y) / bounds.height * 960);
    assert.equal(await note.inputValue(), '第二行');
    await page.waitForFunction(() => document.querySelectorAll('[data-lesson-screen-ink] [data-share-drawing-stroke]').length === 1,
        null, { timeout: 8000 });
    assert.equal(await page.evaluate(() => otherPen.length), 0);
    await expand.click();
    await surface.waitFor({ state: 'hidden' });
    assert.equal(await note.count(), 0);
    await page.evaluate(() => view.dispose());
    assert.deepEqual(errors, []);
});

for (const name of Object.keys(engines)) it(name + ' projects teacher ink onto the learner’s actual page without mirroring the desktop', async t => {
    const page = await browsers[name].newPage({ viewport: { width: 900, height: 560 }, deviceScaleFactor: 2 });
    t.after(() => page.close());
    await page.setContent(`<html lang="zh-CN"><meta charset="utf-8"><style>
        body{font:16px system-ui;background:#f6f8fb;color:#192c49}main{margin:48px;background:white;padding:24px;border-radius:12px}
        button{position:absolute;left:320px;top:208px;width:150px;height:52px}
        </style><main><h2>编程课堂</h2><p>题目练习</p><button id="target">运行自测</button></main></html>`);
    await page.addScriptTag({ content: program });
    // Composite screenshots of the real page into an offset, downscaled virtual
    // monitor. This exercises browser painting, DPR and video sampling together,
    // without capturing the developer's desktop or giving the code test coordinates.
    const geometry = { x: 163, y: 105, width: 1600, height: 1000, scale: .68 };
    await page.evaluate(async ({ desktop, useCloud }) => {
        document.querySelector('#target').onclick = event => { event.currentTarget.dataset.clicked = 'true'; };
        const monitor = document.createElement('canvas');
        monitor.width = Math.round(desktop.width * desktop.scale); monitor.height = Math.round(desktop.height * desktop.scale);
        const paint = monitor.getContext('2d');
        window.frame = async png => {
            paint.fillStyle = '#334155'; paint.fillRect(0, 0, monitor.width, monitor.height);
            if (png) {
                const image = new Image(); image.src = 'data:image/png;base64,' + png; await image.decode();
                paint.drawImage(image, desktop.x * desktop.scale, desktop.y * desktop.scale, innerWidth * desktop.scale, innerHeight * desktop.scale);
            }
            stream.getVideoTracks()[0].requestFrame?.();
        };
        const stream = monitor.captureStream(25);
        const source = document.createElement('video'); source.muted = true; source.playsInline = true;
        if (!useCloud) { source.srcObject = stream; void source.play(); }
        await frame();
        window.emitStroke = (id, x, y, note) => {
            const pixel = point => Math.round(point * 1280 / desktop.width);
            const target = [pixel(desktop.x + x), pixel(desktop.y + y)];
            const mark = (phase, sequence, points, extra = {}) => ({ width: 1280, height: 800, packet: { strokeId: id, phase, sequence, points, ...extra } });
            const first = mark('start', 0, [target]);
            if (!window.view) window.view = Ink.showLessonScreenMarks(stream, source, first, () => {
                const old = window.view; window.view = null; old?.dispose();
            });
            view.receive(first); view.receive(mark('move', 1, [[target[0] + 25, target[1] + 4]]));
            view.receive(mark('end', 2, []));
            if (note) view.receive(mark('note', 3, [], { note: { text: note, x: target[0] + 40, y: target[1] + 10, width: 100, height: 50 } }));
        };
        window.disposeInk = () => { window.view?.dispose(); window.view = null; };
        window.endMonitor = () => { disposeInk(); stream.getTracks().forEach(track => track.stop()); };
    }, { desktop: geometry, useCloud: name === 'webkit' });
    const btn = page.locator('#target');
    await btn.focus();
    const bounds = await btn.boundingBox();
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.evaluate(([x, y]) => emitStroke('direct-ink-target', x, y, '看这里'), [x, y]);
    const path = page.locator('[data-share-drawing-stroke="direct-ink-target"] path').first();
    const deadline = Date.now() + 5000;
    while (!await path.isVisible() && Date.now() < deadline) {
        const png = await page.screenshot();
        await page.evaluate(data => frame(data), png.toString('base64'));
    }
    assert(await path.isVisible(), 'an authorized desktop with the visible page can be registered');
    const start = await path.evaluate(el => {
        const p = el.getPointAtLength(0).matrixTransform(el.getScreenCTM());
        return [p.x, p.y];
    });
    assert(Math.abs(start[0] - x) < 5 && Math.abs(start[1] - y) < 5, 'stroke lands on the marked page control: ' + JSON.stringify({ start, x, y }));
    const note = page.locator('[data-share-drawing-note-input]');
    assert.equal(await note.inputValue(), '看这里');
    assert.equal(await note.evaluate(el => el.readOnly), true);
    assert.equal(await btn.evaluate(el => document.activeElement === el), true);
    assert.equal(await page.locator('aside canvas, [data-lesson-student-marks] video, [data-lesson-student-marks] img').count(), 0);
    if (process.env.LESSON_SCREEN_MARK_SCREENSHOTS) await page.screenshot({ path: '/tmp/onebyone-direct-ink-' + name + '.png' });
    await page.mouse.click(x, y);
    assert.equal(await btn.getAttribute('data-clicked'), 'true', 'ink is transparent to learner input');

    // Scrolling must retire the old ink. The source can retain its previous
    // decoded frame briefly before showing a different desktop.
    await page.evaluate(() => {
        document.body.style.height = '180vh'; window.scrollTo(0, 60);
    });
    await path.waitFor({ state: 'detached' });
    await page.evaluate(() => {
        window.projectedOtherMonitor = false;
        const watch = new MutationObserver(() => {
            if (document.querySelector('[data-share-drawing-stroke="other-monitor-ink"]')) window.projectedOtherMonitor = true;
        });
        watch.observe(document.body, { childList: true, subtree: true });
        window.stopWatching = () => watch.disconnect();
        emitStroke('other-monitor-ink', 350, 225);
        setTimeout(() => { void frame(); }, 180);
    });
    await page.waitForFunction(() => projectedOtherMonitor || !window.view, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => projectedOtherMonitor), false, 'a different monitor cannot project ink onto this page');
    await page.evaluate(() => { stopWatching(); endMonitor(); });
    assert.equal(await page.locator('[data-lesson-student-marks], [data-lesson-ink-anchor]').count(), 0);
});
