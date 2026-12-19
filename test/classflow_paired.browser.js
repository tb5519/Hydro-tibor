// Run against disposable databases on loopback. Both applications serve their actual templates and HTTP routes.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { MongoClient } = require('mongodb');
const { range, checkStudentStrip, checkMonthChange, checkStudentPhone, checkTeacherPlanner } = require('./helpers/classflow_calendar_layout');

const root = path.resolve(__dirname, '..');
const cf = process.env.CLASSFLOW_CHECKOUT || path.join(root, '../teacher-scheduler-saas');
const python = process.env.CLASSFLOW_TEST_PYTHON || 'python3';
const hydroPort = +(process.env.CLASSFLOW_PAIR_PORT || 19401), cfPort = hydroPort + 1, tlsPort = hydroPort + 2;
const hydro = 'https://onebyone.test:' + tlsPort, embed = 'https://schedule.onebyone.test:' + tlsPort;
const standalone = 'https://classflow.test:' + tlsPort;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-schedule-'));
const sqlFile = path.join(dir, 'court.sqlite');
const browsers = ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')];
const pw = browsers.map((name) => { try { return require(name); } catch { return null; } }).find(Boolean);
const executablePath = [process.env.HERO_CHROMIUM_PATH, pw?.chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')].find((p) => p && fs.existsSync(p));
const secret = randomBytes(48).toString('hex');
const conf = { ...process.env, CI: 'true', CLASSFLOW_TEST_SERVE: '1', CLASSFLOW_ISSUER: hydro, ONEBYONE_ISSUER: hydro,
    CLASSFLOW_INTERNAL_ORIGIN: 'http://127.0.0.1:' + cfPort, ONEBYONE_BACKCHANNEL_URL: 'http://127.0.0.1:' + hydroPort,
    CLASSFLOW_PUBLIC_URL: standalone, CLASSFLOW_EMBED_URL: embed, CLASSFLOW_EMBED_ORIGIN: embed,
    CLASSFLOW_CALLBACK_URLS: standalone + '/onebyone/callback,' + embed + '/onebyone/callback',
    CLASSFLOW_SHARED_SECRET: secret, SECRET_KEY: randomBytes(32).toString('hex'), FLASK_ENV: 'development',
    DATABASE_URL: 'sqlite:///' + sqlFile, PYTHONPATH: [cf, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) };
const children = [], seen = [];
let proxy, testProxy, browser, mongo, lastPage;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(test, label, ms = 45000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const value = await test();
        if (value) return value;
        await delay(150);
    }
    throw Error('Timed out waiting for ' + label);
}

function child(name, file, args, cwd, env) {
    const proc = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { name, proc, log: '' };
    const record = (part) => { out.log = (out.log + part.toString()).slice(-180000); };
    proc.stdout.on('data', record);
    proc.stderr.on('data', record);
    proc.on('error', (e) => record(e.stack));
    children.push(out);
    return out;
}

function sql(query) {
    return JSON.parse(execFileSync(python, ['-c', 'import sys, sqlite3, json; print(json.dumps(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchall()))', sqlFile, query], { encoding: 'utf8' }));
}

async function start() {
    assert(pw && executablePath, 'Playwright and Chromium required');
    const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=onebyone.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const publicRoot = path.join(root, 'packages/ui-default/public');
    const manifest = JSON.parse(fs.readFileSync(path.join(publicRoot, 'manifest.json'), 'utf8'));
    const assetTypes = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
        '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
    proxy = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
        const host = req.headers.host?.split(':')[0];
        const port = host === 'onebyone.test' ? hydroPort : ['schedule.onebyone.test', 'classflow.test'].includes(host) ? cfPort : null;
        if (!port) return res.writeHead(404).end();
        seen.push({ hostname: host, path: req.url.split('?')[0], method: req.method, referer: req.headers.referer });
        // The production reverse proxy serves prepared static assets directly.
        // Reproduce that path without injecting or calling UI modules from the test.
        if (host === 'onebyone.test' && req.method === 'GET') {
            const requestPath = new URL(req.url, hydro).pathname;
            const assetPath = (manifest[requestPath.slice(1)] || requestPath).split('?')[0];
            const file = path.resolve(publicRoot, '.' + assetPath);
            const type = assetTypes[path.extname(file)];
            if (type && file.startsWith(publicRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
                res.writeHead(200, { 'Content-Type': type });
                fs.createReadStream(file).pipe(res);
                return;
            }
        }
        const upstream = http.request({ hostname: '127.0.0.1', port, path: req.url, method: req.method,
            headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, (response) => {
            res.writeHead(response.statusCode, response.headers);
            response.pipe(res);
        });
        upstream.on('error', () => res.writeHead(502).end());
        req.pipe(upstream);
    });
    await new Promise((resolve, reject) => proxy.once('error', reject).listen(tlsPort, '127.0.0.1', resolve));
    const local = child('classflow', python, ['tests/fixtures/onebyone_paired.py'], cf, { ...conf, CLASSFLOW_TEST_PORT: String(cfPort) });
    const hydroServer = child('hydro', process.execPath, ['-r', '@hydrooj/register', 'test/classflow_integration.js'], root, { ...conf, CLASSFLOW_TEST_PORT: String(hydroPort) });
    function ready(proc, regex) {
        if (proc.proc.exitCode !== null) throw Error(proc.name + ' exited: ' + proc.log.slice(-1600));
        return proc.log.match(regex);
    }
    await until(() => ready(local, /Running on http:\/\/127\.0\.0\.1/), 'ClassFlow startup');
    const result = await until(() => ready(hydroServer, /CLASSFLOW_FIXTURE_READY (\{[^\n]+\})/), 'Hydro fixture startup', 120000);
    const state = JSON.parse(result[1]);
    if (process.env.CLASSFLOW_BROWSER === 'webkit') {
        // WebKit lacks Chromium's host-resolver-rules. Keep the same three
        // origins with a local CONNECT relay limited strictly to this fixture.
        testProxy = http.createServer((req, res) => res.writeHead(404).end());
        testProxy.on('connect', (req, socket, head) => {
            const address = new URL('https://' + req.url);
            if (!['onebyone.test', 'schedule.onebyone.test', 'classflow.test'].includes(address.hostname)
                || +address.port !== tlsPort) return socket.destroy();
            const upstream = net.connect(tlsPort, '127.0.0.1', () => {
                socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
                if (head.length) upstream.write(head);
                socket.pipe(upstream).pipe(socket);
            });
            upstream.on('error', () => socket.destroy());
            socket.on('error', () => upstream.destroy());
        });
        await new Promise((resolve) => testProxy.listen(0, '127.0.0.1', resolve));
        browser = await pw.webkit.launch({ headless: true, proxy: { server: 'http://127.0.0.1:' + testProxy.address().port } });
    } else browser = await pw.chromium.launch({ headless: true, executablePath, args: ['--no-proxy-server',
        '--host-resolver-rules=MAP onebyone.test 127.0.0.1, MAP schedule.onebyone.test 127.0.0.1, MAP classflow.test 127.0.0.1'] });
    console.log('Browser', process.env.CLASSFLOW_BROWSER || 'chromium', browser.version());
    mongo = new MongoClient(state.mongoUri);
    await mongo.connect();
    return state;
}

async function newPage() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    // Keep the disposable test offline when a template offers a third-party CDN.
    await context.route(/^https?:\/\//, (r) => ['onebyone.test', 'classflow.test', 'schedule.onebyone.test'].includes(new URL(r.request().url()).hostname) ? r.continue() : r.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    lastPage = page;
    return page;
}

async function activeFrame(page, test, label) {
    return until(async () => {
        for (const f of page.frames()) {
            try { if (await test(f)) return f; } catch { /* A navigation replaced this frame. */ }
        }
        return null;
    }, label);
}

async function formFrame(page, selector) {
    return activeFrame(page, async (f) => (await f.locator(selector).first().isVisible()), selector);
}

async function signIn(page, user, password) {
    await page.goto(hydro + '/login', { waitUntil: 'domcontentloaded' });
    const frame = await formFrame(page, 'form.one-login__form input[name=uname]');
    const form = frame.locator('form.one-login__form');
    await form.locator('[name=uname]').fill(user);
    await form.locator('[name=password]').fill(password);
    await form.locator('button[type=submit]').click();
    await until(async () => (await page.context().cookies(hydro)).some((c) => c.name === 'sid')
        && !page.frames().some((f) => f.url().split('?')[0].endsWith('/login')), 'OneByOne session');
}

async function checkAdminScheduleMenu(page, password) {
    const domain = hydro + '/d/class-a';
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(domain + '/manage/training-dashboard', { waitUntil: 'domcontentloaded' });
    const panel = await formFrame(page, '#menu-item-manage_classflow a');
    const [nativeMain, nativeMenu] = await Promise.all([
        panel.locator('[data-training-dashboard]').boundingBox(),
        panel.locator('.medium-3.columns .section.side').boundingBox(),
    ]);
    await panel.locator('#menu-item-manage_classflow a').click();
    const shell = await formFrame(page, '.classflow-schedule__sidebar');
    const sidebar = shell.locator('.classflow-schedule__sidebar');
    const members = sidebar.locator('#menu-item-manage_user_management a');
    await members.waitFor({ state: 'visible' });
    const [menu, calendar] = await Promise.all([sidebar.boundingBox(), shell.locator('.classflow-schedule iframe').boundingBox()]);
    assert(calendar.x + calendar.width <= menu.x, 'the OneByOne Properties menu is to the right of the schedule');
    for (const [name, actual, reference] of [['schedule', calendar, nativeMain], ['menu', menu, nativeMenu]]) {
        for (const key of ['x', 'width']) {
            assert(Math.abs(actual[key] - reference[key]) <= 8,
                `${name} ${key} should match the control panel (actual ${actual[key]}, expected ${reference[key]})`);
        }
    }
    console.log(`PASS desktop widths match the native control panel: schedule ${calendar.width}px, right menu ${menu.width}px`);
    const schedule = await activeFrame(page, (f) => f.url().startsWith(embed + '/teacher/dashboard'), 'admin embedded schedule');
    await schedule.locator('.obo-teacher-nav a[href*="/teacher/settings"]').click();
    await schedule.waitForURL(/\/teacher\/settings(?:\?|$)/);
    assert(await members.isVisible(), 'the control panel is still available after switching schedule tabs');
    await schedule.locator('.obo-teacher-nav a[href*="/teacher/dashboard"]').click();
    await schedule.locator('[data-onebyone-planner] #statsChart').waitFor();
    if (process.env.CLASSFLOW_HOME_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.CLASSFLOW_HOME_SCREENSHOT_DIR, '控制面板属性菜单和课表.png') });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const toggle = sidebar.locator('details > summary');
    await toggle.waitFor({ state: 'visible' });
    await sidebar.locator('details:not([open])').waitFor({ state: 'attached' });
    const [toggleBox, mobileSchedule] = await Promise.all([toggle.boundingBox(), shell.locator('.classflow-schedule iframe').boundingBox()]);
    assert(Math.abs(toggleBox.x + toggleBox.width - mobileSchedule.x - mobileSchedule.width) <= 2, 'the mobile Properties toggle is right-aligned');
    await toggle.click();
    await members.waitFor({ state: 'visible' });
    assert(await shell.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert(await schedule.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'the embedded schedule fits the mobile viewport');
    await members.click();
    const destination = await activeFrame(page, (f) => /\/(?:manage\/users|user\/sudo)(?:\?|$)/.test(f.url())
        && f.name() === 'onebyone-platform-page', 'student management or its native verification');
    if (new URL(destination.url()).pathname.endsWith('/sudo')) {
        await destination.locator('[data-sudo=password] input').fill(password);
        await destination.locator('input[name=confirm]').click();
    }
    const usersPage = await formFrame(page, 'html[data-page=manage_user_management] #menu-item-manage_classflow');
    await usersPage.locator('#menu-item-manage_classflow a').waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 1440, height: 960 });
    await usersPage.locator('#menu-item-manage_classflow a').click();
    const reopened = await formFrame(page, '.classflow-schedule__sidebar');
    await reopened.locator('#menu-item-manage_training_dashboard a').click();
    await activeFrame(page, (f) => /\/manage\/training-dashboard(?:\?|$)/.test(f.url()) && f.name() === 'onebyone-platform-page', 'training dashboard');
    console.log('PASS native control-panel navigation through the embedded schedule, its tabs, mobile menu, student management and training dashboard');
}

async function checkCalendarHome(state, date) {
    const domainHome = hydro + '/d/class-a/';
    const screenshotDir = process.env.CLASSFLOW_HOME_SCREENSHOT_DIR;
    async function visibleHome(page) {
        await page.goto(domainHome, { waitUntil: 'domcontentloaded' });
        return activeFrame(page, async (f) => {
            if (f.name() !== 'onebyone-platform-page' || !f.url().startsWith(domainHome)) return false;
            return await f.locator('[data-course-strip][data-course-bound]').count() > 0
                && await (await f.frameElement()).isVisible();
        }, 'calendar initialized in the visible platform iframe');
    }
    async function hasCard(frame, screenshots = false) {
        const card = frame.locator('[data-course-open]');
        await card.waitFor({ state: 'visible', timeout: 12000 });
        assert.match(await card.locator('[data-course-time]').innerText(), range);
        assert.match(await card.innerText(), /下次上课/);
        await checkStudentStrip(frame);
        if (screenshots && screenshotDir) {
            const strip = frame.locator('[data-course-strip]');
            await strip.scrollIntoViewIfNeeded();
            const box = await strip.boundingBox();
            const viewport = frame.page().viewportSize();
            await frame.page().mouse.move(0, 0);
            await frame.page().screenshot({ path: path.join(screenshotDir, '学员首页-卡片对齐.png'),
                clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height + 100, viewport.height - box.y) } });
        }
        await card.click();
        const dialog = frame.locator('[data-course-dialog]');
        await dialog.waitFor({ state: 'visible' });
        if (date.slice(0, 7) !== new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7)) await dialog.locator('[data-month-next]').click();
        const day = dialog.locator('[data-date="' + date + '"]');
        await day.waitFor({ state: 'visible' });
        await dialog.locator('[data-course-body][aria-busy=false]').waitFor();
        await day.click();
        assert.match(await day.innerText(), range);
        assert.match(await dialog.locator('[data-course-lessons]').innerText(), range);
        assert(!JSON.stringify(await dialog.locator('[data-course-lessons]').allTextContents()).includes('条件判断讲解'));
        assert.equal(await dialog.locator('input,textarea,select,[contenteditable],form').count(), 0);
        if (screenshots) {
            await checkMonthChange(frame, dialog, date);
            if (screenshotDir) await dialog.screenshot({ path: path.join(screenshotDir, '学员月历-桌面.png') });
        }
        await dialog.locator('[data-course-close]').click();
        await dialog.waitFor({ state: 'hidden' });
    }
    const pupil = await newPage();
    await signIn(pupil, 'schedule_pupil', state.password);
    let failed = 0;
    const fault = async (route) => {
        if (!failed++) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporary"}' });
        else await route.continue();
    };
    // Scope the first failure to the child's real homepage, after the outer
    // platform's transient preview, so the visible iframe itself must recover.
    await pupil.route('**/classflow/my-schedule?*', async (route) => {
        if (route.request().frame().name() === 'onebyone-platform-page') return fault(route);
        await route.continue();
    });
    let frame = await visibleHome(pupil);
    assert.equal(new URL(await frame.locator('[data-course-open]').getAttribute('data-course-url'), frame.url()).pathname,
        '/d/class-a/classflow/my-schedule');
    await hasCard(frame, true);
    await checkStudentPhone(frame, date, screenshotDir);
    assert(failed > 1, 'visible homepage retried after its first request failed');
    const ignored = await newPage();
    await signIn(ignored, 'second_pupil', state.password);
    const ignoredResponse = ignored.waitForResponse((r) => r.url().includes('/classflow/my-schedule?')
        && r.frame().name() === 'onebyone-platform-page');
    frame = await visibleHome(ignored);
    assert.equal((await ignoredResponse).status(), 200);
    assert.equal(await frame.locator('[data-course-open]').isVisible(), false);
    await ignored.context().close();
    const preview = await newPage();
    await signIn(preview, state.previewAdmin.uname, state.password);
    await checkAdminScheduleMenu(preview, state.password);
    const teacherResponse = preview.waitForResponse((r) => r.url().includes('/classflow/my-schedule?')
        && r.frame().name() === 'onebyone-platform-page');
    frame = await visibleHome(preview);
    assert.equal((await teacherResponse).status(), 200);
    assert.equal(await frame.locator('[data-course-open]').isVisible(), false);
    const switched = await frame.evaluate(async (uid) => {
        const response = await fetch('/d/class-a/account/' + uid, { method: 'POST', headers: { Accept: 'application/json' } });
        return response.status;
    }, state.oldTeacher.pupils[0]);
    assert.equal(switched, 200);
    frame = await visibleHome(preview);
    await hasCard(frame);
    await preview.context().close();
    await pupil.context().close();
    console.log('PASS real platform iframe: pinned contest beside personal next lesson, read-only calendar, initial network failure recovery, ignored and teacher own home hidden, authorized student account switch');
}

async function createFromUnmatchedStudent(ownerPage, otherTeacherPage, mapping, state, nativeId) {
    const link = mapping.locator('[data-create-onebyone-student="' + nativeId + '"]');
    const target = new URL(await link.getAttribute('href'));
    assert.equal(target.origin, hydro);
    assert.equal(target.pathname, '/classflow/student-management');
    assert.equal(target.searchParams.get('student'), String(nativeId));
    assert.equal(target.searchParams.get('teacher'), String(state.oldTeacher.uid));
    const otherTab = await otherTeacherPage.context().newPage();
    const denied = await otherTab.goto(target.href);
    assert.equal(denied.status(), 403);
    await otherTab.close();

    const [createPage] = await Promise.all([ownerPage.context().waitForEvent('page'), link.click()]);
    lastPage = createPage;
    const selector = 'form:has([name=domainCode]):has([name=verifyPassword])';
    const frame = await formFrame(createPage, selector);
    const form = frame.locator(selector);
    const childName = '原有的第二位学员';
    assert.equal(await form.locator('[name=displayName]').inputValue(), childName);
    assert.equal(await form.locator('[name=uname]').inputValue(), 'second-original');
    assert.deepEqual(await form.locator('[name=domainCode] option').evaluateAll((opts) => opts.map((opt) => opt.value).sort()), ['class-a', 'class-b']);
    const users = mongo.db().collection('user');
    const duplicateNameUid = state.oldTeacher.pupils[1];
    const classFlowBindings = () => sql('SELECT uid,student_id FROM onebyone_students WHERE student_id=' + nativeId);
    const nativeStudentCount = () => sql('SELECT COUNT(*) FROM students')[0][0];
    const before = nativeStudentCount();
    const password = 'NewClassflowPupil123!';
    async function fill(targetForm, username) {
        await targetForm.locator('[name=domainCode]').selectOption('class-b');
        await targetForm.locator('[name=uname]').fill(username);
        await targetForm.locator('[name=password]').fill(password);
        await targetForm.locator('[name=verifyPassword]').fill(password);
    }
    await fill(form, 'second_pupil');
    await form.getByRole('button', { name: '创建并对应学员' }).click();
    const errorFrame = await formFrame(createPage, '.cf-account [role=alert]');
    assert.match(await errorFrame.locator('.cf-account [role=alert]').innerText(), /登录名已被使用/);
    assert.deepEqual(classFlowBindings(), []);
    assert.equal(nativeStudentCount(), before);

    const secondPage = await ownerPage.context().newPage();
    await secondPage.goto(target.href);
    const forms = [(await formFrame(createPage, selector)).locator(selector), (await formFrame(secondPage, selector)).locator(selector)];
    const proposed = ['quick_first_student', 'quick_retry_student'];
    await Promise.all(forms.map((f, i) => fill(f, proposed[i])));
    await Promise.all(forms.map((f) => f.getByRole('button', {name: '创建并对应学员'}).click()));
    const originKey = state.oldTeacher.uid + ':' + nativeId;
    const linked = await until(async () => {
        const account = await users.findOne({ 'classFlowOrigin.key': originKey });
        return account && classFlowBindings().some(([uid]) => uid === account._id) && account;
    }, 'exact original ClassFlow learner mapped to the newly created OneByOne account');
    assert.equal(await users.countDocuments({ uname: { $in: proposed } }), 1);
    assert.deepEqual(classFlowBindings(), [[linked._id, nativeId]]);
    assert.notEqual(linked._id, duplicateNameUid);
    assert.deepEqual(sql('SELECT student_id FROM onebyone_students WHERE uid=' + duplicateNameUid), [[null]]);
    assert.equal(nativeStudentCount(), before);
    for (const tab of [createPage, secondPage]) {
        await tab.goto(target.href);
        const done = await formFrame(tab, '.cf-account [role=status]');
        assert.match(await done.locator('.cf-account [role=status]').innerText(), /已对应原有 ClassFlow 学员档案/);
        assert.equal(await done.locator('.cf-account__header strong').innerText(), linked.uname);
    }
    const completedForm = await formFrame(createPage, '.cf-account__actions a');
    await completedForm.locator('.cf-account__actions').getByRole('link', { name: '返回课表管理' }).click();
    const returned = await formFrame(createPage, '[data-student-mappings] select');
    assert.equal(await returned.locator('[data-create-onebyone-student="' + nativeId + '"]').count(), 0);
    const loginPage = await newPage();
    await signIn(loginPage, linked.uname, password);
    const [[month]] = sql("SELECT strftime('%Y-%m',start_time) FROM lessons WHERE student_id=" + nativeId);
    const calendar = await loginPage.goto(hydro + '/d/class-b/classflow/my-schedule?month=' + month);
    assert.equal(calendar.status(), 200);
    const events = await calendar.json();
    assert.equal(events.available, true);
    assert.deepEqual(events.lessons.map((event) => [event.status, Date.parse(event.endAt) - Date.parse(event.startAt)]), [['completed', 1800000]]);
    await loginPage.context().close();
    await createPage.close();
    await secondPage.close();
    lastPage = ownerPage;
    console.log('PASS unmatched learner opens a prefilled form; teacher and classrooms are scoped, duplicate login and identical display name never claim an account, concurrent submissions bind one new login to the original profile');
}

async function check() {
    const state = await start();
    const fresh = await newPage();
    await signIn(fresh, state.newTeacher.uname, state.password);
    await fresh.goto(hydro + '/workspace/' + state.newTeacher.workspace + '/students', { waitUntil: 'domcontentloaded' });
    const createSelector = 'form:has(input[name=operation][value=create_student])';
    const form = (await formFrame(fresh, createSelector)).locator(createSelector);
    await form.locator('[name=uname]').fill('paired_new_student');
    await form.locator('[name=displayName]').fill('双系统新学员');
    await form.locator('[name=password]').fill('NewLearner123!');
    await form.locator('[name=verifyPassword]').fill('NewLearner123!');
    await form.locator('button[type=submit]').click();
    const newStudent = await until(() => sql("SELECT s.id, s.login_username, s.teacher_id FROM students s JOIN onebyone_students m ON m.student_id=s.id JOIN onebyone_teachers t ON m.identity_id=t.id WHERE t.subject='" + state.newTeacher.uid + "' AND s.login_username='paired_new_student'")[0], 'background creation before first SSO');
    assert(newStudent[0] > 0);
    assert.equal(seen.filter((v) => v.path === '/onebyone/start').length, 0);
    await fresh.goto(hydro + '/manage/classflow', { waitUntil: 'domcontentloaded' });
    const newSchedule = await activeFrame(fresh, (f) => f.url().startsWith(embed + '/teacher/dashboard'), 'new teacher embedded schedule');
    await newSchedule.goto(embed + '/teacher/students');
    const addStudent = newSchedule.getByRole('link', { name: '在 OneByOne 新增学员' }).first();
    assert.equal(await addStudent.getAttribute('href'), hydro + '/classflow/student-management');
    const [workspacePage] = await Promise.all([fresh.context().waitForEvent('page'), addStudent.click()]);
    const workspaceForm = await formFrame(workspacePage, createSelector);
    assert.equal(new URL(workspaceForm.url()).pathname, '/workspace/' + state.newTeacher.workspace + '/students');
    await workspacePage.close();
    const portalUrl = await newSchedule.locator('#copyStudentPortalUrl').getAttribute('data-url');
    assert.equal(portalUrl, standalone + '/' + newStudent[2] + '/student');
    await newSchedule.goto(embed + '/teacher/students/' + newStudent[0] + '/edit');
    await newSchedule.locator('#studentMainForm [name=password]').fill('LocalPortal123!');
    await newSchedule.locator('#studentMainForm [type=submit]').click();
    await newSchedule.waitForURL(/\/teacher\/students(?:\?|$)/);
    const pupil = await newPage();
    await pupil.goto(portalUrl);
    await pupil.locator('#portalLoginUsername').fill('paired_new_student');
    await pupil.locator('#portalLoginPassword').fill('LocalPortal123!');
    await pupil.locator('form [type=submit]').click();
    await pupil.waitForURL(portalUrl + '/home');
    console.log('PASS OneByOne learner creation before first SSO, embedded add button opens the right workspace, student signs into original portal');

    const existing = await newPage();
    await signIn(existing, state.oldTeacher.uname, state.password);
    await existing.goto(hydro + '/manage/classflow', { waitUntil: 'domcontentloaded' });
    const binding = await formFrame(existing, '#cf-account');
    await binding.locator('#cf-account').fill('classflow-original');
    await binding.locator('#cf-password').fill('OriginalPass123!');
    await binding.locator('form:has(#cf-account) button').click();
    let mapping = await formFrame(existing, '[data-student-mappings] select');
    const original = sql("SELECT id,login_username FROM students WHERE login_username IN ('first-original','second-original') ORDER BY login_username");
    assert.equal(original.length, 2);
    await createFromUnmatchedStudent(existing, fresh, mapping, state, original[1][0]);
    await existing.reload({waitUntil: 'domcontentloaded'});
    mapping = await formFrame(existing, '[data-student-mappings] select');
    assert.equal(await mapping.locator('[data-create-onebyone-student="' + original[1][0] + '"]').count(), 0);
    await mapping.locator('[name=student_' + state.oldTeacher.pupils[0] + ']').selectOption(String(original[0][0]));
    await mapping.locator('[name=student_' + state.oldTeacher.pupils[1] + ']').selectOption('ignore');
    await mapping.locator('[data-student-mappings] button[type=submit]').click();
    const schedule = await activeFrame(existing, (f) => f.url().startsWith(embed + '/teacher/dashboard'), 'ready old-teacher schedule');
    assert.equal(sql("SELECT COUNT(*) FROM onebyone_students m JOIN onebyone_teachers t ON m.identity_id=t.id WHERE t.subject='" + state.oldTeacher.uid + "' AND m.student_id IS NOT NULL")[0][0], 2);
    const lessonPath = '/teacher/students/' + original[0][0] + '/lessons';
    await schedule.goto(embed + lessonPath, { waitUntil: 'domcontentloaded' });
    assert.match(await schedule.locator('body').innerText(), /原有的第一位学员/);
    const lessonId = sql('SELECT id FROM lessons WHERE student_id=' + original[0][0])[0][0];

    const direct = await existing.context().newPage();
    await direct.goto(standalone + '/auth/login?onebyone=1');
    await direct.locator('a[href="/onebyone/start"]').click();
    await direct.waitForURL(standalone + '/teacher/dashboard');
    assert.equal(await direct.locator('[data-onebyone-planner]').count(), 0);
    await direct.goto(standalone + lessonPath);
    assert.match(await direct.locator('body').innerText(), /原有的第一位学员/);

    const native = await newPage();
    await native.goto(standalone + '/auth/login');
    assert.equal(await native.locator('a[href="/onebyone/start"]').count(), 0);
    const pwForm = native.locator('form:has(input[name=account])');
    await pwForm.locator('[name=account]').fill('classflow-original');
    await pwForm.locator('[name=password]').fill('OriginalPass123!');
    await pwForm.locator('[type=submit]').click();
    await native.waitForURL(standalone + '/teacher/dashboard');
    assert.equal(await native.locator('[data-onebyone-planner],.obo-teacher-nav').count(), 0);
    await native.locator('#calGrid').waitFor({ state: 'visible' });
    await native.locator('#dayTimelineTrack').waitFor({ state: 'visible' });
    assert.equal(await native.locator('details #dayTimelineTrack').count(), 0);
    assert.equal(await native.locator('#dayTimelineTrack').evaluate((track) =>
        getComputedStyle(track).getPropertyValue('--obo-elapsed').trim()), '');
    await native.goto(standalone + '/teacher/students');
    assert.equal(await native.getByRole('link', {name:'在 OneByOne 新增学员'}).count(), 0);
    const nativeAdd = await native.getByRole('link', {name:'新增学员',exact:true}).first().getAttribute('href');
    assert.equal(new URL(nativeAdd, standalone).pathname, '/teacher/students/new');
    await native.goto(standalone + lessonPath);
    assert.match(await native.locator('body').innerText(), /原有的第一位学员/);
    console.log('PASS original ClassFlow credentials and both SSO entry points open the existing teacher and student lesson data');

    const postResult = await schedule.evaluate(async (id) => {
        const token = document.querySelector('meta[name="csrf-token"]')?.content || document.querySelector('input[name=csrf_token]')?.value;
        if (!token) throw Error('rendered schedule missing CSRF token');
        const response = await fetch('/teacher/lessons/' + id + '/complete', {method: 'POST', body: new URLSearchParams({csrf_token:token,completed_units:'1'})});
        return [response.status, response.url];
    }, lessonId);
    assert.equal(postResult[0], 200);
    assert.equal(sql('SELECT status FROM lessons WHERE id=' + lessonId)[0][0], 'COMPLETED');
    const worker = child('delivery worker', python, ['-m', 'flask', '--app', 'run', 'onebyone-deliver-lessons', '--once'], cf, conf);
    await until(() => worker.proc.exitCode !== null, 'automatic course worker');
    assert.equal(worker.proc.exitCode, 0, worker.log.slice(-3000));
    const delivered = await mongo.db().collection('training.class').find({ workspaceId: state.oldTeacher.workspace, uid: state.oldTeacher.pupils[0] }).toArray();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].durationSeconds, 3600);
    assert.equal(delivered[0].domainId, 'class-b');
    await schedule.goto(embed + '/teacher/dashboard');
    const date = new Date(Date.now() + (24 + 8) * 3600000).toISOString().slice(0, 10);
    await checkTeacherPlanner(schedule, original[0][0], date, process.env.CLASSFLOW_HOME_SCREENSHOT_DIR);
    assert.deepEqual(sql("SELECT strftime('%H:%M',start_time),strftime('%H:%M',end_time) FROM lessons WHERE student_id="
        + original[0][0] + " AND notes='条件判断讲解'"), [['17:30', '18:30']]);
    await checkCalendarHome(state, date);
    console.log('PASS chart filters above the timeline, time-based colors limited to the month grid, and embedded navigation on desktop and phone');
    await existing.goto(hydro + '/d/' + state.oldTeacher.domain + '/manage/training-dashboard?student=' + state.oldTeacher.pupils[0], {waitUntil:'domcontentloaded'});
    const dashboard = await formFrame(existing, '[data-study-period=recent] [data-time=class]');
    assert.equal((await dashboard.locator('[data-study-period=recent] [data-time=class]').innerText()).trim(), '1 小时');
    assert.equal((await dashboard.locator('[data-study-period=recent] [data-time=independent]').innerText()).trim(), '0 分钟');
    assert.equal((await dashboard.locator('[data-lifetime-total]').innerText()).trim(), '1 小时');
    for (const action of ['/onebyone/bind', '/onebyone/students', '/teacher/lessons/' + lessonId + '/complete']) {
        assert(seen.some((r) => r.method === 'POST' && r.path === action && r.referer?.startsWith(embed + '/')), 'expected same-origin HTTPS Referer on ' + action);
    }
    const authorizationRequests = seen.filter((r) => r.path === '/classflow/authorize');
    assert(authorizationRequests.length >= 3);
    assert(authorizationRequests.every((r) => !r.referer || new URL(r.referer).origin === hydro));
    console.log('PASS real ClassFlow lesson completion delivers one 60-minute class to the correct learner; its actual dashboard displays 1 小时 (自主训练 0 分钟); strict HTTPS form CSRF works');

    const durations = await existing.evaluate(async ({ domain, pupils }) => Promise.all(pupils.map(async (uid) => {
        const response = await fetch(`/d/${domain}/lesson?studentUid=${uid}`);
        return [response.status, await response.json()];
    })), state.oldTeacher);
    assert.deepEqual(durations, [[200, { durationMinutes: 60 }], [200, { durationMinutes: null }]]);
    console.log('PASS the real OneByOne classroom endpoint reads the linked learner’s next ClassFlow lesson duration and skips ignored learners');
}

check().catch(async (e) => {
    console.error(e.stack);
    if (lastPage) for (const frame of lastPage.frames()) {
        try { console.error(new URL(frame.url()).pathname, (await frame.locator('body').innerText({timeout:1000})).slice(0,600)); } catch { /* detached */ }
    }
    for (const s of children) console.error(s.name, s.log.replace(/\?[^\s"]+/g,'?[...]').slice(-2000));
    process.exitCode = 1;
}).finally(async () => {
    await browser?.close();
    await mongo?.close();
    testProxy?.close();
    proxy?.closeAllConnections();
    proxy?.close();
    for (const s of children) { if (!s.proc.pid) continue; try { process.kill(-s.proc.pid, 'SIGTERM'); } catch { /* already stopped */ } }
    fs.rmSync(dir, { recursive: true, force: true });
});
