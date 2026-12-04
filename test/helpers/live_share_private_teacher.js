const assert = require('node:assert/strict');

// Serve a second, authenticated OneByOne page in the same origin and cookie session.
// Both real controllers are booted here, as on ordinary classroom pages.
function privatePage(request, response, pathname) {
    if (pathname !== '/' && pathname !== '/manage/private-report') return false;
    const uid = Number(/(?:^|; )uid=(\d+)/.exec(request.headers.cookie || '')?.[1]);
    if (uid !== 2) { response.writeHead(403).end(); return true; }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><html><head><meta charset="utf-8"><title>教师页面</title></head><body>
        <h1>${pathname === '/' ? '教师首页' : '教师专属报告'}</h1><a href="/manage/private-report">进入教师报告</a>
        <script src="/share.js"></script><script src="/lesson-controller.js"></script><script>
          window.UserContext={_id:${uid}};
          const liveShare={enabled:true, uid:${uid}, canTeach:true, socketUrl:'/live-share/conn?uid=${uid}', pageGrant:'test-page-grant'};
          const lesson={enabled:true, uid:${uid}, canTeach:true, apiUrl:'/lesson',socketUrl:'/lesson/conn',resumeUrl:'/lesson/resume',inboxUrl:'/lesson/inbox'};
          window.UiContext={liveShare,lesson};
          window.privateRequests=[];
          window.participating=!!LiveShare.installLiveShare(liveShare);
          window.restoringLesson=!!LessonUI.installLesson(lesson,{fetch:async(url)=>{privateRequests.push(url);return new Response('{}')}});
          window.pageReady=true;
        </script></body></html>`);
    return true;
}

async function verifyPrivatePage({ teacher, student, mode, name, socketCount, isOriginalRoom }) {
    const watched = mode === 'broadcast' ? student : teacher;
    const source = mode === 'broadcast' ? teacher : student;
    const before = await source.evaluate(() => editor.getValue());
    const count = socketCount();
    const [child] = await Promise.all([
        teacher.waitForEvent('popup'), teacher.getByRole('button', { name: '无痕打开新网页', exact: true }).click(),
    ]);
    async function checkPrivate(heading) {
        await child.waitForFunction(() => window.pageReady);
        assert.equal(await child.locator('h1').textContent(), heading);
        assert.deepEqual(await child.evaluate(() => [UserContext._id, opener === null, participating, restoringLesson, privateRequests]),
            [2, true, false, false, []], 'the new tab keeps teacher access and never takes over either classroom connection');
    }
    try {
        await checkPrivate('教师首页');
        await child.getByRole('link', { name: '进入教师报告' }).click();
        await checkPrivate('教师专属报告');
        await child.reload();
        await checkPrivate('教师专属报告');
        await child.bringToFront();
        const marker = `print("${name}")`;
        await source.evaluate(value => editor.setValue(value), marker);
        await watched.waitForFunction(value => sharedEditor()?.getValue() === value, marker);
        assert(isOriginalRoom(), 'the active room and direction stay with the original tab');
    } finally { await child.close(); }
    await source.evaluate(value => editor.setValue(value), before);
    await watched.waitForFunction(value => sharedEditor()?.getValue() === value, before);
    assert.equal(socketCount(), count, 'private navigation and close never add a teacher sharing socket');
    assert(isOriginalRoom());
}

module.exports = { privatePage, verifyPrivatePage };
