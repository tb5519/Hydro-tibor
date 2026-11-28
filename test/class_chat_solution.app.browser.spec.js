/* Real Hydro handlers, account permissions and bundled Monaco UI against a
 * temporary database. No application endpoint or editor is mocked. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const fixtureMode = process.env.CLASS_CHAT_SOLUTION_FIXTURE === '1';
const characterOrder = String.raw`\texttt{e}\lt \texttt{g}\lt \texttt{p} \lt \texttt{s}`;

function startFixture() {
    const Module = require('node:module');
    const packagePaths = new Map();
    for (const folder of ['packages', 'framework']) {
        for (const name of fs.readdirSync(path.join(root, folder))) {
            const directory = path.join(root, folder, name);
            const manifest = path.join(directory, 'package.json');
            if (fs.existsSync(manifest)) packagePaths.set(JSON.parse(fs.readFileSync(manifest, 'utf8')).name, directory);
        }
    }
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function resolveWorkspace(request, ...args) {
        for (const [name, directory] of packagePaths) {
            if (request === name || request.startsWith(`${name}/`)) {
                return resolve.call(this, path.join(directory, request.slice(name.length)), ...args);
            }
        }
        return resolve.call(this, request, ...args);
    };
    process.env.CI = 'true';
    process.env.NODE_APP_INSTANCE = '0';
    process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache/mongodb-binaries');
    const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-chat-solution-app-'));
    os.homedir = () => testHome;
    fs.mkdirSync(path.join(testHome, '.hydro'));
    fs.writeFileSync(path.join(testHome, '.hydro/addon.json'), JSON.stringify([path.join(root, 'packages/ui-default')]));
    process.argv.push('--port', process.env.CLASS_CHAT_SOLUTION_PORT || '18919', '--host', '127.0.0.1');
    const timeout = setTimeout(() => { console.error('Solution fixture timed out'); process.exit(2); }, 150000);
    let started = false;
    const sendToParent = process.send?.bind(process);
    process.send = (message) => {
        if (message === 'ready' && !started) {
            started = true;
            void (async () => {
                const { UserModel: users, DomainModel: domains, ProblemModel: problems, RecordModel: records, httpServer, PERM } = require('hydrooj');
                const { langs } = require('../packages/hydrooj/src/model/setting');
                Object.assign(langs, {
                    'py.py3': { display: 'Python 3', monaco: 'python', highlight: 'python' },
                    'cc.cc14': { display: 'C++14', monaco: 'cpp', highlight: 'cpp' },
                });
                const password = 'LocalSolution123!';
                const teacherUid = await users.create('solution-teacher@example.test', 'solution_teacher', password);
                await users.setSuperAdmin(teacherUid);
                const domainId = 'solution-class';
                await domains.add(domainId, teacherUid, '讲解实测课堂', 'Isolated browser fixture');
                const studentUid = await users.createInDomain(domainId, 'solution-student@example.test', 'solution_student', password);
                const otherUid = await users.createInDomain(domainId, 'solution-other@example.test', 'solution_other', password);
                // The legacy permission form persisted its empty-selection marker as bit 1000.
                await domains.setRoles('system', { default: PERM.PERM_DEFAULT | (1n << 1000n) });
                const loginStudentUid = await users.create('login-student@example.test', 'login_student', password);
                const domainTeacherUid = await users.create('native-owner@example.test', 'native_owner', password);
                await domains.add('native-only', domainTeacherUid, '域老师测试课堂', '');
                await domains.setUserRole('native-only', otherUid, 'default', true);
                await domains.setUserRole(domainId, domainTeacherUid, 'default', true);
                const createAdminUid = await users.create('create-admin@example.test', 'create_admin', password);
                await users.setSuperAdmin(createAdminUid);
                for (const uid of [studentUid, otherUid]) {
                    await domains.setUserInDomain(domainId, uid, { join: true, role: 'default' });
                    await users.setById(uid, { defaultDomain: domainId, codeLang: 'cc.cc14', cppEditorMode: 'beginner' });
                }
                await users.setById(teacherUid, { defaultDomain: domainId, codeLang: 'cc.cc14', cppEditorMode: 'proficient' });
                const pid = await problems.add(domainId, 'EXPLAIN1', '逐步分析加法',
                    '## 题目描述\n\n输入一个整数，输出它加一的结果。\n\n## 输入格式\n\n一个整数。\n\n## 输出格式\n\n一个整数。', teacherUid,
                    ['顺序结构'], { config: { type: 'default', langs: ['py.py3', 'cc.cc14'] } });
                const characterOrderPid = await problems.add(domainId, 'CHARORDER', '字符排序',
                    '来源：GESP Python 四级 2024 年 12 月编程题 2。\n\n## 题目描述\n\n'
                    + `- 字符 $t_i$ 的大小关系与其在字母表中的顺序一致，例如 $${characterOrder}$。`, teacherUid);
                process.on('message', async (request) => {
                    if (request?.type !== 'inspect-solution-records') return;
                    try {
                        const teacher = await users.coll.findOne({ _id: teacherUid }, { projection: { cppEditorMode: 1 } });
                        const created = await records.coll.find({ domainId, pid, uid: teacherUid })
                            .project({ _id: 1, code: 1, lang: 1, contest: 1 }).toArray();
                        sendToParent?.({ type: 'solution-records', requestId: request.requestId,
                            mode: teacher.cppEditorMode, records: created.map((record) => ({ ...record,
                                id: record._id.toHexString(), contest: record.contest?.toHexString() || null })) });
                    } catch (error) { sendToParent?.({ type: 'solution-records', requestId: request.requestId, error: error.message }); }
                });
                const origin = `http://127.0.0.1:${httpServer.address().port}`;
                const supertest = require('supertest');
                const agent = supertest.agent(httpServer);
                assert.equal((await agent.post('/login').send({ uname: 'solution_teacher', password })).status, 302);
                const response = await agent.get(`/d/${domainId}/p/${pid}`);
                assert.equal(response.status, 200, response.text.slice(0, 600));
                clearTimeout(timeout);
                console.log(`SOLUTION_APP_READY ${JSON.stringify({ origin, domainId, pid, characterOrderPid, teacherUid, studentUid, loginStudentUid,
                    loginStudent: 'login_student', domainTeacher: 'native_owner', createAdmin: 'create_admin', teacher: 'solution_teacher',
                    student: 'solution_student', other: 'solution_other', password, testHome })}`);
            })().catch((error) => { console.error(error.stack); process.exit(1); });
        }
        return true;
    };
    require('hydrooj/bin/hydrooj');
}

if (fixtureMode) startFixture();
else {
    const { spawn } = require('node:child_process');
    const { before, after, it } = require('node:test');
    let playwright;
    for (const location of ['playwright', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')]) {
        try { playwright = require(location); break; } catch { /* Use the installed browser runtime. */ }
    }
    const executablePath = [process.env.HERO_CHROMIUM_PATH, playwright?.chromium.executablePath(),
        path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
        .find((entry) => entry && fs.existsSync(entry));
    let browser; let server; let fixture; let logs = ''; let exited = false; let stage = 'fixture'; let failed = false; let compilerSandbox;
    const participants = [];

    before(async () => {
        assert(executablePath, 'Chromium is required for the real solution workspace test');
        server = spawn(process.execPath, ['-r', '@hydrooj/register', __filename], {
            cwd: root, env: { ...process.env, CLASS_CHAT_SOLUTION_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        fixture = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`Hydro fixture did not become ready:\n${logs.slice(-12000)}`)), 155000);
            const inspect = (chunk) => {
                logs += chunk.toString(); if (logs.length > 160000) logs = logs.slice(-120000);
                const match = logs.match(/SOLUTION_APP_READY (\{[^\n]+\})/);
                if (match) { clearTimeout(timeout); resolve(JSON.parse(match[1])); }
            };
            server.stdout.on('data', inspect); server.stderr.on('data', inspect);
            server.once('error', reject);
            server.once('exit', (code) => { exited = true; clearTimeout(timeout); reject(new Error(`Fixture exited ${code}:\n${logs.slice(-12000)}`)); });
        });
        browser = await playwright.chromium.launch({ executablePath, headless: true });
        const sandbox = process.env.CLASS_CHAT_SOLUTION_SANDBOX_URL || process.env.IDE_SANDBOX_TEST_URL || 'http://127.0.0.1:15051';
        try {
            const response = await fetch(`${sandbox}/version`, { signal: AbortSignal.timeout(1500) });
            if (response.ok && (await response.json()).buildVersion) compilerSandbox = sandbox;
        } catch { /* Compiling the emitted source is optional when no local Linux sandbox is available. */ }
        if (!compilerSandbox) console.log('SKIP emitted C++ compile/run: no dedicated local Linux compiler sandbox');
    }, { timeout: 170000 });

    after(async () => {
        if (failed) {
            for (const { page, name, errors } of participants) {
                if (page.isClosed()) continue;
                await page.screenshot({ path: path.join(os.tmpdir(), `onebyone-solution-${name}-failure.png`) }).catch(() => {});
                console.error(JSON.stringify({ stage, participant: name, url: page.url(), errors }));
            }
            console.error(logs.slice(-14000));
        }
        await browser?.close();
        if (server && !exited) {
            server.kill('SIGTERM');
            await Promise.race([new Promise((resolve) => server.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
            if (!exited) server.kill('SIGKILL');
        }
        if (fixture?.testHome) fs.rmSync(fixture.testHome, { recursive: true, force: true });
    });

    async function participant(name) {
        const context = await browser.newContext({ viewport: { width: name === 'student' ? 1180 : 1360, height: 900 } });
        const login = await context.request.post(`${fixture.origin}/login`, {
            form: { uname: fixture[name], password: fixture.password }, maxRedirects: 0,
        });
        assert.equal(login.status(), 302, (await login.text()).slice(0, 600));
        const page = await context.newPage(); page.setDefaultTimeout(20000);
        const errors = []; page.on('pageerror', (error) => errors.push(error.message));
        participants.push({ page, context, name, errors });
        return { page, context };
    }
    async function activeFrame(page, selector) {
        await page.waitForFunction((selector) => {
            const current = window.__onebyonePlatformShell?.contentWindow() || window;
            return !!current.document.querySelector(selector);
        }, selector);
        for (const frame of page.frames()) if (await frame.locator(selector).count()) return frame;
        throw new Error(`Missing current application frame for ${selector}`);
    }
    async function editorValue(frame) {
        return frame.evaluate(() => (window.__onebyoneSolutionWorkspace?.editor || window.editor)?.getValue());
    }
    async function typeCode(page, frame, code) {
        const input = frame.locator('.monaco-editor textarea.inputarea').first();
        await input.waitFor({ state: 'attached' }); await input.focus();
        await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.insertText(code);
        await frame.waitForFunction((code) => (window.__onebyoneSolutionWorkspace?.editor || window.editor)?.getValue() === code, code);
    }
    async function annotateStatement(page, frame, text) {
        const selected = await frame.locator('[data-solution-annotation-text="statement"]').evaluate((statement) => {
            const walker = document.createTreeWalker(statement, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const start = node.textContent.indexOf('输入一个整数');
                if (start < 0) continue;
                const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + 6);
                const rect = range.getBoundingClientRect();
                return { x: rect.left, y: rect.top + rect.height / 2, width: rect.width };
            }
            throw new Error('Expected statement sentence is absent');
        });
        const frameBox = frame.parentFrame() ? await (await frame.frameElement()).boundingBox() : { x: 0, y: 0 };
        const x = frameBox.x + selected.x; const y = frameBox.y + selected.y;
        await page.mouse.move(x, y); await page.mouse.down();
        await page.mouse.move(x + selected.width, y, { steps: 8 }); await page.mouse.up();
        await page.keyboard.press('Shift+Enter');
        const note = frame.locator('textarea[data-share-annotation-input]').last();
        await note.waitFor({ state: 'visible' }); await note.fill(text);
        await frame.waitForFunction((text) => window.__onebyoneSolutionWorkspace.serialize().annotations.text.some((item) => item.text === text), text);
    }
    async function annotateCode(page, frame, text) {
        await frame.evaluate(() => {
            const editor = window.__onebyoneSolutionWorkspace.editor;
            editor.focus(); editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 7 });
        });
        await page.keyboard.press('Shift+Enter');
        const note = frame.locator('textarea[data-share-annotation-input]').last();
        await note.waitFor({ state: 'visible' }); await note.fill(text);
        await frame.waitForFunction((text) => window.__onebyoneSolutionWorkspace.serialize().annotations.code.some((item) => item.text === text), text);
    }
    async function solutionPoint(frame, line) {
        return frame.evaluate((line) => {
            if (!line) {
                const rect = document.querySelector('[data-solution-annotation-text="statement"] p:last-of-type').getBoundingClientRect();
                return { x: rect.left + 12, y: rect.top + rect.height / 2 };
            }
            const editor = window.__onebyoneSolutionWorkspace.editor; const rect = editor.getDomNode().getBoundingClientRect();
            const position = editor.getScrolledVisiblePosition({ lineNumber: line, column: 1 });
            return { x: rect.left + position.left, y: rect.top + position.top + position.height / 2 };
        }, line);
    }
    async function rightInk(page, frame, point, label) {
        const offset = frame.parentFrame() ? await (await frame.frameElement()).boundingBox() : { x: 0, y: 0 };
        await page.mouse.move(offset.x + point.x, offset.y + point.y + 7); await page.mouse.down({ button: 'right' });
        for (let step = 1; step <= 4; step++) {
            await page.mouse.move(offset.x + point.x + 20 * step, offset.y + point.y + 7 + step / 2);
            await page.waitForTimeout(40);
        }
        await page.mouse.up({ button: 'right' });
        await page.keyboard.press('Shift+Enter');
        const note = frame.locator('[data-share-drawing-note-input]').last();
        await note.waitFor({ state: 'visible' }); await note.fill(label);
        const id = await note.locator('..').getAttribute('data-share-drawing-note');
        const count = await frame.evaluate((id) => window.__onebyoneSolutionWorkspace.serialize().annotations.ink.find((mark) => mark.id === id).points.length, id);
        assert(count >= 4, 'live autosave must not finish a right-button gesture before the teacher releases the mouse');
        const stroke = await frame.locator(`[data-share-drawing-stroke="${id}"] path`).last().boundingBox();
        assert(stroke.width >= 60, 'the visible stroke must cover the full right-button drag');
        return id;
    }
    async function dragHandle(page, handle, dx, dy) {
        const grip = await handle.boundingBox();
        await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2 + dx, grip.y + grip.height / 2 + dy, { steps: 8 }); await page.mouse.up();
    }
    async function inkRelative(frame, id, target) {
        return frame.evaluate(({ id, target }) => {
            const offset = (node) => { const rect = node.getBoundingClientRect(); return {
                x: rect.left + rect.width / 2 - target.x, y: rect.top + rect.height / 2 - target.y }; };
            return { stroke: offset(document.querySelector(`[data-share-drawing-stroke="${id}"] path:last-child`)),
                note: offset(document.querySelector(`[data-share-drawing-note="${id}"]`)) };
        }, { id, target });
    }
    async function assertInkAttached(frame, id, original, target) {
        await frame.waitForFunction(({ id, original, target }) => {
            const path = document.querySelector(`[data-share-drawing-stroke="${id}"] path:last-child`);
            const note = document.querySelector(`[data-share-drawing-note="${id}"]`);
            if (!path || !note) return false;
            const offset = (node) => { const rect = node.getBoundingClientRect(); return {
                x: rect.left + rect.width / 2 - target.x, y: rect.top + rect.height / 2 - target.y }; };
            const stroke = offset(path); const bubble = offset(note);
            return Math.abs(stroke.x - original.stroke.x) < 2 && Math.abs(stroke.y - original.stroke.y) < 2
                && Math.abs(bubble.x - original.note.x) < 2 && Math.abs(bubble.y - original.note.y) < 2;
        }, { id, original, target }, { timeout: 10000 });
    }
    const problemPath = () => `/d/${fixture.domainId}/p/${fixture.pid}`;
    const chatPath = () => `/d/${fixture.domainId}/class-chat`;
    it('opens the control panel and switches to a learner selected by exact username without another password prompt', async () => {
        const { page, context } = await participant('teacher');
        const sudoRequests = [];
        page.on('request', (request) => {
            if (new URL(request.url()).pathname.endsWith('/user/sudo')) sudoRequests.push(request.url());
        });
        try {
            await page.goto(`${fixture.origin}/d/${fixture.domainId}/`, { waitUntil: 'domcontentloaded' });
            const app = page.frameLocator('iframe[data-platform-page]');
            await app.locator('a.nav__item[href*="/manage/training-dashboard"]').click();
            await app.locator('[data-training-dashboard]').waitFor();
            await app.locator('a.nav__profile-link').click();
            await app.locator('[name="nav_switch_account"]').click();
            await app.locator('.textbox-container input').fill(fixture.student);
            await app.locator('.user-select__uname').filter({ hasText: fixture.student }).click();
            const [switched] = await Promise.all([
                page.waitForResponse((response) => response.request().method() === 'POST'
                    && new URL(response.url()).pathname === `/d/${fixture.domainId}/account/${fixture.studentUid}`),
                app.locator('[data-action="ok"]').click(),
            ]);
            assert.equal(switched.status(), 200);
            await app.locator('a.nav__profile-link').filter({ hasText: fixture.student }).waitFor();
            assert.deepEqual(sudoRequests, []);
        } finally {
            await context.close();
        }
    });
    it('renders the character ordering formula in the teacher workspace, the delivered solution and the original chat snapshot', async () => {
        const teacher = await participant('teacher'); const student = await participant('student');
        const endpoint = `${fixture.origin}${chatPath()}`;
        const code = 'print("$t_i$")';
        const snapshot = await student.context.request.post(endpoint, { data: {
            operation: 'send', clientId: 'math-snapshot', peerUid: fixture.teacherUid,
            snapshot: { domainId: fixture.domainId, pid: fixture.characterOrderPid, code, lang: 'py.py3' },
        } });
        assert.equal(snapshot.status(), 200, await snapshot.text());
        const { message: source } = await snapshot.json();
        const solution = await teacher.context.request.post(endpoint, { data: {
            operation: 'solutionSend', snapshotId: source.id, clientId: 'math-solution',
            content: { code, lang: 'py.py3', annotations: { version: 1, text: [], code: [], ink: [] } },
        } });
        assert.equal(solution.status(), 200, await solution.text());
        const { message: delivered } = await solution.json();
        for (const [viewer, url, selector] of [
            [teacher, `${endpoint}/solution/${source.id}`, '.teaching-solution__statement'],
            [student, new URL(delivered.solution.url, fixture.origin).href, '.teaching-solution__statement'],
            [student, `${endpoint}/snapshot/${source.id}`, '.chat-snapshot__statement'],
        ]) {
            await viewer.page.goto(url, { waitUntil: 'domcontentloaded' });
            const frame = await activeFrame(viewer.page, selector);
            const item = frame.locator(`${selector} li`);
            await item.locator('.katex-html').nth(1).waitFor({ state: 'visible', timeout: 7000 });
            assert.equal(await item.locator('.katex-html').count(), 2);
            assert.equal(await item.locator('.katex-html').nth(1).textContent(), 'e<g<p<s');
            assert.equal(await item.locator('.katex-error').count(), 0);
            assert.equal(await frame.locator('[data-solution-code],[data-chat-snapshot-code]').textContent(), code);
        }
    });
    it('creates a learner without email from the administrator roster after the password challenge', async () => {
        const admin = await participant('createAdmin');
        try {
            const rosterUrl = `${fixture.origin}/d/${fixture.domainId}/manage/users`;
            const stale = await admin.context.request.post(rosterUrl, { headers: { Accept: 'application/json' }, form: {
                operation: 'add_student', uname: 'unverified_learner', displayName: '未验证', joinDomain: fixture.domainId,
                password: fixture.password, verifyPassword: fixture.password,
            } });
            assert.deepEqual(await stale.json(), { verifyBeforeCreate: true });
            assert.equal((await admin.context.request.get(`${fixture.origin}/d/${fixture.domainId}/user/sudo`)).status(), 403,
                'A stale student-creation POST must not record the learner password for automatic replay');
            const nativeCreate = fixture.origin + '/d/native-only/domain/add-student';
            const staleDomain = await admin.context.request.post(nativeCreate, { maxRedirects: 0, form: {
                operation: 'create_student', uname: 'unverified_domain_learner', displayName: '未验证',
                password: fixture.password, verifyPassword: fixture.password,
            } });
            assert.equal(staleDomain.status(), 302);
            const verification = new URL(staleDomain.headers().location, fixture.origin);
            assert.equal(verification.pathname, '/d/native-only/domain/add-student');
            assert.equal(verification.search, '?create=1');
            assert.equal((await admin.context.request.get(fixture.origin + '/d/native-only/user/sudo')).status(), 403);
            const challenge = await admin.context.request.get(verification.href, { maxRedirects: 0 });
            assert.equal(challenge.status(), 302);
            assert.match(challenge.headers().location, /\/user\/sudo$/);
            await admin.page.goto(rosterUrl);
            let frame = await activeFrame(admin.page, '[data-student-add-open]');
            await frame.locator('[data-student-add-open]').click();
            frame = await activeFrame(admin.page, '[data-sudo="password"] [name=password]');
            await frame.locator('[data-sudo="password"] [name=password]').fill(fixture.password);
            await frame.locator('form:has([data-sudo]) [name=confirm][type=submit]').click();
            frame = await activeFrame(admin.page, '[data-student-add-dialog]:not([hidden])');
            const form = frame.locator('[data-student-add-form]');
            await form.locator('[name=uname]').fill('new_admin_learner');
            await form.locator('[name=displayName]').fill('同名学员');
            await form.locator('[name=joinDomain]').selectOption(fixture.domainId);
            await form.locator('[name=password]').fill(fixture.password);
            await form.locator('[name=verifyPassword]').fill(fixture.password);
            await form.locator('button[type=submit]').click();
            frame = await activeFrame(admin.page, '[data-student-profile-form] [name=uname][value=new_admin_learner]');
            assert.equal(await frame.locator('[data-student-profile-form] [name=displayName]').inputValue(), '同名学员');
            assert.match(await (await admin.context.request.get(nativeCreate)).text(), /name="operation" value="create_student"/);
            const learner = await playwright.request.newContext({ baseURL: fixture.origin });
            try {
                const login = await learner.post('/login', { form: { uname: 'new_admin_learner', password: fixture.password }, maxRedirects: 0 });
                assert.equal(login.status(), 302);
                assert.equal(login.headers().location, `/d/${fixture.domainId}/`);
            } finally { await learner.dispose(); }
        } finally { await admin.context.close(); }
    });
    it('lets a domain teacher create a new learner in their own classroom while protecting students and other classrooms', async () => {
        const teacher = await participant('domainTeacher');
        const student = await participant('other');
        const path = '/d/native-only/domain/add-student';
        const account = { operation: 'create_student', uname: 'new_domain_learner', displayName: '同名学员',
            password: fixture.password, verifyPassword: fixture.password, mail: '' };
        try {
            await teacher.page.goto(fixture.origin + path);
            const selector = 'form:has([name=operation][value=create_student])';
            const form = (await activeFrame(teacher.page, selector)).locator(selector);
            for (const key of ['uname', 'displayName', 'password', 'verifyPassword']) await form.locator(`[name=${key}]`).fill(account[key]);
            await form.locator('button[type=submit]').click();
            await activeFrame(teacher.page, '.domain-add-student__feedback');
            const submit = (context, target, data) => context.request.post(fixture.origin + target,
                { form: data, headers: { Accept: 'application/json' }, maxRedirects: 0 });
            const duplicate = await submit(teacher.context, path, account);
            assert.equal(duplicate.status(), 403);
            assert.match(await duplicate.text(), /UserAlreadyExistError/);
            assert.equal((await submit(student.context, path, { ...account, uname: 'denied_student' })).status(), 403);
            assert.equal((await submit(teacher.context, `/d/${fixture.domainId}/domain/add-student`, { ...account, uname: 'denied_domain' })).status(), 403);
            const login = await student.context.request.post(fixture.origin + '/login',
                { form: { uname: account.uname, password: account.password }, maxRedirects: 0 });
            assert.equal(login.status(), 302);
            assert.equal(login.headers().location, '/d/native-only/');
        } finally { await teacher.context.close(); await student.context.close(); }
    });
    it('lets the administrator cancel, disable and restore a learner from the roster while showing the persisted login status', async () => {
        const teacher = await participant('teacher');
        const learner = await playwright.request.newContext({ baseURL: fixture.origin });
        const signIn = () => learner.post('/login', { form: { uname: fixture.loginStudent, password: fixture.password }, maxRedirects: 0 });
        const roster = `${fixture.origin}/d/${fixture.domainId}/manage/users`;
        const studentRow = `[data-student-note][data-student-uid="${fixture.loginStudentUid}"]`;
        try {
            await teacher.page.goto(roster, { waitUntil: 'domcontentloaded' });
            let frame = await activeFrame(teacher.page, studentRow);
            await frame.locator(`[data-student-note][data-student-uid="${fixture.studentUid}"]`).click();
            frame = await activeFrame(teacher.page, '[data-sudo="password"] [name="password"]');
            await frame.locator('[data-sudo="password"] [name="password"]').fill(fixture.password);
            await frame.locator('form:has([data-sudo]) [name="confirm"][type="submit"]').click();
            frame = await activeFrame(teacher.page, `[data-student-editor][data-student-uid="${fixture.studentUid}"]`);
            await frame.locator(studentRow).click();
            await frame.locator(`[data-student-editor][data-student-uid="${fixture.loginStudentUid}"]`).waitFor();
            const button = frame.locator('[data-student-account-toggle]');
            assert.equal(await button.isVisible(), true, 'A learner selected from the roster has a visible login control');
            assert.equal(await button.getAttribute('type'), 'button', 'An uninitialized page cannot submit an unconfirmed status change');
            const changes = [];
            teacher.page.on('request', (request) => {
                if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/manage/users')) changes.push(request.url());
            });
            await button.click();
            assert.match(await frame.locator('[data-student-account-question]').textContent(), new RegExp(`UID ${fixture.loginStudentUid}\\b`));
            await frame.locator('[data-student-account-cancel]').click();
            assert.equal(await button.textContent(), '停用账号');
            assert.equal(await frame.locator(`${studentRow} [data-student-account-badge]`).isHidden(), true);
            assert.equal(changes.length, 0, 'Cancellation sends no request');
            await button.click();
            await frame.locator('[data-student-account-confirm]').click();
            await frame.locator(`${studentRow} [data-student-account-badge]`).waitFor({ state: 'visible' });
            assert.match(await frame.locator('[data-student-account-status]').textContent(), /已停用/);
            assert.equal(changes.length, 1);
            assert.equal((await signIn()).status(), 403, 'The selected learner cannot sign in after confirming suspension');
            await teacher.page.reload({ waitUntil: 'domcontentloaded' });
            frame = await activeFrame(teacher.page, '[data-student-account-toggle]');
            assert.equal(await frame.locator('[data-student-account-toggle]').textContent(), '恢复登录');
            if (process.env.STUDENT_ACCOUNT_STATUS_SCREENSHOT) {
                await frame.locator('.student-account').screenshot({ path: process.env.STUDENT_ACCOUNT_STATUS_SCREENSHOT });
            }
            await frame.locator('[data-student-account-toggle]').click();
            await frame.locator('[data-student-account-confirm]').click();
            await frame.locator(`${studentRow} [data-student-account-badge]`).waitFor({ state: 'hidden' });
            assert.match(await frame.locator('[data-student-account-status]').textContent(), /已启用/);
            assert.equal(changes.length, 2);
            assert.equal((await signIn()).status(), 302, 'The learner can sign in with their original password after recovery');
        } finally {
            await learner.dispose();
            await teacher.context.close();
        }
    });
    function inspectRecords() {
        const requestId = Math.random().toString(36).slice(2);
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => { server.off('message', receive); reject(new Error('Fixture record read timed out')); }, 5000);
            const receive = (message) => {
                if (message?.type !== 'solution-records' || message.requestId !== requestId) return;
                clearTimeout(timeout); server.off('message', receive);
                if (message.error) reject(new Error(message.error)); else resolve(message);
            };
            server.on('message', receive); server.send({ type: 'inspect-solution-records', requestId });
        });
    }
    async function executeRecordedCpp(source, label) {
        if (!compilerSandbox) return;
        const request = async (body) => {
            const response = await fetch(`${compilerSandbox}/run`, { method: 'POST',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cmd: [body] }), signal: AbortSignal.timeout(45000) });
            assert.equal(response.status, 200);
            return (await response.json())[0];
        };
        const limits = { env: ['PATH=/usr/bin:/bin', 'HOME=/w', 'LANG=C.UTF-8'],
            cpuLimit: 20e9, clockLimit: 40e9, memoryLimit: 256 * 1024 * 1024, procLimit: 16,
            files: [{ content: '' }, { name: 'stdout', max: 65536 }, { name: 'stderr', max: 65536 }] };
        const compiled = await request({ ...limits, args: ['/usr/bin/g++', '-std=c++14', '-O0', '-o', '/w/main', '/w/main.cpp'],
            copyIn: { 'main.cpp': { content: source } }, copyOutCached: ['main'], copyOutMax: 4 * 1024 * 1024 });
        assert.equal(compiled.status, 'Accepted', `${label} source must compile: ${JSON.stringify(compiled)}`);
        const binary = compiled.fileIds.main;
        try {
            const result = await request({ ...limits, args: ['/w/main'], cpuLimit: 1e9, clockLimit: 3e9,
                files: [{ content: '41\n' }, { name: 'stdout', max: 1024 }, { name: 'stderr', max: 1024 }],
                copyIn: { main: { fileId: binary } } });
            assert.equal(result.status, 'Accepted', JSON.stringify(result));
            assert.equal(result.files.stdout.trim(), '42', `${label} must execute the actual recorded beginner source`);
            console.log(`PASS actual recorded ${label} C++ compiles and prints 42 in local Linux sandbox`);
        } finally {
            await fetch(`${compilerSandbox}/file/${encodeURIComponent(binary)}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
        }
    }
    async function queueRun(teacher, frame, pretest, expectedCode) {
        const request = teacher.page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/submit')
            && response.request().method() === 'POST' && response.request().postDataJSON()?.pretest === pretest);
        await frame.locator(pretest ? 'button[data-solution-run]' : 'button[data-solution-submit]').click();
        const response = await request;
        assert.equal(response.status(), 200, (await response.text()).slice(0, 900));
        const body = response.request().postDataJSON();
        assert.equal(body.source, 'teaching-solution');
        assert.equal(body.lang, 'cc.cc14');
        assert.equal(body.code, expectedCode, 'the teaching editor sends its raw header-free source');
        assert.equal(body.solutionSource, await frame.evaluate(() => UiContext.classChatSolution.sourceMessageId));
        if (pretest) assert(Array.isArray(body.input));
        const result = await response.json();
        const state = await inspectRecords();
        const record = state.records.find((item) => item.id === result.rid);
        assert(record, 'the real submission handler must create a teacher-owned record');
        assert.equal(state.mode, 'proficient', 'temporary learner mode must not overwrite teacher settings');
        assert.match(record.code, /#include\s*</);
        assert.match(record.code, /\bmain\s*\(/);
        assert(record.code.includes(expectedCode), 'beginner wrapping must retain raw source');
        assert.equal(record.contest === '000000000000000000000000', pretest);
        assert.equal(await editorValue(frame), expectedCode, 'wrapping must not leak back into the teaching editor');
        await executeRecordedCpp(record.code, pretest ? 'self-test' : 'submission');
    }
    it('teaches a frozen snapshot privately, saves a standard, sends an immutable read-only solution and preserves the learner latest draft',
        { timeout: 150000 }, async () => {
            try {
                const teacher = await participant('teacher'); const student = await participant('student'); const other = await participant('other');
                stage = 'student live editor and chat snapshot';
                await student.page.goto(`${fixture.origin}${problemPath()}?scratchpad=1`, { waitUntil: 'domcontentloaded' });
                const studentFrame = await activeFrame(student.page, '#scratchpad .monaco-editor');
                const sentCode = 'int number;\ncin >> number;\ncout << number;';
                await typeCode(student.page, studentFrame, sentCode);
                await student.page.locator('.class-chat__launcher').click();
                const sent = student.page.waitForResponse((response) => response.url().includes('/class-chat')
                    && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'send');
                await student.page.locator('[data-snapshot]').click();
                const sentReply = await (await sent).json();
                const sourceId = sentReply.message.id;
                assert.equal(sentReply.message.kind, 'snapshot');
                await student.page.locator('.class-chat__panel [data-close]').click();
                const latestDraft = `${sentCode}\ncout << "my newest work stays here";`;
                await typeCode(student.page, studentFrame, latestDraft);

                stage = 'teacher solution editor';
                await teacher.page.goto(`${fixture.origin}/d/${fixture.domainId}/`, { waitUntil: 'domcontentloaded' });
                await teacher.page.locator('.class-chat__launcher').click();
                await teacher.page.locator(`[data-peer-uid="${fixture.studentUid}"]`).click();
                await teacher.page.locator(`[data-message-id="${sourceId}"] a.class-chat__code-card`).click();
                let teacherFrame = await activeFrame(teacher.page, '[data-solution-workspace] .monaco-editor');
                assert.equal(await teacher.page.locator('.class-chat__panel').isVisible(), false, 'opening a snapshot should uncover the workspace');
                assert.equal(await teacherFrame.locator('[data-solution-annotation-text="statement"]').count(), 1);
                assert.equal(await editorValue(teacherFrame), sentCode);
                assert.equal(await teacherFrame.evaluate(() => UiContext.classChatSolution.cppEditorMode), 'beginner');
                let standardCode = 'int number;\ncin >> number;\ncout << number + 1;';
                await typeCode(teacher.page, teacherFrame, standardCode);
                const statementInkId = await rightInk(teacher.page, teacherFrame, await solutionPoint(teacherFrame), '输出格式重点');
                const statementInkPosition = await inkRelative(teacherFrame, statementInkId, await solutionPoint(teacherFrame));
                const codeInkId = await rightInk(teacher.page, teacherFrame, await solutionPoint(teacherFrame, 3), '这一行输出结果');
                await dragHandle(teacher.page, teacherFrame.locator(`[data-share-drawing-note="${codeInkId}"] [data-share-drawing-note-drag]`), 125, 90);
                const codeInkPosition = await inkRelative(teacherFrame, codeInkId, await solutionPoint(teacherFrame, 3));
                const explanation = '读入以后再加一';
                await annotateStatement(teacher.page, teacherFrame, explanation);
                const codeExplanation = '变量保存输入的整数';
                await annotateCode(teacher.page, teacherFrame, codeExplanation);
                await dragHandle(teacher.page, teacherFrame.locator('[data-share-code-annotation] [data-share-annotation-drag]').last(), 200, 40);
                await teacherFrame.evaluate(() => window.__onebyoneSolutionWorkspace.editor.executeEdits('test-insert-before-pinned-ink', [
                    { range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '// 保留这一段讲解\n' },
                ]));
                standardCode = `// 保留这一段讲解\n${standardCode}`;
                await assertInkAttached(teacherFrame, codeInkId, codeInkPosition, await solutionPoint(teacherFrame, 4));
                await assertInkAttached(teacherFrame, statementInkId, statementInkPosition, await solutionPoint(teacherFrame));

                stage = 'save and load teacher standard';
                const saving = teacher.page.waitForResponse((response) => response.url().includes('/class-chat')
                    && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'solutionStandardSave');
                await teacherFrame.locator('[data-solution-action="save-standard"]').click();
                const standardReply = await (await saving).json();
                assert(standardReply.standard.annotations.text.some((note) => note.text === explanation));
                assert(standardReply.standard.annotations.code.some((note) => note.text === codeExplanation));
                assert.equal(standardReply.standard.annotations.ink.length, 2);
                const savedInk = standardReply.standard.annotations.ink;
                for (const mark of savedInk) {
                    assert(mark.points.length >= 4);
                    assert(Math.max(...mark.points.map(([x]) => x)) - Math.min(...mark.points.map(([x]) => x)) >= 60);
                }
                assert.equal(standardReply.standard.annotations.ink.find((mark) => mark.id === codeInkId).anchor.offset, standardCode.indexOf('cout'));
                stage = 'fast teacher navigation preserves unsaved local edits';
                const quickEdit = 'cout << "temporary teacher edit before navigation";';
                await typeCode(teacher.page, teacherFrame, quickEdit);
                const beforeNavigation = await teacherFrame.evaluate(() => ({ content: window.__onebyoneSolutionWorkspace.serialize(),
                    backup: localStorage.getItem(`onebyone.solution.draft.v1/${UserContext._id}/${UiContext.classChatSolution.sourceMessageId}`) }));
                await teacher.page.goto(`${fixture.origin}/d/${fixture.domainId}/`, { waitUntil: 'domcontentloaded' });
                await teacher.page.goto(`${fixture.origin}${chatPath()}/solution/${sourceId}`, { waitUntil: 'domcontentloaded' });
                teacherFrame = await activeFrame(teacher.page, '[data-solution-workspace] .monaco-editor');
                try {
                    await teacherFrame.waitForFunction((code) => window.__onebyoneSolutionWorkspace?.editor?.getValue() === code, quickEdit);
                } catch (error) {
                    console.error('SOLUTION_DRAFT_RECOVERY', JSON.stringify({ beforeNavigation,
                        afterNavigation: await teacherFrame.evaluate(() => ({ server: UiContext.classChatSolution.draft,
                            live: window.__onebyoneSolutionWorkspace.serialize(),
                            backup: localStorage.getItem(`onebyone.solution.draft.v1/${UserContext._id}/${UiContext.classChatSolution.sourceMessageId}`) })) }));
                    throw error;
                }
                await teacherFrame.locator('[data-solution-action="load-standard"]').click();
                await teacherFrame.waitForFunction((code) => window.__onebyoneSolutionWorkspace?.editor?.getValue() === code, standardCode);
                await assertInkAttached(teacherFrame, codeInkId, codeInkPosition, await solutionPoint(teacherFrame, 4));
                await assertInkAttached(teacherFrame, statementInkId, statementInkPosition, await solutionPoint(teacherFrame));
                assert.deepEqual(await teacherFrame.evaluate(() => window.__onebyoneSolutionWorkspace.serialize().annotations.ink), savedInk);

                stage = 'real beginner self-test and submission records';
                await queueRun(teacher, teacherFrame, true, standardCode);
                await teacher.page.goto(`${fixture.origin}${chatPath()}/solution/${sourceId}`, { waitUntil: 'domcontentloaded' });
                teacherFrame = await activeFrame(teacher.page, '[data-solution-workspace] .monaco-editor');
                await queueRun(teacher, teacherFrame, false, standardCode);
                await teacher.page.goto(`${fixture.origin}${chatPath()}/solution/${sourceId}`, { waitUntil: 'domcontentloaded' });
                teacherFrame = await activeFrame(teacher.page, '[data-solution-workspace] .monaco-editor');
                assert.equal(await teacherFrame.locator('.scratchpad__records,.record-list,.scratchpad__records-scroll').count(), 0);
                await teacher.page.screenshot({ path: path.join(os.tmpdir(), 'onebyone-solution-teacher-workspace.png') });

                stage = 'immutable solution message';
                const sending = teacher.page.waitForResponse((response) => response.url().includes('/class-chat')
                    && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'solutionSend');
                await teacherFrame.locator('[data-solution-action="send"]').click();
                const reply = await (await sending).json();
                assert.equal(reply.message.kind, 'solution');
                assert.equal(reply.message.solution.sourceMessageId, sourceId);
                assert(reply.message.solution.annotationCount >= 4);
                const immutableUrl = reply.message.solution.url;
                await typeCode(teacher.page, teacherFrame, 'cout << "edited after delivery";');
                const solutionCard = student.page.locator(`[data-message-id="${reply.message.id}"] a.class-chat__code-card`);
                await solutionCard.waitFor({ state: 'visible' });
                await solutionCard.click();
                const learnerFrame = await activeFrame(student.page, '[data-solution-workspace] .monaco-editor');
                assert.equal(await student.page.locator('.class-chat__panel').isVisible(), false, 'opening a delivered solution should close the message panel');
                assert.equal(await editorValue(learnerFrame), standardCode);
                await learnerFrame.locator('[data-share-annotation-text]').filter({ hasText: explanation }).waitFor({ state: 'visible' });
                await learnerFrame.locator('[data-share-annotation-text]').filter({ hasText: codeExplanation }).waitFor({ state: 'visible' });
                assert.equal(await learnerFrame.locator('textarea[data-share-annotation-input]').count(), 0, 'learner notes are display text only');
                await assertInkAttached(learnerFrame, codeInkId, codeInkPosition, await solutionPoint(learnerFrame, 4));
                await assertInkAttached(learnerFrame, statementInkId, statementInkPosition, await solutionPoint(learnerFrame));
                assert.equal(await learnerFrame.locator('[data-share-drawing-note-input]').count(), 2);
                assert.equal(await learnerFrame.locator('[data-share-drawing-note-input]').first().getAttribute('readonly'), '');
                assert.deepEqual(await learnerFrame.evaluate(() => window.__onebyoneSolutionWorkspace.serialize().annotations.ink), savedInk);
                await student.page.screenshot({ path: path.join(os.tmpdir(), 'onebyone-solution-learner-readonly.png') });
                await learnerFrame.locator('.monaco-editor textarea.inputarea').first().focus();
                await student.page.keyboard.insertText('learner must not edit this');
                assert.equal(await editorValue(learnerFrame), standardCode);
                assert.equal(await learnerFrame.locator('[data-solution-action="send"]').count(), 0);
                const unauthorizedWrite = await student.context.request.post(`${fixture.origin}${chatPath()}`, {
                    data: { operation: 'solutionSave', snapshotId: sourceId, revision: 0,
                        content: { code: 'forbidden', lang: 'cc.cc14', annotations: { version: 1, text: [], code: [], ink: [] } } },
                });
                assert.equal(unauthorizedWrite.status(), 403, 'learner write permission must be denied on server');
                const stranger = await other.context.request.get(new URL(immutableUrl, fixture.origin).href);
                assert(stranger.status() >= 400 && stranger.status() < 500, 'another learner must not read the solution');

                stage = 'return to newest learner draft';
                const back = learnerFrame.locator('[data-solution-return]');
                const target = new URL(await back.getAttribute('href'), fixture.origin);
                assert.equal(target.pathname, problemPath());
                await back.click();
                const restoredFrame = await activeFrame(student.page, '#scratchpad .monaco-editor');
                await restoredFrame.waitForFunction((code) => window.editor?.getValue() === code, latestDraft);
                // uid is explicitly the learner, never a teacher or snapshot storage key.
                assert.equal(await restoredFrame.evaluate(({ uid, domainId, pid }) => localStorage.getItem(`${uid}/${domainId}/${pid}`),
                    { uid: fixture.studentUid, domainId: fixture.domainId, pid: fixture.pid }), latestDraft);
                assert.equal(await editorValue(restoredFrame), latestDraft);

                stage = 'standard survives teacher navigation';
                await teacher.page.goto(`${fixture.origin}${chatPath()}/solution/${sourceId}`, { waitUntil: 'domcontentloaded' });
                teacherFrame = await activeFrame(teacher.page, '[data-solution-workspace] .monaco-editor');
                await teacherFrame.locator('[data-solution-action="load-standard"]').click();
                await teacherFrame.waitForFunction((code) => window.__onebyoneSolutionWorkspace?.editor?.getValue() === code, standardCode);
                console.log('PASS real snapshot teaching, standard persistence, immutable learner view, isolation and latest draft restoration');
            } catch (error) { failed = true; throw error; }
        });
}
