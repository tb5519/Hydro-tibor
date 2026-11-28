const assert = require('node:assert/strict');
const path = require('node:path');
const { it } = require('node:test');
const { JSDOM } = require('jsdom');
const { buildSync } = require('esbuild');
const repo = path.resolve(__dirname, '..');
const bundle = buildSync({ absWorkingDir: repo, entryPoints: ['packages/ui-default/components/live_share/controller.ts'],
    bundle: true, write: false, format: 'iife', globalName: 'ObserveController',
    external: ['./mirror', './editor', './frames', './drawing', './ide', './broadcast_adapters'],
}).outputFiles[0].text;
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

async function fixture(t, { student = false, storage = {} } = {}) {
    const dom = new JSDOM('<!doctype html><html><body><main id="original"><textarea id="code">student draft</textarea></main><button data-live-share-open>共享模式</button><button data-live-observe-open>学员画面</button></body></html>', {
        url: 'https://observe.test/p/1', runScripts: 'outside-only', pretendToBeVisual: true,
    });
    const w = dom.window; const sockets = []; const made = {}; let captures = 0;
    w.scrollTo = () => {}; w.BroadcastChannel = undefined;
    const nativeTimeout = w.setTimeout.bind(w);
    w.setTimeout = (callback, delay, ...args) => nativeTimeout(callback, delay >= 700 ? 5 : delay, ...args);
    Object.defineProperty(w.navigator, 'mediaDevices', { value: {
        getDisplayMedia() { captures++; throw new Error('A page observation must not capture the desktop'); },
        getUserMedia() { captures++; throw new Error('A page observation must not open devices'); },
    } });
    for (const [key, value] of Object.entries(storage)) w.sessionStorage.setItem(key, value);
    class Socket extends w.EventTarget {
        constructor() { super(); this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); }
        send(raw) { this.sent.push(raw === 'ping' ? raw : JSON.parse(raw)); }
        open() { this.readyState = 1; this.dispatchEvent(new w.Event('open')); }
        deliver(data) { this.dispatchEvent(new w.MessageEvent('message', { data: JSON.stringify(data) })); }
        close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new w.CloseEvent('close', { code })); }
    }
    const adapters = {};
    for (const name of ['attachSourceMirror', 'attachViewerMirror', 'attachSourceEditors', 'attachViewerEditors',
        'attachSourceFrames', 'attachViewerFrames', 'attachSourceIde', 'attachViewerIde', 'attachTemporaryDrawing']) {
        adapters[name] = () => {
            (made[name] ||= []).push(true);
            return { dispose() {}, setConnected() {}, getPendingDrafts() { return []; } };
        };
    }
    w.eval(bundle);
    const uid = student ? 5 : 2;
    const config = { enabled: true, uid, canTeach: !student, domainId: 'python', socketUrl: '/live-share/conn', pageGrant: 'initial-grant' };
    const cleanup = w.ObserveController.installLiveShare(config, { socketFactory: () => new Socket(), loadAdapters: async () => adapters });
    t.after(() => { cleanup(); dom.window.close(); });
    await settle();
    const connect = async () => {
        if (!sockets.length) w.document.querySelector('[data-live-share-open]').click();
        await settle();
        const socket = sockets.at(-1);
        socket.open(); socket.deliver({ type: 'ready' }); await settle();
        return socket;
    };
    return { w, made, sockets, connect, get captures() { return captures; } };
}

it('ignores a retired entry and clears its saved session instead of reconnecting with edit access', async (t) => {
    const key = 'onebyone.live-share.resume:2';
    const f = await fixture(t, { storage: { [key]: JSON.stringify({ studentUid: 5, mode: 'observe' }) } });
    assert.equal(f.w.sessionStorage.getItem(key), null);
    f.w.document.querySelector('[data-live-observe-open]').click();
    await settle();
    assert.equal(f.w.document.querySelector('.live-share-picker'), null);
    const socket = await f.connect();
    assert(!socket.sent.some((item) => item.type === 'start'));
    socket.deliver({ type: 'students', students: [{ uid: 5, name: '学员5', online: true }] });
    f.w.document.querySelector('.live-share-student').click();
    await settle();
    assert.equal(socket.sent.filter((item) => item.type === 'start').length, 1);
});

it('ignores late legacy observation messages on both ends without starting a viewer or collecting student data', async (t) => {
    for (const student of [false, true]) {
        const f = await fixture(t, { student });
        const socket = await f.connect();
        const pageId = socket.sent.find((item) => item.type === 'hello').pageId;
        const legacy = { type: student ? 'share-start' : 'started', mode: 'observe',
            sessionId: 'old-observation', connectionId: 'old-observation', studentUid: 5, teacherUid: 2, pageId };
        socket.deliver(legacy);
        socket.deliver({ type: 'observe:sync', sessionId: legacy.sessionId, pageId });
        await settle();
        assert.equal(f.made.attachSourceMirror?.length || 0, 0);
        assert.equal(f.made.attachViewerMirror?.length || 0, 0);
        assert.equal(f.w.document.querySelector('.live-share-overlay, .live-share-notice'), null);
        assert(!socket.sent.some((item) => ['relay', 'observe:sync'].includes(item.type)));
        assert.equal(f.captures, 0);
    }
});
