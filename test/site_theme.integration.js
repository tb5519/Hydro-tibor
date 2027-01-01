/* eslint-disable no-await-in-loop -- Preference writes must be checked in order. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const supertest = require('supertest');

// Run against a disposable Hydro installation with the actual UI and MongoDB.
process.env.CI = 'true';
process.env.NODE_APP_INSTANCE = '0';
process.env.MONGOMS_DOWNLOAD_DIR ||= path.join(os.homedir(), '.cache/mongodb-binaries');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hydro-site-theme-'));
os.homedir = () => home;
fs.mkdirSync(path.join(home, '.hydro'));
fs.writeFileSync(path.join(home, '.hydro/addon.json'), JSON.stringify([path.resolve(__dirname, '../packages/ui-default')]));
process.argv.push('--port', process.env.SITE_THEME_TEST_PORT || '18973', '--host', '127.0.0.1');
setTimeout(() => {
    console.error('Site theme integration timed out');
    process.exit(2);
}, 120000);

async function run() {
    const { DomainModel: domains, UserModel: users, httpServer } = require('hydrooj');
    const password = 'LocalTest123!';
    const teacherId = await users.create('palette-teacher@example.test', 'palette_teacher', password);
    const first = 'palette-python';
    const second = 'palette-cpp';
    await domains.add(first, teacherId, 'Python', '');
    await domains.add(second, teacherId, 'C++', '');
    const uid = await users.createInDomain(first, 'palette-student@example.test', 'palette_student', password);
    await domains.setUserInDomain(second, uid, { join: true, role: 'default' });
    const editor = { theme: 'dark', scratchpadTheme: 'ocean', editorThemeLegacyAfter: 123456789 };
    await users.setById(uid, { defaultDomain: first, ...editor });
    async function login(uname) {
        const agent = supertest.agent(httpServer);
        await agent.post('/login').send({ uname, password }).expect(302);
        return agent;
    }
    const student = await login('palette_student');
    const teacher = await login('palette_teacher');
    const endpoint = `/d/${first}/home/settings/preference`;
    const save = (siteTheme) => student.post(endpoint).set('Accept', 'application/json').send({ siteTheme });
    const guestPage = await supertest(httpServer).get('/login').set('Accept', 'text/html').expect(200);
    const guest = new JSDOM(guestPage.text);
    const guestPicker = guest.window.document.querySelector('footer [data-site-picker]');
    assert(guestPicker && !guestPicker.hasAttribute('data-preference-url'), 'a guest cannot write the previous account’s settings');
    guest.window.close();
    console.log('PASS A signed-out page has no account preference endpoint on the footer picker');

    async function checkPage(agent, url, expected, dest = 'iframe') {
        const page = await agent.get(url).set('Accept', 'text/html').set('Sec-Fetch-Dest', dest).expect(200);
        const dom = new JSDOM(page.text);
        const { document } = dom.window;
        const root = document.documentElement;
        assert.equal(root.dataset.siteTheme, expected, `${dest} ${url}`);
        assert.equal(root.dataset.platformShell, dest === 'document' ? 'host' : 'page');
        if (dest === 'iframe') {
            const picker = document.querySelector('footer [data-site-picker]');
            assert.equal(picker.dataset.preferenceUrl, `${url.match(/^\/d\/[^/]+/)[0]}/home/settings/preference`);
            assert.deepEqual([...picker.querySelectorAll('[data-palette]')].map((item) => item.dataset.palette),
                ['default', 'jade', 'iris', 'amber', 'rose', 'tide', 'ink']);
            assert.equal(picker.querySelector('[data-palette="ink"] .site-theme__name').textContent.trim(), '墨夜');
        }
        if (agent !== teacher) {
            assert(root.classList.contains('theme--dark'));
            assert.equal(root.dataset.mantineColorScheme, 'dark');
        }
        if (dest === 'iframe' && url === endpoint) {
            assert(document.querySelector('select[name="scratchpadTheme"]'), 'the editor setting remains available');
            assert.equal(document.querySelector('form [name="siteTheme"]'), null, 'an unrelated settings form cannot overwrite the footer choice');
        }
        dom.window.close();
    }
    await checkPage(student, endpoint, 'default');
    await save('jade').expect(200);
    await student.post(endpoint).set('Accept', 'application/json').send({ fontFamily: 'Verdana' }).expect(200);
    await checkPage(student, endpoint, 'jade');
    await checkPage(student, `/d/${first}/`, 'jade', 'document');
    const newSession = await login('palette_student');
    await checkPage(newSession, `/d/${second}/`, 'jade');
    await checkPage(teacher, `/d/${first}/user/${uid}`, 'default');
    console.log('PASS Theme follows the viewer across classrooms and sessions, including the initial document and embedded page');

    for (const invalid of ['unknown', 'constructor', ['jade']]) {
        const response = await save(invalid);
        assert(response.status >= 400 && response.status < 500, `Unexpected validation status ${response.status}`);
        assert.equal((await users.coll.findOne({ _id: uid })).siteTheme, 'jade');
    }
    console.log('PASS Unknown and non-string themes cannot replace the saved choice');

    for (const choice of ['iris', 'amber', 'rose', 'tide', 'ink', 'default']) {
        await save(choice).expect(200);
        const { siteTheme, theme, scratchpadTheme, editorThemeLegacyAfter } = await users.coll.findOne({ _id: uid });
        assert.equal(siteTheme, choice);
        assert.deepEqual({ theme, scratchpadTheme, editorThemeLegacyAfter }, editor);
        if (choice === 'ink') {
            await checkPage(student, `/d/${first}/`, 'ink', 'document');
            await checkPage(newSession, `/d/${second}/`, 'ink');
            await checkPage(teacher, `/d/${first}/user/${uid}`, 'default');
        }
    }
    await checkPage(newSession, endpoint, 'default');
    console.log('PASS All palettes and reset preserve dark mode, editor preferences and badge-theme precedence');
}

let started = false;
process.send = (message) => {
    if (message === 'ready' && !started) {
        started = true;
        run().then(() => process.exit(0), (error) => {
            console.error(error.stack);
            process.exit(1);
        });
    }
    return true;
};
require('hydrooj/bin/hydrooj');
