const path = require('node:path');
const nunjucks = require('nunjucks');

const workspaceRoot = path.resolve(__dirname, '../..');
const defaultTemplateRoot = path.join(workspaceRoot, 'packages/ui-default/templates');
const badgeTemplateRoot = path.join(workspaceRoot, 'addons/badge-for-hydrooj/templates');

class LayoutLoader extends nunjucks.Loader {
    getSource(name) {
        if (name === 'partials/contest_sidebar.html') return { src: '', path: name, noCache: true };
        if (name !== 'layout/basic.html') return null;
        return {
            src: '<!doctype html><html class="layout--basic page--{{ page_name }}"><body><div class="main">{% block content %}{% endblock %}</div></body></html>',
            path: 'test/layout/basic.html',
            noCache: true,
        };
    }
}

function formatString(...args) {
    return String(this).replace(/\{(\d+)\}/g, (match, index) => (
        Object.hasOwn(args, Number(index)) ? args[Number(index)] : match
    ));
}

function createTemplateEnvironment(componentVariant) {
    const searchPaths = componentVariant === 'plugin'
        ? [badgeTemplateRoot, defaultTemplateRoot]
        : [defaultTemplateRoot];
    const env = new nunjucks.Environment([
        new LayoutLoader(),
        new nunjucks.FileSystemLoader(searchPaths, { noCache: true }),
    ], { autoescape: true, throwOnUndefined: true });

    env.addFilter('json', JSON.stringify);
    env.addFilter('nl2br', (value) => new nunjucks.runtime.SafeString(String(value).replace(/\n/g, '<br>')));
    env.addGlobal('_', (value) => String(value));
    env.addGlobal('avatarUrl', (value) => `/avatar/${value || 'default'}`);
    env.addGlobal('set', (target, key, value) => {
        target[key] = value;
        return '';
    });
    env.addGlobal('url', (route, options = {}) => {
        if (route === 'user_detail') return `/user/${options.uid}`;
        if (route === 'record_detail') return `/record/${options.rid}`;
        if (route === 'problem_detail') {
            const tid = options.query?.tid;
            return `/problem/${options.pid}${tid ? `?tid=${tid}` : ''}`;
        }
        return `/route/${route}`;
    });
    return env;
}

const badgeIcon = 'data:image/svg+xml;base64,' + Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="38" height="20"><rect x="2" y="2" width="34" height="16" rx="6" fill="gold"/></svg>',
).toString('base64');

function makeBadge(uid, index) {
    return {
        href: `/badge/${uid}-${index}`,
        ...(uid === 121 && index <= 3 ? { iconUrl: badgeIcon } : {}),
        backgroundColor: `#${String(uid + index).padStart(6, '0').slice(-6)}`,
        fontColor: '#ffffff',
        displayName: uid === 105 ? ['春', '夏', '秋', '冬', '月'][index - 1] : `Badge ${uid}-${index}`,
        tooltip: `Owned badge ${uid}-${index}`,
    };
}

const userFixtures = [
    { uid: 100, badgeCount: 0 },
    { uid: 101, badgeCount: 1 },
    { uid: 102, badgeCount: 2 },
    { uid: 103, badgeCount: 3 },
    { uid: 105, badgeCount: 5 },
    { uid: 121, badgeCount: 21 },
    { uid: 130, badgeCount: 1, fallback: true },
];

function createRawUser({ uid, badgeCount, fallback }) {
    const udoc = {
        _id: uid,
        uname: `student-${uid}`,
        displayName: `Student ${uid}`,
        avatar: `avatar-${uid}`,
        level: uid === 103 ? 6 : 0,
    };
    if (fallback) {
        udoc.badge = 'fallback-slug#Fallback Badge#112233#ffffff#Fallback tip';
    } else {
        udoc.ownedBadges = Array.from({ length: badgeCount }, (_, index) => makeBadge(uid, index + 1));
    }
    return udoc;
}

function createRenderContext(totalColumn) {
    const udict = Object.fromEntries(userFixtures.map((fixture) => [fixture.uid, createRawUser(fixture)]));
    const problemIds = [69, 70, 71, 72];
    const header = [
        { type: 'rank', value: 'Rank' },
        { type: 'user', value: 'User' },
        { type: totalColumn, value: 'Total' },
        ...problemIds.map(id => ({ type: 'problem', raw: id, value: `P${id}` })),
    ];
    const body = userFixtures.map(({ uid }, index) => [
        { type: 'rank', value: index + 1 },
        { type: 'user', raw: uid },
        {
            type: totalColumn,
            raw: `score-${uid}`,
            value: 300 - index * 7,
            score: 300 - index * 7,
            hover: `Total score for ${uid}`,
        },
        ...problemIds.map((id, col) => ({
            type: 'record',
            raw: col ? `problem-${id}-${uid}` : `problem-${uid}`,
            value: 100 - index - col,
            score: 100 - index - col,
            hover: `P${id} score for ${uid}`,
            ...(uid === 103 && !col ? { style: 'background:#ffe58f' } : {}),
        })),
    ]);
    const pdict = Object.fromEntries(problemIds.map(id => [id, { title: `Problem ${id}`, nAccept: 7, nSubmit: 9 }]));
    return {
        UiContext: {},
        availableViews: {},
        groups: [],
        handler: {
            user: {
                _id: 999,
                hasPerm: () => true,
                own: () => true,
            },
        },
        model: {
            builtin: { LEVELS: Array.from({ length: 10 }, (_, index) => index * 10) },
            contest: {
                canShowRecord: () => true,
                isDone: () => true,
                isLocked: () => false,
            },
        },
        pdict,
        perm: {
            PERM_MOD_BADGE: 1,
            PERM_VIEW_DISPLAYNAME: 2,
            PERM_VIEW_USER_PRIVATE_INFO: 3,
        },
        PRIV: { PRIV_MOD_BADGE: 1 },
        rows: [header, ...body],
        tdoc: { docId: 'contest-badge-test', rule: 'ioi' },
        tsdoc: {},
        udict,
        utils: { status: { getScoreColor: () => '#00aa00' } },
    };
}

function renderScoreboard(componentVariant, mode, totalColumn = 'record') {
    const environment = createTemplateEnvironment(componentVariant);
    const template = { standalone: 'contest_scoreboard.html', embedded: 'contest_problemlist.html', pjax: 'partials/scoreboard.html' }[mode];
    const context = createRenderContext(totalColumn);
    context.page_name = mode === 'embedded' ? 'contest_problemlist' : 'contest_scoreboard';
    if (mode === 'embedded') {
        context.showScoreboardView = true;
        context.canShowEmbeddedScoreboard = true;
        context.contestScoreboardRows = context.rows;
        context.contestScoreboardUdict = context.udict;
        context.contestScoreboardPdict = context.pdict;
    }
    const originalFormat = String.prototype.format;
    Object.defineProperty(String.prototype, 'format', {
        configurable: true,
        value: formatString,
        writable: true,
    });
    try {
        return environment.render(template, context);
    } finally {
        if (originalFormat) {
            Object.defineProperty(String.prototype, 'format', {
                configurable: true,
                value: originalFormat,
                writable: true,
            });
        } else {
            delete String.prototype.format;
        }
    }
}

module.exports = { renderScoreboard, userFixtures, defaultTemplateRoot };
