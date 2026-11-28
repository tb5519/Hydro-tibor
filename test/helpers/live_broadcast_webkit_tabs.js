const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

// Browser packets travel through the real Hydro handler and its Mongo-backed
// room. A small adapter stands in for page content; the multi-viewer browser
// test covers the full mirror and Monaco renderer.
module.exports = async function checkTabs(t, { model, connection, hello, settle }) {
    let playwright;
    try { playwright = require('playwright'); } catch {
        playwright = require(path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
    }
    const browser = await playwright.webkit.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const source = buildSync({ entryPoints: [path.join(__dirname, '../../packages/ui-default/components/live_share/controller.ts')],
        bundle: true, write: false, format: 'iife', globalName: 'Sharing',
        external: ['./mirror', './editor', './frames', './drawing', './ide', './broadcast_adapters'] }).outputFiles[0].text;
    const teacher = connection(2); await hello(teacher, 2, { activate: true });
    const url = '/d/class-a/p/1000'; const grant = await model.issuePageGrant(10, 'class-a', url);
    const origin = 'https://local-share.test';
    await context.route(origin + '/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><meta charset="utf-8"><title>学员窗口</title><main><textarea id="draft">本页草稿</textarea></main>' }));
    const tabs = [];
    async function learner(focused) {
        const page = await context.newPage();
        await page.goto(origin + url);
        await page.addScriptTag({ content: source });
        await page.clock.install({ time: new Date() });
        await page.clock.pauseAt(new Date(Date.now() + 500));
        const tab = { page, conn: connection(10), next: 0 }; tabs.push(tab);
        await tab.conn.instance.prepare();
        await page.evaluate(({ grant, focused }) => {
            // Separate visible windows can both be onscreen; only one has input focus.
            window.inputFocused = focused;
            Object.defineProperty(document, 'hidden', { get: () => false });
            Object.defineProperty(document, 'hasFocus', { value: () => window.inputFocused });
            window.BroadcastChannel = undefined;
            window.outbound = [];
            class Socket extends EventTarget {
                constructor() { super(); this.readyState = 0; this.bufferedAmount = 0; window.socket = this; }
                send(raw) {
                    if (raw === 'ping') this.dispatchEvent(new MessageEvent('message', { data: 'pong' }));
                    else window.outbound.push(JSON.parse(raw));
                }
                close() { this.readyState = 3; this.dispatchEvent(new CloseEvent('close')); }
            }
            Sharing.installLiveShare({ enabled: true, canTeach: false, uid: 10, socketUrl: '/conn', pageGrant: grant }, {
                socketFactory: () => new Socket(),
                loadBroadcastAdapters: async () => ({ attachBroadcastViewer(options) {
                    options.container.textContent = '教师讲解'; queueMicrotask(options.onReady);
                    return { setConnected() {}, receive() {}, dispose() {} };
                } }),
            });
        }, { grant, focused });
        await page.clock.runFor(100);
        await page.evaluate(() => {
            window.socket.readyState = 1; window.socket.dispatchEvent(new Event('open'));
        });
        return tab;
    }
    async function flush() {
        for (const tab of tabs) {
            const sends = await tab.page.evaluate(() => outbound.splice(0));
            for (const packet of sends) await tab.conn.instance.message(packet);
        }
        await settle();
        for (const tab of tabs) {
            const messages = tab.conn.sent.slice(tab.next); tab.next = tab.conn.sent.length;
            await tab.page.evaluate((incoming) => {
                for (const data of incoming) socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
            }, messages);
        }
    }
    const displays = (tab) => tab.page.locator('.teacher-broadcast-overlay').count();
    const active = await learner(true); await flush();
    await teacher.instance.message({ type: 'broadcast:start', studentUids: [10] });
    await flush();
    assert.equal(await displays(active), 1);
    const other = await learner(false); await flush();
    assert.equal(await displays(active), 1, 'another visible, unfocused window opening must not expose the learner’s page');
    assert.equal(await displays(other), 0);
    for (let beat = 0; beat < 3; beat++) {
        await Promise.all(tabs.map(tab => tab.page.clock.runFor(20001)));
        await flush();
        assert.equal(await displays(active), 1, 'background keepalives must not claim the shared view');
        assert.equal(await displays(other), 0);
    }
    await active.page.evaluate(() => { window.inputFocused = false; window.dispatchEvent(new Event('blur')); });
    await other.page.evaluate(() => { window.inputFocused = true; window.dispatchEvent(new Event('focus')); });
    await flush();
    assert.equal(await displays(other), 1, 'intentional activation brings the share to the selected window');
    assert.equal(await displays(active), 0);
    await Promise.all(tabs.map(tab => tab.page.clock.runFor(20001))); await flush();
    assert.equal(await displays(other), 1);
    const sessionId = teacher.sent.find(m => m.type === 'broadcast:started').sessionId;
    await teacher.instance.message({type:'broadcast:stop',sessionId});
    await flush();
    assert.equal(await displays(other), 0);
    assert.equal(await other.page.locator('#draft').inputValue(), '本页草稿');
};
