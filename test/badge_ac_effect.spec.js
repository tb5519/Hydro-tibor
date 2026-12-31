const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { transformSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'packages/ui-default/components/badge_ac_effect.ts'), 'utf8');
const compiled = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
const deferred = () => {
    let resolve; let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(options = {}) {
    const images = []; const sounds = []; const timers = new Map(); const listeners = new Map(); let nextId = 0;
    class Element {
        constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.classes = new Set();
            this.classList = { add: (value) => this.classes.add(value), remove: (value) => this.classes.delete(value) }; }
        appendChild(child) { child.remove(); this.children.push(child); child.parent = this; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this); this.parent = null; }
        setAttribute(name, value) { this.attributes[name] = value; }
        removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this._src = ''; }
    }
    class Image extends Element {
        constructor() { super('img'); this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0;
            this.decoded = deferred(); if (options.noDecode) this.decode = undefined; images.push(this); }
        set src(value) { this._src = value; if (options.cached) { this.complete = true; this.naturalWidth = 384; this.naturalHeight = 384; } }
        get src() { return this._src; }
        load(width = 384, height = 384) { this.complete = true; this.naturalWidth = width; this.naturalHeight = height; this.onload?.(); }
        decode() { this.decodeCalls = (this.decodeCalls || 0) + 1;
            if (options.decodeThrows) throw Error('Safari decode exception'); return this.decoded.promise; }
    }
    class Audio extends Element {
        constructor(src) { super('audio'); this.src = src; this.calls = []; this.pauseCalls = 0; sounds.push(this); }
        set src(value) { this._src = value; }
        get src() { return this._src; }
        set volume(value) { if (!options.readonlyVolume) this._volume = value; }
        get volume() { return this._volume ?? 1; }
        load() {}
        play() { this.calls.push({ src: this.src, volume: this.volume, muted: !!this.muted, visibleEffects: document.body.children.length });
            if (options.delayedSound && this.src === theme.themeSound) return options.delayedSound.promise;
            if (options.delayedPrime && this.calls.length === 1) return options.delayedPrime.promise;
            return options.audioBlocked ? Promise.reject(Error('autoplay blocked')) : Promise.resolve(); }
        pause() { this.pauseCalls++; }
    }
    const events = {
        addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
        removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    };
    const document = { ...events, body: new Element('body'), createElement: (tag) => new Element(tag) };
    const entries = new Map();
    const window = { ...events,
        sessionStorage: { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) },
        setTimeout(fn, delay) { timers.set(++nextId, { fn, delay }); return nextId; },
        clearTimeout(id) { timers.delete(id); }, requestAnimationFrame: (fn) => window.setTimeout(fn, 16),
        cancelAnimationFrame: (id) => timers.delete(id),
    };
    const module = { exports: {} };
    vm.runInNewContext(compiled, { module, exports: module.exports, document, window, Image, Audio,
        Date: { now: () => options.now?.() ?? Date.now() }, navigator: { connection: { saveData: !!options.saveData } } });
    const create = module.exports.createBadgeAcThemePlayer;
    return { create, images, sounds, timers, document, listeners,
        fire(name, event = { persisted: false }) { for (const fn of [...(listeners.get(name) || [])]) fn(event); },
        run(delay) { for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.fn(); } },
    };
}
const theme = { acImage: '/d/Python/badge/7/ac-image?v=version-1', name: '勇者', themeSound: '/sound?v=1' };
it('uses the selected badge volume at AC and never starts an audio element for silent effects', async () => {
    for (const [value, expected] of [[0, 0], [65, 0.65], [100, 1], [undefined, 0.25], [-1, 0.25], [101, 0.25], ['70', 0.25]]) {
        const f = fixture();
        const player = f.create({ ...theme, themeSoundVolume: value });
        f.fire('pointerdown'); await settle();
        if (!expected) assert.equal(f.sounds.length, 0);
        const playback = player.play();
        f.images[0].load(); f.images[0].decoded.resolve(); await settle();
        if (expected) assert.equal(f.sounds[0].calls.at(-1).volume, expected);
        else assert.equal(f.sounds.length, 0);
        assert.equal(f.document.body.children.length, 1, 'mute keeps the visual effect');
        player.dispose(); await playback;
    }
});
it('a gesture only plays silent PCM, even if Safari ignores volume changes or delays the unlock promise', async () => {
    const prime = deferred();
    const f = fixture({ readonlyVolume: true, delayedPrime: prime, cached: true });
    const player = f.create(theme);
    f.fire('pointerdown'); f.fire('keydown'); await settle();
    const audio = f.sounds[0];
    assert.equal(audio.calls.length, 1);
    assert.equal(audio.calls[0].volume, 1);
    assert.match(audio.calls[0].src, /^data:audio\/wav;base64,/);
    const wav = Buffer.from(audio.calls[0].src.split(',')[1], 'base64');
    assert.equal(wav.readUInt16LE(34), 8);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    assert.ok(wav.subarray(44).every(sample => sample === 128), 'all unsigned samples are digital silence');
    prime.resolve(); await settle();
    assert.equal(audio.muted, true);
    assert.equal(audio.src, theme.themeSound);
    f.fire('pointerdown'); f.fire('keydown'); await settle();
    assert.equal(audio.calls.length, 1, 'a later gesture cannot start the prepared track');
    f.images[0].decoded.resolve(); const result = player.play('first'); await settle();
    assert.deepEqual(audio.calls[1], { src: theme.themeSound, volume: 1, muted: false, visibleEffects: 1 });
    player.dispose(); await result;
});
it('discards a delayed real sound, without waiting 12 seconds or resuming its source later', async () => {
    const delayedSound = deferred();
    const f = fixture({ delayedSound, cached: true });
    const player = f.create(theme);
    f.images[0].decoded.resolve(); const result = player.play('slow'); await settle();
    const audio = f.sounds[0];
    assert.equal(audio.calls.at(-1).src, theme.themeSound);
    f.run(1200); await settle();
    assert.equal(audio.muted, true);
    assert.equal(audio.src, '');
    delayedSound.resolve(); await settle();
    assert.equal(audio.muted, true);
    f.run(2200); f.run(340); await result;
    assert.equal(f.timers.size, 0);
    player.dispose();
});
it('never replays a consumed result after a reload, while different results and previews still work', async () => {
    const f = fixture({ noDecode: true, cached: true });
    for (const [id, expected] of [['first', 1], ['first', 0], ['second', 1], [undefined, 1], [undefined, 1]]) {
        const player = f.create(theme);
        const result = player.play(id); await settle();
        assert.equal(f.document.body.children.length, expected);
        player.dispose(); await result;
    }
});
it('hiding the tab cancels both pending and visible effects, and consumes hidden results', async () => {
    for (const started of [true, false]) {
        const f = fixture({ cached: true });
        const player = f.create(theme);
        const first = player.play('started');
        if (started) f.images[0].decoded.resolve();
        await settle();
        assert.equal(f.document.body.children.length, Number(started));
        f.document.hidden = true; f.fire('visibilitychange'); await first;
        f.images[0].decoded.resolve(); await player.play('hidden'); await settle();
        assert.equal(f.sounds[0].muted, true);
        assert.equal(f.sounds[0].src, '');
        assert.equal(f.document.body.children.length, 0);
        f.document.hidden = false; f.fire('visibilitychange');
        await player.play('hidden'); await settle();
        assert.equal(f.document.body.children.length, 0);
        assert.equal(f.timers.size, 0);
        player.dispose();
    }
});
it('does not revive an AC after the browser suspended the image wait timer', async () => {
    let now = 1000;
    const f = fixture({ cached: true, now: () => now });
    const player = f.create(theme);
    const result = player.play('old');
    now += 60_000; f.images[0].decoded.resolve(); await result;
    assert.equal(f.document.body.children.length, 0);
    assert.equal(f.sounds[0].calls.filter(call => call.src === theme.themeSound).length, 0);
    player.dispose();
});
it('keeps the full-resolution original through preparation, decoding and display without a thumbnail or canvas substitute', async () => {
    const f = fixture(); const player = f.create(theme);
    const playback = player.play();
    const image = f.images[0];
    image.load(2048, 1536); image.decoded.resolve(); await settle();
    const frame = f.document.body.children[0].children[0];
    assert.strictEqual(frame.children[1], image);
    assert.equal(image.src, theme.acImage);
    assert.equal(image.naturalWidth, 2048);
    assert.equal(image.naturalHeight, 1536);
    assert.equal(f.images.length, 1, 'display reuses the decoded original instead of requesting a smaller second image');
    assert.equal(frame.children.some((child) => child.tag === 'canvas'), false);
    assert.equal(image.attributes.srcset, undefined);
    player.dispose(); await playback;
});
it('administrator simulation uses the same original-image player for saved artwork and a newly selected local file', async () => {
    const previewSource = fs.readFileSync(path.join(root, 'packages/ui-default/components/badge_ac_preview.ts'), 'utf8');
    const previewCompiled = transformSync(previewSource, { loader: 'ts', format: 'cjs' }).code;
    for (const uploading of [false, true]) {
        const f = fixture(); const clickHandlers = {}; const revoked = [];
        const preview = {
            dataset: { acImage: theme.acImage }, classList: { add() {}, remove() {} },
            addEventListener: (name, handler) => { clickHandlers[name] = handler; },
            removeEventListener() {},
        };
        const fields = {
            '[data-badge-ac-preview]': preview,
            '[name="acImage"]': { files: uploading ? [{ size: 4096 }] : [] },
            '[name="short"]': { value: theme.name }, '[name="title"]': { value: '' },
        };
        f.document.querySelector = (selector) => fields[selector] || null;
        const module = { exports: {} };
        vm.runInNewContext(previewCompiled, {
            module, exports: module.exports,
            require: (name) => {
                if (name === './badge_ac_effect') return { createBadgeAcThemePlayer: f.create };
                assert.equal(name, './notification');
                return { default: { info: () => assert.fail('valid artwork must be previewable') }, __esModule: true };
            },
            document: f.document,
            URL: { createObjectURL: () => 'blob:full-resolution-upload', revokeObjectURL: (url) => revoked.push(url) },
        });
        const dispose = module.exports.bindBadgeAcPreview();
        const playback = clickHandlers.click({ preventDefault() {}, stopImmediatePropagation() {} });
        const image = f.images[0]; image.load(2048, 1536); image.decoded.resolve(); await settle();
        assert.equal(image.src, uploading ? 'blob:full-resolution-upload' : theme.acImage);
        assert.strictEqual(f.document.body.children[0].children[0].children[1], image);
        assert.equal(image.naturalWidth, 2048);
        f.run(2200); f.run(340); await playback;
        assert.equal(preview.disabled, false);
        assert.deepEqual(revoked, uploading ? ['blob:full-resolution-upload'] : []);
        dispose();
    }
});
it('prepares the exact image immediately and waits for full decode before attaching it or playing audible sound', async () => {
    const f = fixture(); const player = f.create(theme);
    assert.equal(f.images.length, 1, 'cold page starts image download before any AC');
    const image = f.images[0]; assert.equal(image.src, theme.acImage);
    const playback = player.play(); assert.strictEqual(player.play(), playback, 'one effect for overlapping result messages');
    await settle(); assert.equal(f.document.body.children.length, 0);
    assert.equal(f.sounds[0].calls.filter((call) => call.src === theme.themeSound).length, 0);
    image.load(); await settle();
    assert.equal(image.decodeCalls, 1);
    assert.equal(f.document.body.children.length, 0, 'load alone cannot expose partially decoded pixels');
    image.decoded.resolve(); await settle();
    const frame = f.document.body.children[0].children[0];
    assert.strictEqual(frame.children[1], image, 'the decoded image is inserted without a second image request');
    assert.equal(f.images.length, 1);
    assert.deepEqual(f.sounds[0].calls.filter((call) => call.src === theme.themeSound), [{ src: theme.themeSound, volume: 0.25, muted: false, visibleEffects: 1 }]);
    f.run(16); assert.equal(f.document.body.children[0].classes.has('is-visible'), true);
    f.sounds[0].onended(); f.run(340); await playback;
    assert.equal(f.document.body.children.length, 0); player.dispose();
});
it('uses a cached, decoded image immediately and preserves the full celebration duration', async () => {
    const f = fixture({ cached: true }); const player = f.create({ acImage: theme.acImage });
    assert.equal(f.images[0].decodeCalls, 1); f.images[0].decoded.resolve(); await settle();
    const playback = player.play(); await settle();
    assert.equal(f.document.body.children.length, 1);
    assert.equal([...f.timers.values()].some((timer) => timer.delay === 4000), false);
    f.run(2200); assert.equal(f.document.body.children.length, 1);
    f.run(340); await playback; assert.equal(f.document.body.children.length, 0); player.dispose();
});
it('uses a text celebration on failed or excessively slow downloads instead of broken pixels', async () => {
    for (const failure of ['network', 'timeout', 'invalid-size']) {
        const f = fixture(); const player = f.create({ acImage: theme.acImage, name: theme.name }); const playback = player.play();
        if (failure === 'network') f.images[0].onerror();
        if (failure === 'invalid-size') f.images[0].load(384, 0);
        if (failure === 'timeout') f.run(4000);
        await settle();
        const frame = f.document.body.children[0].children[0];
        assert.equal(frame.children.some((child) => child.tag === 'img'), false);
        assert.equal(frame.children[1].textContent, '勇者 · 满分 AC');
        if (failure === 'timeout') { f.images[0].load(); f.images[0].decoded.resolve(); await settle();
            assert.equal(frame.children.some((child) => child.tag === 'img'), false, 'late pixels do not replace an active celebration'); }
        f.run(2200); f.run(340); await playback; player.dispose();
    }
});
it('uses a successfully loaded image when decode rejects, throws or is unavailable and starts sound with it', async () => {
    for (const failure of ['reject', 'throw', 'unavailable']) {
        const f = fixture({ decodeThrows: failure === 'throw', noDecode: failure === 'unavailable' });
        const player = f.create(theme); const playback = player.play(); await settle();
        assert.equal(f.document.body.children.length, 0);
        assert.equal(f.sounds[0].calls.filter((call) => call.src === theme.themeSound).length, 0);
        f.images[0].load();
        if (failure === 'reject') f.images[0].decoded.reject(Error('Safari decode rejected a valid image'));
        await settle();
        const frame = f.document.body.children[0].children[0];
        assert.strictEqual(frame.children[1], f.images[0]);
        assert.deepEqual(f.sounds[0].calls.filter((call) => call.src === theme.themeSound), [{ src: theme.themeSound, volume: 0.25, muted: false, visibleEffects: 1 }]);
        player.dispose(); await playback; assert.equal(f.timers.size, 0);
    }
});
it('uses and caches a loaded image within the wait budget when decode hangs without playing twice', async () => {
    const f = fixture(); const player = f.create(theme); const playback = player.play();
    f.images[0].load(); await settle(); assert.equal(f.document.body.children.length, 0);
    f.run(4000); await settle();
    assert.strictEqual(f.document.body.children[0].children[0].children[1], f.images[0]);
    f.images[0].decoded.resolve(); await settle();
    assert.equal(f.document.body.children.length, 1);
    assert.equal(f.sounds[0].calls.filter((call) => call.src === theme.themeSound).length, 1);
    f.sounds[0].onended(); f.run(340); await playback;
    const second = player.play(); await settle();
    assert.equal(f.images.length, 1); assert.equal(f.document.body.children.length, 1);
    assert.equal([...f.timers.values()].some((timer) => timer.delay === 4000), false);
    player.dispose(); await second; assert.equal(f.timers.size, 0);
});
it('does not retry a failed download automatically but retries on the next celebration', async () => {
    const f = fixture(); const player = f.create({ acImage: theme.acImage }); const first = player.play();
    f.images[0].onerror(); await settle();
    assert.equal(f.images.length, 1); assert.equal(f.document.body.children[0].children[0].children[1].tag, 'div');
    f.run(2200); f.run(340); await first; await settle(); assert.equal(f.images.length, 1);
    const second = player.play(); assert.equal(f.images.length, 2);
    f.images[1].load(); f.images[1].decoded.resolve(); await settle();
    assert.strictEqual(f.document.body.children[0].children[0].children[1], f.images[1]);
    player.dispose(); await second; assert.equal(f.timers.size, 0);
});
it('keeps a timed-out network request so a late successful image is available on the next celebration', async () => {
    const f = fixture(); const player = f.create({ acImage: theme.acImage }); const first = player.play();
    f.run(4000); await settle(); const frame = f.document.body.children[0].children[0];
    assert.equal(frame.children[1].tag, 'div');
    f.images[0].load(); f.images[0].decoded.resolve(); await settle();
    assert.equal(frame.children[1].tag, 'div', 'late pixels never replace the current text celebration');
    f.run(2200); f.run(340); await first;
    const second = player.play(); await settle();
    assert.equal(f.images.length, 1);
    assert.strictEqual(f.document.body.children[0].children[0].children[1], f.images[0]);
    player.dispose(); await second; assert.equal(f.timers.size, 0);
});
it('cancels pending decode on navigation or disposal and never displays the old badge afterward', async () => {
    for (const navigate of [false, true]) {
        const f = fixture(); const player = f.create(theme); const playback = player.play();
        f.images[0].load();
        if (navigate) f.fire('pagehide'); else player.dispose();
        await playback; f.images[0].decoded.resolve(); await settle();
        assert.equal(f.document.body.children.length, 0); assert.equal(f.images[0].src, '');
        assert.equal(f.listeners.get('pointerdown').size, 0); assert.equal(f.listeners.get('keydown').size, 0);
        assert.equal(f.listeners.get('pagehide').size, 0); assert.equal(f.timers.size, 0);
    }
});
it('keeps a restored back/forward-cache page usable without resuming an old effect', async () => {
    const f = fixture({ cached: true }); const player = f.create(theme); const first = player.play();
    f.fire('pagehide', { persisted: true }); await first;
    f.images[0].decoded.resolve(); await settle();
    assert.equal(f.document.body.children.length, 0);
    const second = player.play(); await settle();
    assert.equal(f.document.body.children.length, 1); assert.equal(f.images.length, 1);
    f.fire('pagehide', { persisted: true }); await second; assert.equal(f.document.body.children.length, 0);
    player.dispose();
});
it('cancels a visible effect and its completion promise when its owner is disposed', async () => {
    const f = fixture({ cached: true }); const player = f.create(theme); f.images[0].decoded.resolve();
    const playback = player.play(); await settle(); assert.equal(f.document.body.children.length, 1);
    player.dispose(); await playback; f.run(16); assert.equal(f.document.body.children.length, 0);
    assert.equal(f.sounds[0].onended, null); assert.equal(f.timers.size, 0);
});
it('removes a fading effect and all animation timers on disposal or back/forward-cache navigation', async () => {
    for (const navigate of [false, true]) {
        const f = fixture({ cached: true }); const player = f.create({ acImage: theme.acImage });
        f.images[0].decoded.resolve(); const playback = player.play(); await settle();
        f.run(2200); assert.equal(f.document.body.children.length, 1);
        if (navigate) f.fire('pagehide', { persisted: true }); else player.dispose();
        await playback;
        assert.equal(f.document.body.children.length, 0); assert.equal(f.timers.size, 0);
        player.dispose();
    }
});
it('late audio priming cannot pause or reset the real celebration', async () => {
    const prime = deferred(); const f = fixture({ delayedPrime: prime, cached: true }); const player = f.create(theme);
    f.images[0].decoded.resolve(); const playback = player.play(); await settle();
    const pauses = f.sounds[0].pauseCalls; prime.resolve(); await settle();
    assert.equal(f.sounds[0].pauseCalls, pauses); assert.equal(f.sounds[0].volume, 0.25);
    player.dispose(); await playback;
});
it('supports sound-only themes, blocked audio and Save-Data without fetching optional images early', async () => {
    const f = fixture({ saveData: true, audioBlocked: true }); const player = f.create(theme);
    assert.equal(f.images.length, 0); const playback = player.play(); assert.equal(f.images.length, 1);
    f.images[0].load(); f.images[0].decoded.resolve(); await settle();
    f.run(2200); f.run(340); await playback; player.dispose();
    const g = fixture(); const sound = g.create({ themeSound: '/sound', name: '勇者' }); const soundPlayback = sound.play(); await settle();
    assert.equal(g.images.length, 0); assert.equal(g.document.body.children.length, 1);
    g.sounds[0].onended(); g.run(340); await soundPlayback; sound.dispose();
});
it('starts HTML preload during parsing on both entry pages, deduplicates by version and keeps audio idle', () => {
    const partial = fs.readFileSync(path.join(root, 'packages/ui-default/templates/partials/badge_ac_preload.html'), 'utf8');
    const script = partial.match(/<script>([\s\S]*?)<\/script>/)[1].replace("{{ badgeAcTheme|json|jsesc|safe }}", JSON.stringify(theme));
    const links = []; const events = {}; const idle = [];
    const context = { document: { readyState: 'loading', head: { appendChild: (link) => links.push(link) },
        createElement: () => ({ setAttribute() {} }) }, navigator: { connection: {} },
    window: { addEventListener: (name, fn) => { events[name] = fn; }, requestIdleCallback: (fn) => idle.push(fn) } };
    vm.runInNewContext(script, context);
    assert.equal(links.length, 1); assert.equal(links[0].href, theme.acImage); assert.equal(links[0].rel, 'preload');
    vm.runInNewContext(script, context); assert.equal(links.length, 1);
    events.load(); assert.equal(links.length, 1); idle[0](); assert.equal(links.length, 2); assert.equal(links[1].as, 'audio');
    vm.runInNewContext(script.replace('version-1', 'version-2'), context); assert.equal(links.length, 3);
    for (const filename of ['problem_detail.html', 'record_detail.html']) {
        const template = fs.readFileSync(path.join(root, 'packages/ui-default/templates', filename), 'utf8');
        assert.match(template, /include 'partials\/badge_ac_preload.html'/);
    }
    const privatePage = { ...context, navigator: { connection: { saveData: true } } };
    vm.runInNewContext(script.replace('version-1', 'version-3'), privatePage); assert.equal(links.length, 3);
});
