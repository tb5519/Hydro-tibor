const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PNG } = require('pngjs');
const os = require('node:os');
const path = require('node:path');
const { before, after, it } = require('node:test');
const { buildSync } = require('esbuild');
const stylus = require('stylus');

let playwright;
for (const location of [process.env.AVATAR_PLAYWRIGHT_MODULE, 'playwright',
    path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')].filter(Boolean)) {
    try { playwright = require(location); break; } catch { /* Optional local browser runtime. */ }
}
const macChrome = path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium');
const executablePath = [process.env.AVATAR_CHROMIUM_PATH, playwright?.chromium.executablePath(), macChrome].find((entry) => entry && fs.existsSync(entry));
const available = playwright && executablePath;
const root = path.resolve(__dirname, '..');
const avatar = fs.readFileSync(path.join(root, 'packages/ui-default/public/img/avatar.png')).toString('base64');
const active = 'data-avatar-gold-active';
let browser; let bundle; let css;
before(async () => {
    if (!available) return;
    const base = path.join(root, 'packages/ui-default/components/avatar_gold');
    bundle = buildSync({ entryPoints: [base + '.ts'], bundle: true, write: false, format: 'iife', globalName: 'avatarGold', target: 'es2020' }).outputFiles[0].text;
    css = stylus.render(fs.readFileSync(base + '.page.styl', 'utf8'), { filename: base + '.page.styl' });
    browser = await playwright.chromium.launch({ executablePath, headless: true });
});
after(async () => { await browser?.close(); });
const test = (title, run) => it(title, { skip: !available && 'Install Playwright/Chromium or set AVATAR_PLAYWRIGHT_MODULE and AVATAR_CHROMIUM_PATH' }, run);

async function harness(reducedMotion = 'no-preference') {
    const page = await browser.newPage({ viewport: { width: 720, height: 500 }, reducedMotion });
    const requests = [];
    let badgeCount = 5;
    await page.route('https://avatar.test/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/effects') {
            const ids = url.searchParams.get('uids').split(',').map(Number);
            requests.push(ids);
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ users: ids.map((uid) => ({
                uid, badgeCount: uid === 2 ? 4 : badgeCount, effect: uid !== 2 && badgeCount >= 5 ? 'electric-arc' : null,
            })) }) });
        }
        const html = `<!doctype html><style>${css}
            body {margin:40px;background:#f4f7fb} #roster {display:flex;align-items:center;gap:50px}
            dialog::backdrop { background:#405060 } #outside {margin-top:90px}
            </style><div id="roster"><a href="#clicked" id="link"><img id="square" data-badge-avatar-uid="1" width="80" height="80" style="border-radius:14px"></a>
            <img id="circle" data-badge-avatar-uid="1" width="80" height="80" style="border-radius:50%">
            <img id="small" data-badge-avatar-uid="1" width="32" height="32" style="border-radius:30% 10% / 50% 20%">
            <img id="locked" data-badge-avatar-uid="2" width="48" height="48"></div>
            <div id="outside"></div><dialog><img id="dialog-avatar" data-badge-avatar-uid="1" width="48" height="48" style="border-radius:12px"></dialog>
            <script>document.querySelectorAll('img').forEach(img=>img.src='data:image/png;base64,${avatar}');</script>`;
        return route.fulfill({ contentType: 'text/html', body: html });
    });
    await page.goto('https://avatar.test/');
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
    await page.addScriptTag({ content: bundle });
    return {
        page, requests,
        async start() {
            await page.evaluate(() => { window.cleanupGold = avatarGold.installAvatarGoldEffects('/effects'); });
            await page.waitForSelector('#square[' + active + ']');
        },
        revoke() { badgeCount = 4; },
    };
}

async function avatarLayout(page) {
    return page.locator('#roster img').evaluateAll((imgs) => imgs.map((img) => ({
        rect: img.getBoundingClientRect().toJSON(),
        parent: img.parentElement.id,
        corners: ['TopLeft', 'TopRight', 'BottomLeft', 'BottomRight'].map((corner) => getComputedStyle(img)['border' + corner + 'Radius']),
    })));
}

// Crop native browser pixels. Sampling several regions from one screenshot
// keeps every comparison at the same frame and avoids viewport clip races.
async function patch(page, selector, local, screen) {
    const rect = await page.locator(selector).boundingBox();
    const shot = screen || PNG.sync.read(await page.screenshot({ scale: 'css' }));
    const x = Math.floor(rect.x + local.x);
    const y = Math.floor(rect.y + local.y);
    const data = Buffer.alloc(4 * local.width * local.height);
    PNG.bitblt(shot, { width: local.width, height: local.height, data }, x, y, local.width, local.height, 0, 0);
    return data;
}

test('five badges decorate the existing image, preserving avatar shape, portrait pixels, layout and link clicks', async () => {
    const h = await harness('reduce');
    const { page } = h;
    try {
        const layout = await avatarLayout(page);
        const inside = { x: 16, y: 16, width: 20, height: 20 };
        const corner = { x: 0, y: 0, width: 3, height: 3 };
        const edge = { x: 18, y: -5, width: 6, height: 5 };
        const areas = [['#square', inside], ['#circle', corner], ['#square', edge], ['#locked', edge]];
        async function sample() {
            const screen = PNG.sync.read(await page.screenshot({ scale: 'css' }));
            return Promise.all(areas.map(([selector, local]) => patch(page, selector, local, screen)));
        }
        const before = await sample();
        await h.start();
        assert.deepEqual(h.requests, [[1, 2]], 'the repeated UID is requested once');
        assert.equal(await page.locator('#locked[' + active + ']').count(), 0);
        assert.deepEqual(await avatarLayout(page), layout);
        const regions = await sample();
        // Chrome can round antialiased portrait pixels differently once its
        // shadow is composited, by up to three levels on a 0–255 channel.
        assert(before[0].every((value, i) => Math.abs(value - regions[0][i]) <= 3), 'the portrait center stays untouched');
        assert(before[1].equals(regions[1]), 'the circular frame does not square off corners');
        assert(!before[2].equals(regions[2]), 'the rounded square gains a visible rim');
        assert(before[3].equals(regions[3]), 'four badges show no rim');
        await page.locator('#square').click();
        assert(page.url().endsWith('#clicked'));
    } finally { await page.close(); }
});

test('normal motion moves the gold highlight; reduced motion keeps a visible stationary rim', async () => {
    for (const motion of ['no-preference', 'reduce']) {
        const h = await harness(motion);
        try {
            await h.start();
            const decoration = await h.page.locator('#square').evaluate(async (img) => {
                const state = () => getComputedStyle(img).boxShadow;
                const animations = img.getAnimations();
                if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    const initial = state();
                    if (animations.some((anim) => anim.playState === 'running')) throw new Error('Reduced motion still animates the frame');
                    await new Promise((resolve) => setTimeout(resolve, 160));
                    return { initial, later: state() };
                }
                animations.forEach((anim) => { anim.pause(); anim.currentTime = 0; });
                const initial = state();
                animations.forEach((anim) => { anim.currentTime = Number(anim.effect.getTiming().duration) * 0.375; });
                return { initial, later: state() };
            });
            assert.notEqual(decoration.initial, 'none');
            if (motion === 'reduce') assert.equal(decoration.initial, decoration.later);
            else assert.notEqual(decoration.initial, decoration.later);
        } finally { await h.page.close(); }
    }
});

test('new and recycled avatars use cached eligibility; dialogs, hidden images and disposal follow the page', async () => {
    const h = await harness('reduce');
    const { page } = h;
    try {
        await h.start();
        await page.evaluate(() => {
            const img = new Image(64, 64);
            img.id = 'added';
            img.src = document.querySelector('#circle').src + '#badge-avatar-uid=1';
            document.querySelector('#outside').append(img);
        });
        await page.waitForSelector('#added[' + active + ']');
        assert.deepEqual(h.requests, [[1, 2]]);
        await page.locator('#added').evaluate((img) => { img.dataset.badgeAvatarUid = '2'; });
        await page.waitForFunction((attr) => !document.querySelector('#added').hasAttribute(attr), active);
        assert.deepEqual(h.requests, [[1, 2]]);
        await page.evaluate(() => { document.querySelector('dialog').showModal(); });
        await page.waitForSelector('#dialog-avatar[' + active + ']');
        const edge = { x: 21, y: -5, width: 7, height: 5 };
        const foreground = await patch(page, '#dialog-avatar', edge);
        const background = await patch(page, '#square', edge);
        await page.evaluate(() => cleanupGold());
        assert.equal(await page.locator('img[' + active + ']').count(), 0);
        assert(!foreground.equals(await patch(page, '#dialog-avatar', edge)), 'the dialog rim was visible');
        assert(background.equals(await patch(page, '#square', edge)), 'the covered background did not bleed through the modal');
        await page.evaluate(() => { document.querySelector('dialog').close(); document.querySelector('#square').style.visibility = 'hidden'; });
        const hidden = await patch(page, '#square', edge);
        await page.evaluate(() => { window.cleanupGold = avatarGold.installAvatarGoldEffects('/effects'); });
        await page.waitForFunction((attr) => document.querySelector('#circle').hasAttribute(attr), active);
        assert(hidden.equals(await patch(page, '#square', edge)), 'hiding the image also hides its frame');
    } finally { await page.close(); }
});

test('the next eligibility refresh revokes an expired badge and cleanup stops observing new images', async () => {
    const h = await harness('reduce');
    try {
        await h.start();
        h.revoke();
        await h.page.evaluate(() => {
            const now = Date.now;
            Date.now = () => now() + 61000;
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await h.page.waitForFunction((attr) => !document.querySelector('#square').hasAttribute(attr), active);
        assert.deepEqual(h.requests, [[1, 2], [1, 2]]);
        await h.page.evaluate(() => {
            cleanupGold();
            document.querySelector('#square').dataset.badgeAvatarUid = '77';
            document.querySelector('#outside').append(document.querySelector('#circle').cloneNode());
        });
        await h.page.waitForTimeout(150);
        assert.equal(await h.page.locator('img[' + active + ']').count(), 0);
        assert.equal(h.requests.length, 2);
    } finally { await h.page.close(); }
});
