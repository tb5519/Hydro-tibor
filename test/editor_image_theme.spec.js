const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { it } = require('node:test');
const { transformSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const appRequire = createRequire(path.join(root, 'packages/hydrooj/package.json'));
function load(filename, dependencies = {}) {
    const module = { exports: {} };
    const code = transformSync(fs.readFileSync(path.join(root, filename), 'utf8'), {
        loader: 'ts', format: 'cjs', target: 'node20', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code;
    new Function('require', 'module', 'exports', code)(
        (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : appRequire(name), module, module.exports,
    );
    return module.exports;
}
const lib = load('packages/hydrooj/src/lib/editor_image_theme.ts');
const AdmZip = appRequire('adm-zip');
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6R0sAAAAASUVORK5CYII=', 'base64');
function archive(files, modify) {
    const zip = new AdmZip();
    for (const [name, value] of Object.entries(files)) zip.addFile(name, Buffer.isBuffer(value) ? value : Buffer.from(value));
    if (modify) modify(zip);
    return zip.toBuffer();
}
function parse(files, modify) { return lib.parseEditorThemeZip(archive(files, modify), '我的主题.zip'); }

it('accepts a folder of arbitrary-named artwork without configuration, keeping screenshot out of the background', () => {
    const result = parse({ '我的素材/星空.png': image, 'preview.png': image, 'README.txt': '上传后给图片选择区域。' });
    assert.equal(result.design.name, '我的主题');
    assert.equal(result.files.length, 2);
    const names = new Map(result.files.map((file) => [file.id, file.name]));
    assert.equal(names.get(result.design.slots.background.assetId), '我的素材/星空.png');
    assert.equal(names.get(result.design.previewAssetId), 'preview.png');
    assert.equal(result.design.base, 'ocean');
    assert.equal(result.design.overlay, 0.86);
    assert.deepEqual(result.design.controls, {}, 'Existing packages keep their original text controls');
});

it('does not turn a full-interface screenshot into a live skin if the package has only a preview', () => {
    const result = parse({ 'preview.png': image });
    assert.deepEqual(result.design.slots, {});
    assert.equal(result.design.previewAssetId, result.files[0].id);
});

it('imports a complete simple manifest by filenames, including preview, thumbnail, poster and independent image slots', () => {
    const result = parse({ 'main.png': image, 'panel.png': image, 'preview.png': image, 'thumb.png': image,
        'theme.json': JSON.stringify({ version: 1, name: '星海', base: 'mist', overlay: 0.71,
            palette: { text: '#F8FAFC', accent: '#2563eb' }, preview: 'preview.png', thumbnail: 'thumb.png', poster: 'main.png',
            slots: { background: { file: 'main.png', position: 'right top' }, editor: 'panel.png',
                submitButton: { asset: 'panel.png', fit: 'stretch' } } }) });
    assert.equal(result.design.name, '星海');
    assert.equal(result.design.overlay, 0.71);
    assert.equal(result.design.slots.background.position, 'right top');
    assert.equal(result.design.slots.submitButton.fit, 'stretch');
    assert.equal(result.files.find((file) => file.id === result.design.thumbnailAssetId).name, 'thumb.png');
    assert.equal(result.files.find((file) => file.id === result.design.posterAssetId).name, 'main.png');
});

it('imports transparent image controls by filename with independent dimensions and hover/active artwork', () => {
    const controls = Object.fromEntries(lib.EDITOR_THEME_CONTROLS.map((key) => [key, '控件/剑.png']));
    controls.run = { file: '控件/剑.png', width: 208, height: 64, hover: '控件/剑-亮.png', active: '控件/剑-按下.png' };
    controls.inputTitle = { asset: '控件/剑.png', width: 16, height: 16 };
    controls.emptyOutput = { asset: '控件/剑.png', width: 320, height: 120 };
    const source = parse({ '控件/剑.png': image, '控件/剑-亮.png': image, '控件/剑-按下.png': image,
        'theme.json': JSON.stringify({ version: 1, name: '图片控件', controls }) });
    const byName = Object.fromEntries(source.files.map((file) => [file.name, file.id]));
    assert.equal(Object.keys(source.design.controls).length, lib.EDITOR_THEME_CONTROLS.length);
    assert.deepEqual(source.design.controls.run, { assetId: byName['控件/剑.png'], width: 208, height: 64,
        hoverAssetId: byName['控件/剑-亮.png'], activeAssetId: byName['控件/剑-按下.png'] });
    assert.deepEqual(source.design.controls.submit, { assetId: byName['控件/剑.png'], width: 120, height: 40 });
    assert.deepEqual(source.design.controls.settingsTab, { assetId: byName['控件/剑.png'], width: 120, height: 40 });
    assert.equal(source.design.controls.inputTitle.width, 16);
    assert.equal(source.design.controls.emptyOutput.width, 320);
});

it('keeps existing twenty-control manifests compatible when the settings tab artwork is omitted', () => {
    const keys = lib.EDITOR_THEME_CONTROLS.filter((key) => key !== 'settingsTab');
    assert.equal(keys.length, 20);
    const source = parse({ 'main.png': image, 'theme.json': JSON.stringify({ version: 1,
        controls: Object.fromEntries(keys.map((key) => [key, 'main.png'])) }) });
    assert.equal(Object.keys(source.design.controls).length, 20);
    assert.equal(source.design.controls.settingsTab, undefined);
});

it('rejects unknown controls, executable configuration, missing media and non-image control states', () => {
    const mp4 = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
    for (const controls of [
        null, [], 'main.png', { unknown: 'main.png' }, { run: null }, { run: [] },
        { run: 'https://evil.test/button.png' }, { run: '../button.png' }, { run: 'missing.png' },
        { run: 'loop.mp4' }, { run: { asset: 'main.png', hover: 'loop.mp4' } },
        { run: { asset: 'main.png', active: 'loop.mp4' } }, { run: { asset: 'main.png', hover: null } },
        { run: { asset: 'main.png', active: 'missing.png' } },
        { run: { asset: 'main.png', onClick: 'alert(1)' } }, { run: { asset: 'main.png', style: 'position:fixed' } },
    ]) assert.throws(() => parse({ 'main.png': image, 'loop.mp4': mp4,
        'theme.json': JSON.stringify({ version: 1, controls }) }));
    const files = parse({ 'main.png': image }).files;
    const assetId = files[0].id;
    assert.throws(() => lib.normalizeEditorThemeDesign({ name: 'Bad', controls: { run: { assetId, url: 'https://evil.test' } } }, files));
    assert.throws(() => parse({ 'main.png': image,
        'theme.json': '{"version":1,"controls":{"__proto__":{"asset":"main.png"}}}' }));
});

it('accepts only bounded finite integer image-control dimensions without coercing strings or null', () => {
    const files = parse({ 'main.png': image }).files;
    const assetId = files[0].id;
    for (const [field, values] of [
        ['width', [0, 15, 321, 24.5, Infinity, NaN, '100', null, true]],
        ['height', [0, 15, 121, 24.5, Infinity, NaN, '40', null, true]],
    ]) for (const value of values) {
        assert.throws(() => lib.normalizeEditorThemeDesign({ name: 'Bad', controls: { run: { assetId, [field]: value } } }, files), /整数/);
    }
});

it('rejects path traversal, platform separators and symlink ZIP entries', () => {
    for (const name of ['../escape.png', '/absolute.png', 'C:/windows.png', 'folder\\escape.png', 'x/%2e%2e.png']) {
        assert.throws(() => parse({ 'safe.png': image }, (zip) => { zip.getEntry('safe.png').entryName = name; }), /路径/);
    }
    assert.throws(() => parse({ 'safe.png': image }, (zip) => { zip.getEntry('safe.png').attr = 0xa1ff0000; }), /符号链接/);
});

it('rejects duplicate names across case and Unicode normalization, plus encrypted files', () => {
    assert.throws(() => parse({ 'cat.png': image, 'CAT.png': image }), /重复/);
    assert.throws(() => parse({ 'é.png': image, 'é.png': image }), /重复/);
    assert.throws(() => parse({ 'safe.png': image }, (zip) => { zip.getEntry('safe.png').header.flags |= 1; }), /加密/);
});

it('rejects executable styles/scripts/SVG, malformed media and unexpected binary files', () => {
    for (const name of ['main.js', 'theme.css', 'button.svg', 'secret.html', 'notes.pdf']) {
        assert.throws(() => parse({ [name]: '<svg onload="alert(1)"></svg>' }), /不支持/);
    }
    assert.throws(() => parse({ 'main.png': Buffer.from('<html>disguised media</html>') }), /不支持/);
    assert.throws(() => lib.parseEditorThemeZip(Buffer.from('not a zip')), /ZIP/);
});

it('bounds expanded count and size before extracting media', () => {
    const files = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`${index}.png`, image]));
    assert.throws(() => parse(files), /64/);
    assert.throws(() => parse({ 'huge.png': image }, (zip) => { zip.getEntry('huge.png').header.size = 121 * 1024 * 1024; }), /过大/);
    assert.throws(() => parse({ 'main.png': image, 'theme.json': ' '.repeat(65537) }), /过大/);
});

it('rejects broken manifest version, syntax, missing asset references and script-like colors or positions', () => {
    for (const data of [
        { version: 2 },
        { version: 1, slots: { background: 'no.png' } },
        { version: 1, slots: { bogus: 'main.png' } },
        { version: 1, slots: { background: { file: 'main.png', position: 'url(https://evil.test)' } } },
        { version: 1, palette: { text: 'url(https://evil.test)' } },
        { version: 1, palette: { stylesheet: '#FFFFFF' } },
        { version: 1, palette: { text: '#FFFFFF00' } },
        { version: 1, preview: 'https://evil.test/preview.png' },
        { version: 1, overlay: 0.01 },
        { version: 1, base: 'unregistered' },
    ]) assert.throws(() => parse({ 'main.png': image, 'theme.json': JSON.stringify(data) }));
    assert.throws(() => parse({ 'main.png': image, 'theme.json': '{malformed' }), /JSON/);
});

it('permits passive background videos, requiring images for buttons, corners and preview', () => {
    const mp4 = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
    const result = parse({ 'loop.mp4': mp4, 'poster.png': image, 'theme.json': JSON.stringify({
        version: 1, slots: { background: 'loop.mp4' }, poster: 'poster.png',
    }) });
    assert.equal(result.files.find((file) => file.name === 'loop.mp4').type, 'video/mp4');
    for (const slot of ['toolbar', 'editor', 'panel', 'runButton', 'submitButton', 'corner']) {
        assert.throws(() => parse({ 'loop.mp4': mp4, 'theme.json': JSON.stringify({ version: 1, slots: { [slot]: 'loop.mp4' } }) }), /视频只能/);
    }
});

it('uses hashed object-storage paths rather than uploading user filenames as storage paths', () => {
    const asset = { id: 'b'.repeat(24), name: '我的素材/风景.PNG' };
    const target = lib.editorThemeStoragePath('domain:child', 'a'.repeat(32), asset);
    assert.match(target, /^editor-theme\/[a-f\d]{24}\/[a-f\d]{32}\/[a-f\d]{24}\.png$/);
    assert(!target.includes('child'));
    assert(!target.includes('风景'));
    assert.notEqual(target, lib.editorThemeStoragePath('domain:another', 'a'.repeat(32), asset));
});

it('exports reusable artwork and a portable manifest that roundtrips without badge or classroom bindings', async () => {
    const source = parse({ '素材/星海.png': image, 'preview.png': image, 'hover.png': image, 'active.png': image, 'theme.json': JSON.stringify({
        version: 1, name: '可复用设计', base: 'ocean', overlay: 0.82, preview: 'preview.png',
        slots: { background: { asset: '素材/星海.png', fit: 'cover', position: 'right top' }, submitButton: '素材/星海.png' },
        controls: { run: { asset: '素材/星海.png', width: 208, height: 64, hover: 'hover.png', active: 'active.png' },
            close: '素材/星海.png', settingsTab: { asset: '素材/星海.png', width: 42, height: 44 } },
    }) });
    const zip = await lib.exportEditorThemeZip(source.design, source.files, async (asset) => Readable.from([asset.data]));
    const exported = new AdmZip(zip);
    const manifest = JSON.parse(exported.readAsText('theme.json'));
    assert.equal(manifest.preview, 'preview.png');
    assert.equal(manifest.slots.background.asset, '素材/星海.png');
    assert.equal(manifest.slots.background.position, 'right top');
    assert.deepEqual(manifest.controls.run, { asset: '素材/星海.png', width: 208, height: 64, hover: 'hover.png', active: 'active.png' });
    assert.deepEqual(manifest.controls.close, { asset: '素材/星海.png', width: 120, height: 40 });
    assert.deepEqual(manifest.controls.settingsTab, { asset: '素材/星海.png', width: 42, height: 44 });
    assert(!Object.hasOwn(manifest, 'badgeId'));
    assert(!Object.hasOwn(manifest, 'domainId'));
    const reimported = lib.parseEditorThemeZip(zip, '可复用设计.zip');
    assert.deepEqual(reimported.design, source.design);
    assert.deepEqual(reimported.files.map((asset) => asset.name), source.files.map((asset) => asset.name));
});

it('bounds export reads by saved sizes and destroys malformed remote streams instead of returning corrupt packages', async () => {
    const source = parse({ 'image.png': image });
    let stream;
    await assert.rejects(lib.exportEditorThemeZip(source.design, source.files, async () => {
        stream = Readable.from([image, Buffer.from('unexpected extra bytes')]);
        return stream;
    }), /大小/);
    assert.equal(stream.destroyed, true);
    await assert.rejects(lib.exportEditorThemeZip(source.design, source.files, async () => Readable.from([image.subarray(0, 12)])), /完整/);
    let loaded = false;
    await assert.rejects(lib.exportEditorThemeZip(source.design, [{ ...source.files[0], size: 121 * 1024 * 1024 }], async () => {
        loaded = true;
        return image;
    }), /大小/);
    assert.equal(loaded, false);
});

const { eligibleAsset } = load('packages/hydrooj/src/lib/asset_storage.ts', {
    './background_video_path': load('packages/hydrooj/src/lib/background_video_path.ts'),
});
it('extends primary object storage only for exact editor-theme passive-media paths and matching content types', () => {
    const prefix = `editor-theme/${'a'.repeat(24)}/${'b'.repeat(32)}/${'c'.repeat(24)}`;
    assert.equal(eligibleAsset(`${prefix}.png`, 'image/png'), true);
    assert.equal(eligibleAsset(`${prefix}.mp4`, 'video/mp4'), true);
    assert.equal(eligibleAsset(`${prefix}.webm`, 'video/webm'), true);
    for (const [name, type] of [[`${prefix}.svg`, 'image/svg+xml'], [`${prefix}.png`, 'text/html'],
        [`${prefix}.mp4`, 'image/png'], ['editor-theme/arbitrary/file.png', 'image/png'],
        ['submission/a/movie.mp4', 'video/mp4']]) assert.equal(eligibleAsset(name, type), false);
});

let retired = [];
let retireFailure;
let galleryForUser = async () => ({ badgeCards: [] });
let redirectThemeAsset = () => false;
let signThemeAsset = async () => 'https://objects.example/theme.png';
const storageMeta = new Map();
const workspace = { LEGACY_WORKSPACE_ID: 'tang', resolveDomainWorkspaceId: (domain) => domain.workspaceId || 'tang',
    isPlatformAdmin: (uid) => uid === 100,
    getLegacyWorkspace: async () => ({ ownerUid: 2 }) };
const handlerModule = load('packages/hydrooj/src/handler/editor_theme.ts', {
    '../error': { NotFoundError: Error, PermissionError: Error, ValidationError: Error },
    '../lib/asset_delivery': { tryRedirectAsset: (...args) => redirectThemeAsset(...args) },
    '../lib/inline_image': load('packages/hydrooj/src/lib/inline_image.ts'),
    '../lib/asset_storage': { signDownloadLink: (...args) => signThemeAsset(...args) },
    '../lib/badge_theme_choice': load('packages/hydrooj/src/lib/badge_theme_choice.ts'),
    '../lib/editor_image_theme': lib, '../lib/user_badge_gallery': { getUserBadgeGallery: (...args) => galleryForUser(...args) },
    '../model/builtin': { PERM: { PERM_EDIT_DOMAIN: 1n }, PRIV: { PRIV_USER_PROFILE: 1, PRIV_EDIT_SYSTEM: 2, PRIV_MANAGE_ALL_DOMAIN: 4 } },
    '../model/storage': { getMeta: async (target) => storageMeta.get(target),
        get: async (target, range, meta) => {
            assert.equal(target, 'cached-theme.png');
            assert.equal(meta, storageMeta.get(target));
            return Readable.from([image]);
        }, del: async (paths) => {
        if (retireFailure?.(paths)) throw new Error('Storage retirement interrupted');
        retired.push(...paths);
    } },
    '../model/user': { setById: async () => {} }, '../model/workspace': workspace,
    '../service/server': { Handler: class {}, param: () => () => {}, Types: { String: {} } },
});

function matches(document, query) {
    return Object.entries(query).every(([key, condition]) => {
        if (key === '$or') return condition.some((item) => matches(document, item));
        if (key === '$and') return condition.every((item) => matches(document, item));
        const value = key === 'assets.path' ? document.assets?.map((asset) => asset.path) : document[key];
        if (!condition || typeof condition !== 'object' || condition instanceof Date) {
            return Array.isArray(value) ? value.includes(condition) : +value === +condition || value === condition;
        }
        return Object.entries(condition).every(([operator, operand]) => {
            if (operator === '$exists') return (value !== undefined) === operand;
            if (operator === '$lte') return value !== undefined && value <= operand;
            if (operator === '$gt') return value !== undefined && value > operand;
            if (operator === '$in') return Array.isArray(value) ? value.some((item) => operand.includes(item)) : operand.includes(value);
            throw new Error(`Unexpected operator ${operator}`);
        });
    });
}
function draftDatabase(fixtures) {
    return { collection(name) {
        const rows = fixtures[name] || (fixtures[name] = []);
        return {
            find(query) { return { limit() { return this; }, project() { return this; }, sort() { return this; },
                async toArray() { return rows.filter((row) => matches(row, query)).map((row) => ({ ...row })); } }; },
            async findOne(query) { return rows.find((row) => matches(row, query)); },
            async findOneAndUpdate(query, update) {
                const row = rows.find((item) => matches(item, query));
                if (!row) return null;
                const before = { ...row };
                Object.assign(row, update.$set);
                for (const [key, value] of Object.entries(update.$max || {})) if (row[key] === undefined || row[key] < value) row[key] = value;
                return before;
            },
            async updateOne(query, update, options) {
                let row = rows.find((item) => matches(item, query));
                if (!row && options?.upsert) {
                    row = { ...query };
                    rows.push(row);
                }
                if (!row) return { matchedCount: 0 };
                const parent = (key) => {
                    const parts = key.split('.');
                    let value = row;
                    for (const part of parts.slice(0, -1)) value = value[part] ||= {};
                    return [value, parts.at(-1)];
                };
                for (const [key, value] of Object.entries(update.$set || {})) {
                    const [target, name] = parent(key);
                    target[name] = value;
                }
                for (const key of Object.keys(update.$unset || {})) {
                    const [target, name] = parent(key);
                    delete target[name];
                }
                for (const [key, value] of Object.entries(update.$max || {})) if (row[key] === undefined || row[key] < value) row[key] = value;
                return { matchedCount: 1 };
            },
            async deleteOne(query) { const index = rows.findIndex((row) => matches(row, query)); if (index >= 0) rows.splice(index, 1); },
        };
    } };
}

async function bootstrapHarness(fixtures = {}) {
    let after;
    const warnings = [];
    const ctx = {
        db: draftDatabase(fixtures),
        Route() {}, interval() {}, injectUI() {},
        on(event, listener) { if (event === 'handler/after') after = listener; },
        logger: { warn: (...args) => warnings.push(args) },
    };
    await handlerModule.apply(ctx);
    return {
        ctx, after, warnings,
        handler(options = {}) {
            const headers = new Map();
            return {
                ctx, domain: { _id: 'A', workspaceId: 'school' },
                user: { _id: 11, scratchpadTheme: 'ocean', hasPriv: () => false, hasPerm: () => false },
                request: {}, UiContext: {},
                response: { template: 'problem_detail.html', addHeader: (key, value) => headers.set(key, value) },
                url: (name, args) => `/d/${args.domainId}/${name === 'code_editor_themes' ? 'code-editor/themes' : 'theme-asset'}`,
                headers, ...options,
            };
        },
    };
}

it('bootstraps only fresh account- and classroom-scoped editor themes into private editor HTML', async () => {
    const fixtures = {
        'editor.theme': [
            { _id: 'domain:A:7', scope: 'domain:A', badgeId: 7, version: 'v7', design: {}, assets: [] },
            { _id: 'domain:B:8', scope: 'domain:B', badgeId: 8, version: 'v8', design: {}, assets: [] },
        ],
        'editor.themeSelection': [
            { _id: 'domain:A:11', themeId: 'badge:7' },
            { _id: 'domain:B:11', themeId: 'badge:8' },
        ],
    };
    const h = await bootstrapHarness(fixtures);
    let owned = true;
    const galleryReads = [];
    galleryForUser = async (ctx, domain, uid) => {
        galleryReads.push([domain._id, uid]);
        const id = domain._id === 'A' ? 7 : 8;
        return { badgeCards: owned && uid === 11 ? [{ id, title: `徽章 ${id}`, expiresAt: '2099-01-01T00:00:00.000Z' }] : [] };
    };
    try {
        const first = h.handler();
        await h.after(first);
        const initial = first.UiContext.codeEditorThemeCatalog;
        assert.equal(initial.accountId, 11);
        assert.equal(initial.scope, '/d/A/code-editor/themes');
        assert.equal(initial.scope, first.UiContext.codeEditorThemesUrl);
        assert.equal(initial.selectedId, 'badge:7');
        assert.deepEqual(initial.themes.map((theme) => theme.id), ['badge:7']);
        assert.equal(first.headers.get('Cache-Control'), 'private, no-store');
        assert.equal(first.headers.get('Vary'), 'Cookie, Authorization');
        assert.equal(initial.administratorAccess, false);
        assert.ok(Number.isFinite(Date.parse(initial.serverNow)));

        const otherDomain = h.handler({ domain: { _id: 'B', workspaceId: 'school' } });
        otherDomain.response.template = 'online_ide.html';
        await h.after(otherDomain);
        assert.equal(otherDomain.UiContext.codeEditorThemeCatalog.scope, '/d/B/code-editor/themes');
        assert.deepEqual(otherDomain.UiContext.codeEditorThemeCatalog.themes.map((theme) => theme.id), ['badge:8']);

        const otherStudent = h.handler({ user: { _id: 12, scratchpadTheme: 'cloud', hasPriv: () => false, hasPerm: () => false } });
        await h.after(otherStudent);
        assert.equal(otherStudent.UiContext.codeEditorThemeCatalog.accountId, 12);
        assert.equal(otherStudent.UiContext.codeEditorThemeCatalog.selectedId, 'cloud');
        assert.deepEqual(otherStudent.UiContext.codeEditorThemeCatalog.themes, []);

        owned = false;
        const nextProblem = h.handler();
        await h.after(nextProblem);
        assert.equal(nextProblem.UiContext.codeEditorThemeCatalog.selectedId, 'ocean');
        assert.deepEqual(nextProblem.UiContext.codeEditorThemeCatalog.themes, []);
        assert.equal(fixtures['editor.themeSelection'][0].themeId, undefined, 'fresh ownership revocation clears the stale selection');
        assert.notStrictEqual(nextProblem.UiContext.codeEditorThemeCatalog, initial);
        assert.deepEqual(galleryReads, [['A', 11], ['B', 11], ['A', 12], ['A', 11]]);
        assert.equal(h.warnings.length, 0);
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('chooses the latest real grant, with deterministic ties, independent of wearing, publication and admin access', async () => {
    const fixtures = {
        badge: [7, 8, 9].map((_id) => ({ _id, domainId: 'A' })),
        'editor.theme': [9, 7, 8].map((badgeId) => ({ scope: 'domain:A', badgeId, assets: [], design: {} })),
    };
    const h = await bootstrapHarness(fixtures);
    let owned = [{ id: 7, getAt: new Date(500), isCurrent: true }, { id: 8, getAt: new Date(750) },
        { id: 10, getAt: new Date(1500) }];
    galleryForUser = async () => ({ badgeCards: owned });
    try {
        const handler = h.handler();
        handler.user.hasPerm = () => true;
        const catalog = () => handlerModule.getEditorThemeCatalog(handler);
        assert.equal((await catalog()).selectedId, 'badge:8');
        owned[0].getAt = new Date(750);
        owned.reverse();
        assert.equal((await catalog()).selectedId, 'badge:8');
        owned = [];
        assert.equal((await catalog()).selectedId, 'ocean', 'unearned administrator previews are never auto-equipped');
        assert.equal((await catalog()).themes.length, 3);
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('preserves migrated built-in and badge choices until a later grant, even before the first editor visit', async () => {
    const fixtures = { 'editor.theme': [7, 8].map((badgeId) => ({ scope: 'domain:A', badgeId, assets: [], design: {} })),
        'editor.themeSelection': [{ _id: 'domain:A:11', themeId: 'badge:7', badgeChoiceAfter: { at: 2000, id: Number.MAX_SAFE_INTEGER } }] };
    const h = await bootstrapHarness(fixtures);
    const owned = [7, 8].map((id) => ({ id, getAt: new Date(1000 + id) }));
    galleryForUser = async () => ({ badgeCards: owned });
    const read = async (id, baseAt) => {
        const handler = h.handler();
        handler.user._id = id;
        handler.user._udoc = { editorThemeLegacyAfter: baseAt, scratchpadTheme: 'ocean' };
        return (await handlerModule.getEditorThemeCatalog(handler)).selectedId;
    };
    try {
        assert.equal(await read(11, 2000), 'badge:7');
        assert.equal(await read(12, 2000), 'ocean');
        owned[1].getAt = new Date(2100);
        assert.equal(await read(11, 2000), 'badge:8');
        assert.equal(await read(12, 2000), 'badge:8');
        assert.equal(await read(11, 2200), 'ocean', 'a subsequent account-settings choice overrides a previous grant');
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('saves one personal base per authorized badge without changing the publication, preserving it across theme switches', async () => {
    const fixtures = { 'editor.theme': [7, 8].map((badgeId) => ({ _id: `domain:A:${badgeId}`, scope: 'domain:A', badgeId,
        version: `v${badgeId}`, design: { base: 'ocean', palette: { text: '#ffffff' } }, assets: [] })) };
    const h = await bootstrapHarness(fixtures);
    galleryForUser = async () => ({ badgeCards: [7, 8].map((id) => ({ id, title: `${id}`, expiresAt: null })) });
    const original = JSON.stringify(fixtures['editor.theme']);
    const handler = h.handler();
    const select = async (id, base) => {
        handler.args = { id, ...(base === undefined ? {} : { base }) };
        await handlerModule.EditorThemeCatalogHandler.prototype.postSelect.call(handler);
        return handler.response.body;
    };
    try {
        assert.equal((await select('badge:7', 'cloud')).themes.find((theme) => theme.id === 'badge:7').preferredBase, 'cloud');
        await select('badge:8', 'sand');
        const restored = await select('badge:7');
        assert.equal(restored.selectedId, 'badge:7');
        assert.equal(restored.themes.find((theme) => theme.id === 'badge:7').preferredBase, 'cloud');
        const stored = fixtures['editor.themeSelection'][0];
        assert.equal(stored._id, 'domain:A:11');
        assert.deepEqual(stored.badgeBases, { 7: 'cloud', 8: 'sand' });
        assert.equal(restored.themes[0].base, 'ocean');
        assert.deepEqual(restored.themes[0].palette, { text: '#ffffff' });
        const reset = await select('badge:7', 'default');
        assert.equal(reset.themes.find((theme) => theme.id === 'badge:7').preferredBase, null);
        assert.deepEqual(stored.badgeBases, { 8: 'sand' });
        assert.equal(JSON.stringify(fixtures['editor.theme']), original);
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('restores personal colors only for the same account and scope, ignoring corrupt stored values', async () => {
    const fixtures = {
        'editor.theme': ['A', 'B'].map((id) => ({ _id: `domain:${id}:7`, scope: `domain:${id}`, badgeId: 7,
            version: `v${id}`, design: { base: 'ocean' }, assets: [] })),
        'editor.themeSelection': [
            { _id: 'domain:A:11', themeId: 'badge:7', badgeBases: { 7: 'mist' } },
            { _id: 'domain:B:11', themeId: 'badge:7', badgeBases: { 7: 'sand' } },
            { _id: 'domain:A:12', themeId: 'badge:7', badgeBases: { 7: 'invalid' } },
        ],
    };
    const h = await bootstrapHarness(fixtures);
    galleryForUser = async () => ({ badgeCards: [{ id: 7, title: '徽章', expiresAt: null }] });
    try {
        const owner = h.handler();
        await h.after(owner);
        assert.equal(owner.UiContext.codeEditorThemeCatalog.themes[0].preferredBase, 'mist');
        const another = h.handler({ user: { ...owner.user, _id: 12 } });
        assert.equal((await handlerModule.getEditorThemeCatalog(another)).themes[0].preferredBase, null);
        const elsewhere = h.handler({ domain: { _id: 'B', workspaceId: 'school' } });
        assert.equal((await handlerModule.getEditorThemeCatalog(elsewhere)).themes[0].preferredBase, 'sand');
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('rejects invalid bases, builtin overrides and unavailable badge preferences without writing selections', async () => {
    const fixtures = { 'editor.theme': [{ _id: 'domain:A:7', scope: 'domain:A', badgeId: 7,
        version: 'v7', design: { base: 'ocean' }, assets: [] }] };
    const h = await bootstrapHarness(fixtures);
    const handler = h.handler();
    galleryForUser = async () => ({ badgeCards: [{ id: 7, title: '徽章', expiresAt: null }] });
    try {
        for (const args of [{ id: 'badge:7', base: null }, { id: 'badge:7', base: ['cloud'] },
            { id: 'badge:7', base: { cloud: true } }, { id: 'badge:7', base: 'default.badge' },
            { id: 'cloud', base: 'mist' }, { id: 'ocean', base: 'default' },
            { id: 'badge:8', base: 'cloud' }, { id: 'badge:7.x', base: 'cloud' }]) {
            handler.args = args;
            await assert.rejects(handlerModule.EditorThemeCatalogHandler.prototype.postSelect.call(handler));
        }
        galleryForUser = async () => ({ badgeCards: [] });
        handler.args = { id: 'badge:7', base: 'sand' };
        await assert.rejects(handlerModule.EditorThemeCatalogHandler.prototype.postSelect.call(handler));
        assert.equal((fixtures['editor.themeSelection'] || []).length, 0);
    } finally { galleryForUser = async () => ({ badgeCards: [] }); }
});

it('does not read theme ownership or embed a catalog for guests, JSON or non-editor pages', async () => {
    const h = await bootstrapHarness();
    h.ctx.db = { collection() { throw new Error('Unexpected catalog lookup'); } };
    for (const options of [
        { user: { _id: 0 } },
        { request: { json: true } },
        { response: { template: 'ranking.html' } },
        { response: { template: 'homework_detail.html' } },
        { response: {} },
    ]) {
        const handler = h.handler(options);
        await h.after(handler);
        assert.equal(handler.UiContext.codeEditorThemeCatalog, undefined);
    }
    assert.equal(h.warnings.length, 0, 'ordinary pages should not attempt the expensive optional lookup');
});

it('keeps the editor page usable and its catalog endpoint available when optional bootstrap fails', async () => {
    const h = await bootstrapHarness();
    h.ctx.db = { collection() { throw new Error('Temporary database failure'); } };
    const handler = h.handler();
    await h.after(handler);
    assert.equal(handler.response.template, 'problem_detail.html');
    assert.equal(handler.UiContext.codeEditorThemeCatalog, undefined);
    assert.equal(handler.UiContext.codeEditorThemesUrl, '/d/A/code-editor/themes');
    assert.equal(handler.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(h.warnings.length, 1);
    assert.equal(h.warnings[0][1], 11);
    assert.match(h.warnings[0][2].message, /Temporary database failure/);
});

it('keeps legacy teacher ownership and modern classroom administrator permissions scoped independently', async () => {
    assert.equal(handlerModule.editorThemeScope({ _id: 'system' }), 'global');
    assert.equal(handlerModule.editorThemeScope({ _id: 'A', workspaceId: 'school' }), 'domain:A');
    const teacher = { user: { _id: 2, hasPerm: () => false }, domain: { _id: 'system' } };
    assert.equal(await handlerModule.canManageEditorThemes(teacher), true);
    assert.equal(await handlerModule.canManageEditorThemes({ ...teacher, user: { _id: 3, hasPerm: () => true } }), false);
    assert.equal(await handlerModule.canManageEditorThemes({ ...teacher, domain: { _id: 'A', workspaceId: 'school' } }), false);
    assert.equal(await handlerModule.canManageEditorThemes({ user: { _id: 9, hasPerm: () => true }, domain: { _id: 'A', workspaceId: 'school' } }), true);
});

it('allows current-domain administrators, the legacy owner and platform administrators to use all published themes', async () => {
    const handler = (uid, domain, perm = false, priv = 0) => ({
        domain, user: { _id: uid, hasPerm: () => perm, hasPriv: (...values) => values.some((value) => (priv & value) === value) },
    });
    const legacy = { _id: 'system' }, classroom = { _id: 'A', workspaceId: 'school' };
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(2, legacy)), true);
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(3, legacy, true)), false, 'Legacy badge scope is owned by the legacy teacher');
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(9, classroom, true)), true);
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(9, classroom)), false);
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(2, classroom)), false, 'Legacy ownership does not grant access to another workspace');
    for (const priv of [2, 4]) assert.equal(await handlerModule.canUseAllEditorThemes(handler(3, legacy, false, priv)), true);
    assert.equal(await handlerModule.canUseAllEditorThemes(handler(100, classroom)), true);
});

it('lists and selects only published scoped themes for administrators without creating badge ownership', async () => {
    const fixtures = {
        badge: [{ _id: 7, domainId: 'A', title: '疾风剑客' }, { _id: 8, domainId: 'A', title: '月下漫游' },
            { _id: 9, domainId: 'B', title: '其他课堂' }],
        'editor.theme': [7, 8, 9, 10].map((badgeId) => ({ _id: `domain:${badgeId === 9 ? 'B' : 'A'}:${badgeId}`,
            scope: `domain:${badgeId === 9 ? 'B' : 'A'}`, badgeId, version: String(badgeId), design: {}, assets: [] })),
        'editor.themeDraft': [{ _id: 'draft', scope: 'domain:A', badgeId: 7, design: {}, assets: [] }],
        'editor.themeSelection': [{ _id: 'domain:A:11', themeId: 'badge:8' }],
    };
    let administrator = true;
    const handler = {
        ctx: { db: draftDatabase(fixtures) }, domain: { _id: 'A', workspaceId: 'school' },
        user: { _id: 11, scratchpadTheme: 'ocean', hasPriv: () => false, hasPerm: () => administrator },
        url: () => '/theme-asset', args: { id: 'badge:7' }, response: {},
    };
    const before = JSON.stringify(fixtures.badge);
    let catalog = await handlerModule.getEditorThemeCatalog(handler);
    assert.equal(catalog.administratorAccess, true);
    assert.deepEqual(catalog.themes.map((theme) => theme.id), ['badge:7', 'badge:8']);
    assert(catalog.themes.every((theme) => theme.administratorAccess && theme.expiresAt === null));
    await handlerModule.EditorThemeCatalogHandler.prototype.postSelect.call(handler);
    assert.equal(handler.response.body.selectedId, 'badge:7');
    assert.equal(JSON.stringify(fixtures.badge), before);
    assert.equal(fixtures.userBadge, undefined, 'Theme access must never create real badge ownership');
    administrator = false;
    galleryForUser = async () => ({ badgeCards: [{ id: 8, title: '月下漫游', expiresAt: '2099-01-01T00:00:00.000Z' }] });
    catalog = await handlerModule.getEditorThemeCatalog(handler);
    assert.equal(catalog.administratorAccess, false);
    assert.equal(catalog.selectedId, 'ocean');
    assert.deepEqual(catalog.themes.map((theme) => theme.id), ['badge:8']);
    assert.equal(catalog.themes[0].administratorAccess, undefined);
    assert.equal(catalog.themes[0].expiresAt, '2099-01-01T00:00:00.000Z');
    assert.equal(fixtures['editor.themeSelection'][0].themeId, undefined);
    await assert.rejects(handlerModule.EditorThemeCatalogHandler.prototype.postSelect.call(handler));
    galleryForUser = async () => ({ badgeCards: [] });
});

it('allows non-manager platform administrators only current scoped published media, never drafts or deleted badges', async () => {
    const version = 'a'.repeat(32), oldVersion = 'b'.repeat(32), draft = 'c'.repeat(32), assetId = 'd'.repeat(24);
    const asset = { id: assetId, path: 'theme.png', type: 'image/png', size: 10 };
    storageMeta.set(asset.path, { size: 10, 'Content-Type': 'image/png', remoteAsset: { size: 10, contentType: 'image/png' } });
    const fixtures = {
        badge: [{ _id: 7, domainId: 'A', title: '疾风剑客' }],
        'editor.theme': [{ _id: 'domain:A:7', scope: 'domain:A', badgeId: 7, version }],
        'editor.themeVersion': [{ _id: version, scope: 'domain:A', badgeId: 7, assets: [asset] },
            { _id: oldVersion, scope: 'domain:A', badgeId: 7, assets: [asset] }],
        'editor.themeDraft': [{ _id: draft, scope: 'domain:A', owner: 11, expiresAt: new Date('2099-01-01'), assets: [asset] }],
    };
    let privileged = true;
    const handler = { ctx: { db: draftDatabase(fixtures) }, domain: { _id: 'A', workspaceId: 'school' },
        user: { _id: 11, hasPriv: () => privileged, hasPerm: () => false },
        checkPriv() {}, response: { addHeader() {} } };
    const read = (target = version) => handlerModule.EditorThemeAssetHandler.prototype.get.call(handler, handler.domain._id, target, assetId);
    await read();
    assert.equal(handler.response.status, 302);
    await assert.rejects(read(oldVersion));
    await assert.rejects(read(draft));
    handler.domain = { _id: 'B', workspaceId: 'school' };
    await assert.rejects(read());
    handler.domain = { _id: 'A', workspaceId: 'school' };
    fixtures.badge.length = 0;
    await assert.rejects(read(), 'Deleted badge artwork must not remain unlocked by an orphan theme record');
    fixtures.badge.push({ _id: 7, domainId: 'A' });
    privileged = false;
    await assert.rejects(read());
    storageMeta.clear();
});

it('reuses an authorized theme redirect privately for five minutes with either CDN or OSS delivery', async (t) => {
    const version = 'a'.repeat(32), assetId = 'd'.repeat(24);
    const asset = { id: assetId, path: 'cached-theme.png', type: 'image/png', size: 10 };
    storageMeta.set(asset.path, { size: 10, 'Content-Type': 'image/png', remoteAsset: { size: 10, contentType: 'image/png' } });
    const fixtures = {
        'editor.theme': [{ _id: 'domain:A:7', scope: 'domain:A', badgeId: 7, version }],
        'editor.themeVersion': [{ _id: version, scope: 'domain:A', badgeId: 7, assets: [asset] }],
    };
    let held = true;
    let redirects = 0;
    galleryForUser = async () => ({ badgeCards: held ? [{ id: 7 }] : [] });
    t.after(() => {
        galleryForUser = async () => ({ badgeCards: [] });
        redirectThemeAsset = () => false;
        signThemeAsset = async () => 'https://objects.example/theme.png';
        storageMeta.delete(asset.path);
    });
    const headers = new Map();
    const handler = {
        ctx: { db: draftDatabase(fixtures) }, domain: { _id: 'A', workspaceId: 'school' },
        user: { _id: 11, hasPriv: () => false, hasPerm: () => false },
        checkPriv() {}, response: {},
    };
    const reset = () => {
        headers.clear();
        handler.response = { addHeader: (key, value) => headers.set(key, value) };
    };
    const read = () => handlerModule.EditorThemeAssetHandler.prototype.get.call(handler, 'A', version, assetId);
    for (const cdn of [true, false]) {
        reset();
        redirectThemeAsset = (target) => {
            redirects += 1;
            if (!cdn) return false;
            target.response.redirect = 'https://cdn.example/theme.png?auth_key=fixture';
            target.response.status = 302;
            target.response.addHeader('Cache-Control', 'private, no-store');
            return true;
        };
        await read();
        assert.equal(handler.response.status, 302);
        assert.equal(handler.response.redirect, cdn ? 'https://cdn.example/theme.png?auth_key=fixture' : 'https://objects.example/theme.png');
        assert.equal(headers.get('Cache-Control'), 'private, max-age=300');
        assert.equal(headers.get('Vary'), 'Cookie, Authorization');
    }
    assert.equal(redirects, 2);
    handler.request = { headers: { 'x-hydro-media-cache': 'share-raster-v1' } };
    reset();
    await read();
    assert.equal(handler.response.type, 'image/png');
    assert(handler.response.body instanceof Readable);
    assert.equal(handler.response.redirect, undefined);
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
    assert.match(headers.get('Vary'), /Cookie, Authorization, X-Hydro-Media-Cache/);
    assert.equal(redirects, 2);
    held = false;
    reset();
    await assert.rejects(read());
    assert.equal(redirects, 2, 'Revoked ownership must be rejected before resolving a signed URL');
    assert.equal(handler.response.redirect, undefined);
    assert.equal(headers.has('Cache-Control'), false, 'Denied responses must not receive a cacheable redirect policy');
    held = true;
    handler.domain = { _id: 'B', workspaceId: 'school' };
    reset();
    await assert.rejects(read());
    assert.equal(redirects, 2, 'The same theme version must not cross classroom boundaries');
    handler.request = {};
    handler.domain = { _id: 'A', workspaceId: 'school' };
    reset();
    signThemeAsset = async () => { throw new Error('Object signing unavailable'); };
    await assert.rejects(read(), /Object signing unavailable/);
    assert.equal(headers.has('Cache-Control'), false, 'A failed signed-URL lookup must not receive a cacheable response policy');
});

it('retires only abandoned draft objects, preserving published versions and uploads that are still being published', async () => {
    retired = [];
    const now = new Date('2026-10-18T08:00:00Z');
    const expired = new Date(now.getTime() - 1000);
    const future = new Date(now.getTime() + 1000);
    const fixtures = { 'editor.themeDraft': [
        { _id: 'abandoned', expiresAt: expired, assets: [{ path: 'old.png' }] },
        { _id: 'published', expiresAt: expired, assets: [{ path: 'keep.png' }] },
        { _id: 'version', expiresAt: expired, assets: [{ path: 'version.png' }] },
        { _id: 'in-use', expiresAt: expired, publishLeaseUntil: future, assets: [{ path: 'in-use.png' }] },
        { _id: 'new', expiresAt: future, assets: [{ path: 'new.png' }] },
    ], 'editor.theme': [{ assets: [{ path: 'keep.png' }] }], 'editor.themeVersion': [{ assets: [{ path: 'version.png' }] }] };
    await handlerModule.cleanEditorThemeDrafts({ db: draftDatabase(fixtures) }, now);
    assert.deepEqual(retired, ['old.png']);
    assert.deepEqual(fixtures['editor.themeDraft'].map((row) => row._id), ['in-use', 'new']);
});

it('allows cleanup to recover a crashed worker lease but prevents concurrent workers from retiring the same draft twice', async () => {
    retired = [];
    const now = new Date('2026-10-18T08:00:00Z');
    const old = new Date(now.getTime() - 10 * 60 * 1000);
    const fixtures = { 'editor.themeDraft': [{ _id: 'crashed', expiresAt: old, cleanupStartedAt: old, assets: [{ path: 'crashed.png' }] }] };
    const ctx = { db: draftDatabase(fixtures) };
    await Promise.all([handlerModule.cleanEditorThemeDrafts(ctx, now), handlerModule.cleanEditorThemeDrafts(ctx, now)]);
    assert.deepEqual(retired, ['crashed.png']);
    assert.equal(fixtures['editor.themeDraft'].length, 0);
});

it('keeps the current publication indefinitely but bounds unused history to seven days', async () => {
    retired = []; retireFailure = undefined;
    const now = new Date('2026-10-18T08:00:00Z');
    const old = new Date(now.getTime() - 8 * 86400000);
    const recent = new Date(now.getTime() - 6 * 86400000);
    const fixtures = {
        'editor.theme': [{ version: 'current', assets: [{ path: 'current.png' }] }],
        'editor.themeVersion': [
            { _id: 'current', updatedAt: old, assets: [{ path: 'current.png' }] },
            { _id: 'obsolete', updatedAt: old, assets: [{ path: 'obsolete.png' }] },
            { _id: 'recent', updatedAt: recent, assets: [{ path: 'recent.png' }] },
        ],
    };
    await handlerModule.cleanEditorThemeVersions({ db: draftDatabase(fixtures) }, now);
    assert.deepEqual(retired, ['obsolete.png']);
    assert.deepEqual(fixtures['editor.themeVersion'].map((row) => row._id), ['current', 'recent']);
});

it('retains artwork shared with a current theme, retained snapshot, unexpired draft or active publish lease', async () => {
    retired = []; retireFailure = undefined;
    const now = new Date('2026-10-18T08:00:00Z');
    const old = new Date(now.getTime() - 8 * 86400000);
    const future = new Date(now.getTime() + 60000);
    const fixtures = {
        'editor.theme': [{ version: 'current', assets: [{ path: 'shared-current.png' }] }],
        'editor.themeVersion': [
            { _id: 'obsolete', updatedAt: old, assets: ['shared-current.png', 'shared-recent.png', 'draft.png', 'publishing-draft.png', 'orphan.png'].map((path) => ({ path })) },
            { _id: 'recent', updatedAt: now, assets: [{ path: 'shared-recent.png' }] },
            { _id: 'publishing-version', updatedAt: old, publishLeaseUntil: future, assets: [{ path: 'leased.png' }] },
        ],
        'editor.themeDraft': [
            { _id: 'draft', expiresAt: future, assets: [{ path: 'draft.png' }] },
            { _id: 'publishing', expiresAt: old, publishLeaseUntil: future, assets: [{ path: 'publishing-draft.png' }] },
        ],
    };
    await handlerModule.cleanEditorThemeVersions({ db: draftDatabase(fixtures) }, now);
    assert.deepEqual(retired, ['orphan.png']);
    assert.deepEqual(fixtures['editor.themeVersion'].map((row) => row._id), ['recent', 'publishing-version']);
});

it('recovers interrupted version retirement without dropping the only cleanup reference', async () => {
    retired = [];
    const now = new Date('2026-10-18T08:00:00Z');
    const old = new Date(now.getTime() - 8 * 86400000);
    const fixtures = { 'editor.themeVersion': [{ _id: 'interrupted', updatedAt: old, assets: [{ path: 'large-video.mp4' }] }] };
    const ctx = { db: draftDatabase(fixtures) };
    retireFailure = () => true;
    await assert.rejects(handlerModule.cleanEditorThemeVersions(ctx, now), /interrupted/);
    assert.equal(fixtures['editor.themeVersion'].length, 1);
    assert(fixtures['editor.themeVersion'][0].gcClaimedAt);
    retireFailure = undefined;
    await handlerModule.cleanEditorThemeVersions(ctx, new Date(now.getTime() + 6 * 60000));
    assert.deepEqual(retired, ['large-video.mp4']);
    assert.equal(fixtures['editor.themeVersion'].length, 0);
});

it('parallel version collectors cannot mutually retain an orphan shared only by obsolete versions', async () => {
    retired = []; retireFailure = undefined;
    const now = new Date('2026-10-18T08:00:00Z');
    const old = new Date(now.getTime() - 8 * 86400000);
    const fixtures = { 'editor.themeVersion': [
        { _id: 'A', updatedAt: old, assets: [{ path: 'shared-obsolete.mp4' }] },
        { _id: 'B', updatedAt: old, assets: [{ path: 'shared-obsolete.mp4' }] },
    ] };
    const ctx = { db: draftDatabase(fixtures) };
    await Promise.all([handlerModule.cleanEditorThemeVersions(ctx, now), handlerModule.cleanEditorThemeVersions(ctx, now)]);
    assert(retired.includes('shared-obsolete.mp4'));
    assert.equal(fixtures['editor.themeVersion'].length, 0);
});
