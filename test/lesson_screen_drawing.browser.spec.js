const assert = require('node:assert/strict');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { chromium, webkit } = require('playwright');
const esbuild = require('esbuild');

const program = esbuild.buildSync({ stdin: {
    resolveDir: path.resolve(__dirname, '../packages/ui-default/components'),
    contents: "export { mountLessonScreenView } from './lesson/screen_view'; export { attachTemporaryDrawing } from './live_share/drawing';",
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
