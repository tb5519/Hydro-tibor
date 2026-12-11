const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');

module.exports = async function testWhiteboardInk({ name, browser, join, startAssist, startFromLauncher, waitForPresentedBoard, board, item, tool, pasteImage, write }) {
    const teacher = await join(browser, 'board_teacher', () => {});
    const pupil = await join(browser, 'board_pupil', () => {});
    await startAssist(teacher);
    await startFromLauncher(teacher);
    await waitForPresentedBoard(pupil);
    const surface = board + ' [data-board-surface]';

    async function gesture(page, from, to, button = 'left', beforeUp) {
        const box = await page.locator(surface).boundingBox();
        await page.mouse.move(box.x + from[0], box.y + from[1]);
        await page.mouse.down({ button });
        try {
            await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 11 });
            if (beforeUp) await beforeUp();
        } finally { await page.mouse.up({ button }); }
    }

    // Sample the actual canvas as displayed. Looking only at saved SVG data would miss the
    // intact original ink showing through an otherwise correctly clipped preview.
    async function assertBlueInk(page, probes, label) {
        const png = PNG.sync.read(await page.locator(surface).screenshot({ scale: 'css' }));
        const actual = probes.map(([x, y]) => {
            for (let j = y - 2; j <= y + 2; j++) {
                for (let i = x - 2; i <= x + 2; i++) {
                    const k = 4 * (j * png.width + i);
                    const [r, g, b] = png.data.subarray(k, k + 3);
                    if (b - r > 80 && b - g > 45 && b > 150) return true;
                }
            }
            return false;
        });
        assert.deepEqual(actual, probes.map(p => p[2]), label);
    }

    await tool(teacher, '海蓝').click();
    await tool(teacher, '画笔').click();
    await gesture(teacher, [70, 154], [282, 154]);
    const stroke = item(pupil, 'stroke');
    await stroke.waitFor();
    const lineId = await stroke.getAttribute('data-board-item');
    const split = [[98, 154, true], [176, 154, false], [253, 154, true]];
    await assertBlueInk(pupil, split.map(([x, y]) => [x, y, true]), 'Before erasing, the unbroken line crosses all three points');
    await tool(teacher, '橡皮擦').click();
    const erased = pupil.locator(surface + ' [data-board-preview="' + lineId + '"][data-kind="stroke"]');
    await gesture(teacher, [176, 136], [176, 172], 'left', async () => {
        await assertBlueInk(teacher, split, 'While holding the eraser, the teacher already sees two disconnected pieces');
        await erased.waitFor();
        await assertBlueInk(pupil, split, 'While the teacher holds the eraser, the learner sees the gap too');
    });
    await erased.waitFor({ state: 'detached' });
    await pupil.locator(surface + ' [data-board-item="' + lineId + '"]').waitFor();
    await assertBlueInk(pupil, split, 'After release, both ends and the empty gap survive');
    assert.equal(await item(pupil, 'stroke').count(), 1, 'The two pieces still form one collaborative object');

    // Cut only the top edge, then check the flanking ink and an untouched edge.
    for (const sample of [
        { title: '矩形', kind: 'rect', from: [85, 214], to: [264, 295], cut: 176, probes: [[112, 214, true], [176, 214, false], [235, 214, true], [176, 295, true]] },
        { title: '椭圆', kind: 'ellipse', from: [342, 214], to: [494, 294], cut: 418, probes: [[342, 254, true], [418, 214, false], [494, 254, true], [418, 294, true]] },
    ]) {
        await tool(teacher, sample.title).click();
        await gesture(teacher, sample.from, sample.to);
        const shape = item(pupil, sample.kind);
        await shape.waitFor();
        const id = await shape.getAttribute('data-board-item');
        await assertBlueInk(pupil, sample.probes.map(([x, y]) => [x, y, true]), sample.title + ' is visible before cutting');
        await tool(pupil, '橡皮擦').click();
        const peerPreview = teacher.locator(surface + ' [data-board-preview="' + id + '"]');
        await gesture(pupil, [sample.cut, 201], [sample.cut, 227], 'left', async () => {
            await peerPreview.waitFor();
            await assertBlueInk(teacher, sample.probes, 'Only the swept outline disappears from ' + sample.title);
        });
        await peerPreview.waitFor({ state: 'detached' });
        await teacher.locator(surface + ' [data-board-item="' + id + '"]').waitFor();
        await assertBlueInk(teacher, sample.probes, 'The remaining ' + sample.title + ' outline was committed');
    }

    if (process.env.BOARD_TEST_SCREENSHOTS) {
        fs.mkdirSync(process.env.BOARD_TEST_SCREENSHOTS, { recursive: true });
        await pupil.locator(board).screenshot({ path: path.join(process.env.BOARD_TEST_SCREENSHOTS, name + '-partial-eraser.png') });
    }
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await waitForPresentedBoard(pupil);
    await pupil.locator(surface + ' [data-board-item="' + lineId + '"]').waitFor();
    await assertBlueInk(pupil, split, 'Reloading keeps both pieces and the erased gap');

    await tool(pupil, '矩形').click();
    await pupil.evaluate(selector => {
        window.inkContextMenus = [];
        document.addEventListener('contextmenu', e => {
            if (e.target.closest(selector)) setTimeout(() => window.inkContextMenus.push(e.defaultPrevented), 0);
        }, true);
    }, surface);
    const priorStrokes = await item(teacher, 'stroke').count();
    await gesture(pupil, [113, 84], [298, 84], 'right', async () => {
        await teacher.locator(surface + ' [data-board-preview][data-kind="stroke"]').waitFor();
    });
    await item(teacher, 'stroke').nth(priorStrokes).waitFor();
    const beforeRect = await item(teacher, 'rect').count();
    await pupil.waitForFunction(selector => document.querySelector(selector).dataset.tool === 'rect', surface);
    await pupil.waitForFunction(() => window.inkContextMenus.includes(true));
    assert.ok(await pupil.evaluate(() => window.inkContextMenus.every(Boolean)), 'A right-drag cannot open the browser menu over the editable board');
    await gesture(pupil, [390, 64], [462, 116]);
    await item(teacher, 'rect').nth(beforeRect).waitFor();

    for (const kind of ['text', 'image']) {
        if (kind === 'image') await pasteImage(teacher);
        else await write(teacher, '保留文字', 420, 340);
        const original = item(teacher, kind);
        await original.waitFor();
        const id = await original.getAttribute('data-board-item');
        const peer = pupil.locator(surface + ' [data-board-item="' + id + '"]');
        await peer.waitFor();
        await tool(teacher, '橡皮擦').click();
        const target = await original.boundingBox();
        const stage = await teacher.locator(surface).boundingBox();
        const x = target.x - stage.x + target.width / 2, y = target.y - stage.y + target.height / 2;
        await gesture(teacher, [x - 12, y], [x + 12, y]);
        assert.equal(await original.isVisible(), true, 'The ink eraser leaves ' + kind + ' objects intact');
        await tool(teacher, '选择').click();
        await original.click();
        await tool(teacher, '删除选中内容').click();
        await peer.waitFor({ state: 'detached' });
    }
    const savedIds = page => page.locator(surface + ' [data-board-item]').evaluateAll(nodes => nodes.map(n => n.dataset.boardItem).sort());
    const before = await savedIds(teacher);
    await teacher.getByRole('switch', { name: '允许学员编辑' }).click();
    await pupil.locator(board + '[data-readonly="true"]').waitFor();
    await gesture(pupil, [310, 140], [420, 140], 'right');
    await pupil.reload({ waitUntil: 'domcontentloaded' });
    await pupil.locator(board + '[data-readonly="true"]').waitFor();
    await pupil.locator(surface + ' [data-board-item="' + lineId + '"]').waitFor();
    assert.deepEqual(await savedIds(pupil), before, 'A read-only right-drag creates no saved mark');
    assert.deepEqual(await savedIds(teacher), before);
    await tool(teacher, '收起演示板').click();
    await teacher.getByRole('button', { name: '断开共享', exact: true }).click();
    console.log('PASS ' + name + ' teacher and learner partial stroke/shape erasing, live and persisted, temporary right-drag pen and read-only enforcement');
};
