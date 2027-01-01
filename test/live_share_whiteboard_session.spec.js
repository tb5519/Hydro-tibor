const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const { JSDOM } = require('jsdom');

const code = buildSync({
    entryPoints: [path.join(__dirname, '../packages/ui-default/components/live_share/whiteboard_session.ts')],
    format: 'iife', globalName: 'BoardSession', bundle: true, write: false,
}).outputFiles[0].text;
const classroom = { sessionId: 'assist-session', connectionId: 'class-connection' };
const initial = { type: 'board:presentation', presentationId: null, presentationVersion: 0,
    permissionVersion: 0, studentCanEdit: true, viewportVersion: 0, top: 0 };
const open = { ...initial, presentationId: 'teacher-open', presentationVersion: 1 };
const lock = { ...open, type: 'board:permissions', permissionVersion: 1, studentCanEdit: false };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t) {
    const { window } = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
    const { createShareWhiteboard } = window.eval(`${code}\nBoardSession`);
    const sent = [];
    let id = 0;
    const board = createShareWhiteboard((event) => !!sent.push(event), () => `test-id-${++id}`);
    t.after(() => {
        board.destroy(); window.close();
    });
    board.bind(classroom, true, false);
    const launch = window.document.querySelector('[data-share-whiteboard-launch]');
    const receive = (event) => board.receive({ ...classroom, ...event });
    return { board, window, launch, sent, receive };
}

test('a learner can only launch after a current presentation handshake, including reconnect and direction changes', async (t) => {
    const { board, launch, sent, receive } = fixture(t);
    const blocked = async () => {
        assert(launch.disabled && launch.hidden);
        launch.click(); await board.open();
        assert(!board.isOpen());
        assert(!sent.some((packet) => packet.type === 'board:visibility'));
    };
    await blocked();
    receive({ ...initial, connectionId: 'different-class' });
    receive({ ...initial, sessionId: 'expired-session' });
    await blocked();
    receive(initial);
    assert(!launch.disabled && !launch.hidden);
    board.bind(classroom, false, false);
    await blocked();
    board.bind(classroom, true, false);
    await blocked();
    receive({ ...lock, presentationId: null });
    receive(initial);
    await blocked();
    const next = { ...classroom, sessionId: 'broadcast-session' };
    board.bind(next, true, false);
    receive({ ...initial, permissionVersion: 2 });
    await blocked();
    receive({ ...next, ...initial, permissionVersion: 2, presentationVersion: 2 });
    assert(!launch.disabled && !launch.hidden);
    launch.click(); await flush();
    assert(board.isOpen());
    assert(sent.some((packet) => packet.type === 'board:visibility' && packet.sessionId === next.sessionId && packet.open));
});

test('locking cancels an unsent learner scroll and resolves pending local visibility against the teacher snapshot', async (t) => {
    const { board, window, launch, sent, receive } = fixture(t);
    receive(open); await flush();
    receive({ type: 'board:state', revision: 0, items: [] });
    const surface = window.document.querySelector('[data-board-surface]');
    surface.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    receive({ ...lock, top: 540, viewportVersion: 1 });
    await new Promise((resolve) => window.setTimeout(resolve, 85));
    assert(!sent.some((packet) => packet.type === 'board:viewport'));
    assert.match(surface.firstElementChild.style.transform, /translateY\(-540px\)/);
    receive({ ...initial, presentationVersion: 3, viewportVersion: 3, top: 4000 });
    receive({ type: 'board:viewport', student: true, permissionVersion: 0, viewportVersion: 4, top: 7000 });
    assert(board.isVisible(), 'an outdated permission cannot close the board with a delayed learner snapshot');
    assert.match(surface.firstElementChild.style.transform, /translateY\(-540px\)/);
    receive({ type: 'board:permissions', permissionVersion: 2, studentCanEdit: true });
    window.document.querySelector('[aria-label="收起演示板"]').click();
    assert(!board.isOpen());
    assert(sent.some((packet) => packet.type === 'board:visibility' && !packet.open));
    receive({ ...lock, permissionVersion: 3, viewportVersion: 2, top: 620 });
    await flush();
    assert(board.isVisible(), 'the optimistic learner close must not override a locked teacher presentation');
    assert.match(surface.firstElementChild.style.transform, /translateY\(-620px\)/);
    receive({ ...lock, type: 'board:presentation', permissionVersion: 3, presentationVersion: 2, presentationId: null });
    assert(!board.isOpen());
    assert(launch.hidden && launch.disabled);
});

test('a learner already viewing the board cannot close it during a reconnect before the teacher lock is known', async (t) => {
    const { board, window, sent, receive } = fixture(t);
    receive(open); await flush();
    receive({ type: 'board:state', revision: 0, items: [] });
    board.bind(classroom, false, false);
    board.bind(classroom, true, false);
    const surface = window.document.querySelector('[data-board-surface]');
    surface.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    window.document.querySelector('[aria-label="收起演示板"]').click();
    receive({ ...lock, type: 'board:presentation', viewportVersion: 2, top: 850 });
    receive({ type: 'board:state', revision: 0, items: [] });
    assert(board.isVisible());
    assert.match(surface.firstElementChild.style.transform, /translateY\(-850px\)/);
    assert(!sent.some((packet) => packet.type === 'board:visibility'));
});

test('a read-only response can arrive before the permission broadcast and must stop a pending launch', async (t) => {
    const { board, launch, sent, receive } = fixture(t);
    receive(initial);
    launch.click(); await flush();
    const request = sent.find((packet) => packet.type === 'board:visibility');
    receive({ type: 'board:error', operation: request.type, presentationId: request.presentationId, code: 'BOARD_READ_ONLY' });
    assert(sent.some((packet, index) => index > sent.indexOf(request) && packet.type === 'board:presentation-sync'));
    receive({ ...initial, studentCanEdit: false, permissionVersion: 1 });
    assert(!board.isOpen());
    assert(launch.disabled && launch.hidden);
    receive({ ...initial, permissionVersion: 2 });
    assert(!launch.disabled && !launch.hidden);
});
