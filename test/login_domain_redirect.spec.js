const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { it } = require('node:test');
const { transformSync } = require('esbuild');

// Evaluate only login routing and its handler with in-memory models. This does
// not import Hydro's database bootstrap or perform a real authentication.
const filename = path.join(__dirname, '../packages/hydrooj/src/handler/user.ts');
const source = fs.readFileSync(filename, 'utf8');
const start = source.indexOf('async function successfulAuth(');
const end = source.indexOf('class UserSudoHandler', start);
assert.ok(start >= 0 && end > start, 'Login handler fixture boundaries must exist');
const oauthStart = source.indexOf('class OauthCallbackHandler');
const oauthEnd = source.indexOf('class ContestModeHandler', oauthStart);
assert.ok(oauthStart >= 0 && oauthEnd > oauthStart, 'OAuth callback fixture boundaries must exist');
const code = transformSync(
    `${source.slice(start, end)}\n${source.slice(oauthStart, oauthEnd)}\nmodule.exports = { getDefaultDomainLoginRedirect, UserLoginHandler, OauthCallbackHandler };`,
    { loader: 'ts', format: 'cjs', target: 'es2022', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } },
).code;
const loginDomainCode = transformSync(
    fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src/lib/login_domain.ts'), 'utf8'),
    { loader: 'ts', format: 'cjs', target: 'es2022' },
).code;

const PERM = { PERM_VIEW: 1n, PERM_ALL: 255n };
const PRIV = { PRIV_USER_PROFILE: 1, PRIV_EDIT_SYSTEM: 2, PRIV_VIEW_ALL_DOMAIN: 4 };
const platformOwner = { exports: {} };
vm.runInNewContext(transformSync(
    fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src/lib/platform_owner.ts'), 'utf8'),
    { loader: 'ts', format: 'cjs', target: 'es2022' },
).code, { module: platformOwner, exports: platformOwner.exports, require: () => ({ PRIV }) });
class FixtureError extends Error {}

function matches(document, query) {
    return Object.entries(query).every(([key, value]) => {
        if (value && typeof value === 'object' && '$in' in value) return value.$in.includes(document[key]);
        if (value && typeof value === 'object' && '$ne' in value) return document[key] !== value.$ne;
        return document[key] === value;
    });
}

function cursor(documents) {
    let rows = [...documents];
    return {
        sort(order) {
            rows.sort((left, right) => {
                for (const [key, direction] of Object.entries(order)) {
                    const result = String(left[key]).localeCompare(String(right[key]), 'en');
                    if (result) return result * direction;
                }
                return 0;
            });
            return this;
        },
        project() { return this; },
        limit(count) { rows = rows.slice(0, count); return this; },
        async toArray() { return [...rows]; },
    };
}

function fixture(options = {}) {
    const uid = options.uid ?? 101;
    const currentDomain = options.currentDomain || 'system';
    const memberships = (options.memberships || [{ domainId: 'cpp', join: true }])
        .map((item) => ({ uid, role: 'default', ...item }));
    const domains = (options.domains || ['system', 'python', 'cpp'])
        .map((item) => (typeof item === 'string' ? { _id: item, roles: {} } : { roles: {}, ...item }));
    const allowed = new Set(options.allowed || ['cpp']);
    const calls = [];
    const account = {
        _id: uid,
        _udoc: { defaultDomain: options.defaultDomain || '', domains: options.staleDomains || [] },
        domains: options.staleDomains || [],
        _dudoc: memberships.find((item) => item.domainId === currentDomain && item.uid === uid)
            || { domainId: currentDomain, uid },
        perm: allowed.has(currentDomain) ? PERM.PERM_VIEW : 0n,
        scope: PERM.PERM_ALL,
        priv: uid > 1 ? PRIV.PRIV_USER_PROFILE | (options.viewAllDomains ? PRIV.PRIV_VIEW_ALL_DOMAIN : 0) : 0,
        tfa: false,
        authn: false,
        hasPriv(privilege) { return (this.priv & privilege) === privilege; },
        hasPerm(permission) { return (this.perm & this.scope & permission) === permission; },
        async checkPassword(password) { assert.equal(password, 'fixture-password'); calls.push(['password']); },
    };
    const noMembershipMutation = () => assert.fail('Login routing must never grant or change domain membership');
    const domain = {
        async get(id) {
            calls.push(['domain.get', id]);
            return domains.find((item) => item._id.toLowerCase() === id.toLowerCase()) || null;
        },
        async getJoinedByUser(targetUid) {
            calls.push(['domain.getJoinedByUser', targetUid]);
            if (targetUid <= 0) return [];
            const ids = memberships.filter((item) => item.uid === targetUid && item.join === true).map((item) => item.domainId);
            // Mirror the real model's deterministic _id ordering.
            return domains.filter((item) => ids.includes(item._id)).sort((a, b) => a._id.localeCompare(b._id, 'en'));
        },
        getMulti(query = {}) { return cursor(domains.filter((item) => matches(item, query))); },
        async getDomainUser(domainId, target) {
            const membership = memberships.find((item) => item.domainId === domainId && item.uid === target._id);
            return { domainId, uid: target._id, ...membership, perm: allowed.has(domainId) ? PERM.PERM_VIEW : 0n };
        },
        setUserInDomain: noMembershipMutation,
        updateUserInDomain: noMembershipMutation,
        collUser: {
            async findOne(query) {
                calls.push(['membership.findOne', query]);
                return memberships.find((item) => matches(item, query)) || null;
            },
            find(query) { return cursor(memberships.filter((item) => matches(item, query))); },
            async distinct(key, query) { return [...new Set(memberships.filter((item) => matches(item, query)).map((item) => item[key]))]; },
            updateOne: noMembershipMutation,
            updateMany: noMembershipMutation,
            insertOne: noMembershipMutation,
        },
    };
    const user = {
        async getByEmail() { return account; },
        async getByUname() { return account; },
        async getById(domainId, targetUid) {
            assert.equal(targetUid, uid);
            calls.push(['user.getById', domainId]);
            const permission = allowed.has(domainId) ? PERM.PERM_VIEW : 0n;
            const membership = memberships.find((item) => item.domainId === domainId && item.uid === targetUid);
            return { ...account, _dudoc: membership || { domainId, uid: targetUid }, perm: permission,
                hasPerm: (...required) => required.some((value) => (permission & value) === value) };
        },
        async getLoginSessionVersion() { return 7; },
        async setById(targetUid, fields) {
            assert.equal(targetUid, uid);
            assert.deepEqual(Object.keys(fields).sort(), ['loginat', 'loginip']);
            calls.push(['user.setLoginAudit']);
        },
    };
    const workspace = {
        LEGACY_WORKSPACE_ID: 'tang',
        isPlatformAdmin: (targetUid) => options.platformAdmin && targetUid === uid,
        isEnabled: () => !!options.workspaceEnabled,
        async getAssignedWorkspaceIds() { return options.assignedWorkspaceIds || []; },
        resolveDomainWorkspaceId: (ddoc) => ddoc.workspaceId || 'tang',
        async getPrimaryForUser() { return options.staffWorkspace || null; },
        async getPrimaryForStudent() { return options.studentWorkspace || null; },
        async getDomains() { return (options.workspaceDomains || []).map((id) => domains.find((item) => item._id === id)).filter(Boolean); },
    };
    let oauthMode = 'existing';
    const handler = {
        args: { domainId: currentDomain },
        domain: domains.find((item) => item._id === currentDomain) || { _id: currentDomain },
        user: { _id: 0 },
        context: { HydroContext: {} },
        ctx: { oauth: {
            providers: { fixture: { async callback() { return { _id: 'fixture-oauth-id', email: 'fixture-student@example.test' }; } } },
            async get() { return oauthMode === 'existing' ? uid : null; },
            async set(type, id, targetUid) { calls.push(['oauth.bind', type, id, targetUid]); },
        } },
        request: { ip: '192.0.2.1', path: `/d/${currentDomain}/login`, query: {} },
        response: { body: {} },
        session: { classflowReturn: options.classflowReturn || '' },
        async limitRate() {},
        url(route, args = {}) {
            if (route === 'platform_dashboard') return '/platform/dashboard';
            if (route === 'workspace_dashboard') return `/workspace/${encodeURIComponent(args.workspaceCode)}`;
            if (route === 'homepage') return `/d/${encodeURIComponent(args.domainId || currentDomain)}/`;
            return `/d/${encodeURIComponent(args.domainId || currentDomain)}/${route}`;
        },
    };
    class Handler { constructor(values) { Object.assign(this, values); } }
    const loginDomain = { exports: {} };
    vm.runInNewContext(loginDomainCode, {
        module: loginDomain, exports: loginDomain.exports,
        require(name) {
            if (name === '../model/domain') return { __esModule: true, default: domain };
            if (name === '../model/user') return { __esModule: true, default: user };
            if (name === '../model/workspace') return { __esModule: true, default: workspace, ...workspace };
            if (name === '../model/builtin') return { PERM, PRIV };
            if (name === './platform_owner') return platformOwner.exports;
            throw new Error(`Unmocked login-domain dependency: ${name}`);
        },
    }, { filename: 'login-domain-helper-fixture.js' });
    const module = { exports: {} };
    vm.runInNewContext(code, {
        module, exports: module.exports, Handler, domain, user, workspace, PERM, PRIV,
        getDefaultDomainLoginRedirect: loginDomain.exports.getDefaultDomainLoginRedirect,
        system: { get: (key) => key === 'server.login' },
        oplog: { async log() {} },
        param: () => () => {},
        Types: { Username: 'username', Password: 'password', Boolean: 'boolean', String: 'string' },
        BuiltinLoginError: FixtureError, UserNotFoundError: FixtureError, ValidationError: FixtureError,
        BlacklistedError: FixtureError, InvalidTokenError: FixtureError, UserFacingError: FixtureError,
        BadRequestError: FixtureError, ForbiddenError: FixtureError,
        takeClassFlowLoginReturn: (session) => session.classflowReturn,
    }, { filename: 'login-domain-fixture.js' });
    const api = module.exports;
    return {
        account, handler, memberships, calls,
        helper: () => api.getDefaultDomainLoginRedirect(handler, account),
        root: (workspaceAllowed = true) => loginDomain.exports.getRootDomainRedirect(handler, workspaceAllowed),
        rootFor: (targetHandler, workspaceAllowed) => loginDomain.exports.getRootDomainRedirect(targetHandler, workspaceAllowed),
        async login(redirect = '') {
            const instance = new api.UserLoginHandler(handler);
            await instance.post(currentDomain, 'fixture-student', 'fixture-password', false, redirect);
            return instance.response.redirect;
        },
        async oauth(mode = 'existing') {
            oauthMode = mode;
            const instance = new api.OauthCallbackHandler(handler);
            await instance.get({ domainId: currentDomain, type: 'fixture' });
            return instance.response.redirect;
        },
    };
}

function rootFixture(options = {}) {
    const f = fixture(options);
    const originalPath = options.originalPath ?? '/';
    f.handler.user = f.account;
    f.handler.session.uid = f.account._id;
    f.handler.request = {
        ...f.handler.request,
        method: options.method || 'GET',
        path: options.requestPath || '/',
        originalPath,
        websocket: !!options.websocket,
    };
    f.handler.context.originalPath = originalPath;
    f.handler.context.HydroContext.user = f.account;
    f.handler.context.HydroContext.domain = f.handler.domain;
    return f;
}

it('routes a student with no saved default to the only genuinely joined domain', async () => {
    const f = fixture();
    assert.equal(await f.helper(), '/d/cpp/');
});

for (const currentDomain of ['system', 'python']) {
    for (const redirect of ['', '/d/python/', '/d/python/p/1000']) {
        it(`login from ${currentDomain} uses joined C++ even when return URL is ${redirect || 'unset'}`, async () => {
            const f = fixture({ currentDomain });
            assert.equal(await f.login(redirect), '/d/cpp/');
            assert.equal(f.handler.session.uid, 101);
            assert.equal(f.memberships.length, 1);
            assert.equal(f.account.perm, 0n, 'Login must not change Python/system permissions');
        });
    }
}

it('falls back from a removed saved domain without rejoining it', async () => {
    const f = fixture({ defaultDomain: 'python', memberships: [
        { domainId: 'python', join: false }, { domainId: 'cpp', join: true },
    ] });
    assert.equal(await f.helper(), '/d/cpp/');
    assert.equal(f.memberships[0].join, false);
});

it('ignores a deleted saved domain and stale cached domain IDs', async () => {
    const f = fixture({ defaultDomain: 'deleted', staleDomains: ['deleted', 'python'], memberships: [
        { domainId: 'deleted', join: true }, { domainId: 'cpp', join: true },
    ] });
    assert.equal(await f.helper(), '/d/cpp/');
});

it('skips a saved joined domain whose role no longer allows viewing it', async () => {
    const f = fixture({ defaultDomain: 'python', memberships: [
        { domainId: 'python', join: true }, { domainId: 'cpp', join: true },
    ] });
    assert.equal(await f.helper(), '/d/cpp/');
});

it('preserves an explicitly saved domain that is still joined and accessible', async () => {
    const f = fixture({ defaultDomain: 'python', allowed: ['cpp', 'python'], memberships: [
        { domainId: 'cpp', join: true }, { domainId: 'python', join: true },
    ] });
    assert.equal(await f.login('/d/cpp/'), '/d/python/');
});

it('preserves the platform administrator destination', async () => {
    const f = fixture({ platformAdmin: true, defaultDomain: 'cpp' });
    assert.equal(await f.login('/d/python/'), '/platform/dashboard');
});

it('keeps the teaching homepage for the site owner with workspace administration', async () => {
    const f = fixture({ uid: 2, platformAdmin: true, workspaceEnabled: true, defaultDomain: 'cpp' });
    assert.equal(await f.helper(), '/platform/dashboard');
    f.account.priv |= PRIV.PRIV_EDIT_SYSTEM;
    assert.equal(await f.login(), '/d/cpp/');
    assert.equal(await f.oauth(), '/d/cpp/');
});

it('preserves a teacher assigned workspace before the ordinary joined-domain fallback', async () => {
    const f = fixture({ workspaceEnabled: true, staffWorkspace: { code: 'teacher-space' } });
    assert.equal(await f.login('/d/python/'), '/workspace/teacher-space');
});

it('preserves a student workspace destination when that domain is genuinely joined and accessible', async () => {
    const f = fixture({ workspaceEnabled: true, studentWorkspace: { _id: 'school' }, workspaceDomains: ['cpp'] });
    assert.equal(await f.helper(), '/d/cpp/');
});

it('does not trust a workspace registration as proof of joining one of its domains', async () => {
    const f = fixture({ workspaceEnabled: true, studentWorkspace: { _id: 'school' }, workspaceDomains: ['python'] });
    assert.equal(await f.helper(), '/d/cpp/');
});

it('keeps the existing ClassFlow authentication return flow', async () => {
    const f = fixture({ classflowReturn: '/classflow/authorize?state=fixture' });
    assert.equal(await f.login('/d/python/'), '/classflow/authorize?state=fixture');
});

it('never treats cached domain names or a guest-role record as actual membership', async () => {
    const f = fixture({ staleDomains: ['cpp'], memberships: [{ domainId: 'cpp', join: false }], allowed: [] });
    assert.equal(await f.helper(), '');
    assert.equal(f.memberships[0].join, false);
    assert.equal(f.account.perm, 0n);
});

it('does not turn a guest account into an enrolled domain member', async () => {
    const f = fixture({ uid: 0, memberships: [], allowed: [], staleDomains: ['cpp'] });
    assert.equal(await f.helper(), '');
    assert.equal(f.memberships.length, 0);
    assert.equal(f.account.priv, 0);
});

it('does not use a joined domain when viewing that domain is denied', async () => {
    const f = fixture({ allowed: [] });
    assert.equal(await f.helper(), '');
    assert.equal(f.account.perm, 0n);
});

it('preserves the existing all-domain-view privilege for a genuinely joined visible domain', async () => {
    const f = fixture({ allowed: [], viewAllDomains: true });
    assert.equal(await f.helper(), '/d/cpp/');
    assert.equal(f.account.perm, 0n);
});

it('does not use the all-domain-view privilege to invent a joined destination', async () => {
    const f = fixture({ allowed: [], viewAllDomains: true, memberships: [] });
    assert.equal(await f.helper(), '');
    assert.equal(f.memberships.length, 0);
});

it('allows a genuinely rejoined student whose old blocked marker remains but view permission is restored', async () => {
    const f = fixture({ memberships: [{ domainId: 'cpp', join: true, blockedByStudentManagement: true }] });
    assert.equal(await f.login('/d/python/'), '/d/cpp/');
    assert.equal(f.memberships[0].join, true);
    assert.equal(f.memberships[0].blockedByStudentManagement, true);
});

it('never uses a blocked unjoined student record as a login fallback', async () => {
    const f = fixture({ defaultDomain: 'cpp', memberships: [{ domainId: 'cpp', join: false, blockedByStudentManagement: true }] });
    assert.equal(await f.helper(), '');
    assert.ok(!f.calls.some(([operation]) => operation === 'user.getById'));
    assert.equal(f.memberships[0].join, false);
});

it('does not route an unassigned legacy learner into a joined domain hidden by workspace isolation', async () => {
    const f = fixture({ workspaceEnabled: true, defaultDomain: 'cpp', domains: [
        'system', 'python', { _id: 'cpp', workspaceId: 'another-school' },
    ] });
    assert.equal(await f.helper(), '');
});

it('keeps fallback domain selection inside the user assigned workspace', async () => {
    const f = fixture({ workspaceEnabled: true, assignedWorkspaceIds: ['own-school'], defaultDomain: 'python',
        domains: ['system', { _id: 'python', workspaceId: 'other-school' }, { _id: 'cpp', workspaceId: 'own-school' }],
        memberships: [{ domainId: 'python', join: true }, { domainId: 'cpp', join: true }], allowed: ['cpp', 'python'] });
    assert.equal(await f.helper(), '/d/cpp/');
});

for (const mode of ['existing', 'email']) {
    it(`OAuth ${mode} account login uses the actual joined domain instead of the Python/root landing`, async () => {
        const f = fixture({ currentDomain: 'python' });
        assert.equal(await f.oauth(mode), '/d/cpp/');
        assert.equal(f.handler.session.uid, 101);
        assert.equal(f.memberships.length, 1);
        assert.equal(f.calls.filter(([operation]) => operation === 'oauth.bind').length, mode === 'email' ? 1 : 0);
    });

    it(`OAuth ${mode} account login preserves the validated ClassFlow authorization return`, async () => {
        const f = fixture({ currentDomain: 'python', classflowReturn: '/classflow/authorize?state=fixture' });
        assert.equal(await f.oauth(mode), '/classflow/authorize?state=fixture');
    });

    it(`OAuth ${mode} account login honors the saved C++ default from a Python login page`, async () => {
        const f = fixture({ currentDomain: 'python', defaultDomain: 'cpp' });
        assert.equal(await f.oauth(mode), '/d/cpp/');
    });
}

it('uses stable joined-domain order while skipping inaccessible and never-joined domains', async () => {
    for (const memberships of [
        [{ domainId: 'zeta', join: true }, { domainId: 'aaa-denied', join: true }, { domainId: 'cpp', join: true }, { domainId: 'python', join: false }],
        [{ domainId: 'cpp', join: true }, { domainId: 'python', join: false }, { domainId: 'zeta', join: true }, { domainId: 'aaa-denied', join: true }],
    ]) {
        const f = fixture({ domains: ['system', 'python', 'zeta', 'cpp', 'aaa-denied'], memberships, allowed: ['cpp', 'zeta'] });
        assert.equal(await f.helper(), '/d/cpp/');
    }
});

it('routes a remembered C++ account at the bare Python host root without requesting a new login', async () => {
    const f = rootFixture({ uid: 53, currentDomain: 'python', defaultDomain: 'C0001',
        domains: ['python', 'C0001'], memberships: [{ domainId: 'C0001', join: true }], allowed: ['C0001'] });
    assert.equal(await f.root(), '/d/C0001/');
    assert.equal(f.handler.session.uid, 53);
    assert.ok(!f.calls.some(([operation]) => ['password', 'user.setLoginAudit'].includes(operation)));
    assert.equal(f.memberships.length, 1);
    assert.equal(f.account.perm, 0n);
});

for (const method of ['GET', 'HEAD', 'get', 'head']) {
    it(`uses the genuinely joined fallback for a remembered ${method} root request without a saved default`, async () => {
        const f = rootFixture({ currentDomain: 'python', method });
        assert.equal(await f.root(), '/d/cpp/');
    });
}

for (const defaultDomain of ['python', 'deleted']) {
    it(`ignores remembered root default ${defaultDomain} after it is unjoined or deleted`, async () => {
        const f = rootFixture({ currentDomain: 'python', defaultDomain, memberships: [
            { domainId: defaultDomain, join: defaultDomain === 'deleted' }, { domainId: 'cpp', join: true },
        ] });
        assert.equal(await f.root(), '/d/cpp/');
    });
}

it('returns a guest-visible but unjoined root to the remembered user own joined classroom', async () => {
    const f = rootFixture({ currentDomain: 'python', allowed: ['python', 'cpp'] });
    assert.equal(await f.root(), '/d/cpp/');
    assert.equal(f.account._dudoc.join, undefined);
});

for (const originalPath of ['/d/python/', '/d/python/p/1000', '/p/1000', '/login', '/d/cpp/']) {
    it(`does not change an explicit domain or deep link at ${originalPath}`, async () => {
        const f = rootFixture({ currentDomain: 'python', originalPath,
            requestPath: originalPath.includes('/p/') ? '/p/1000' : '/' });
        assert.equal(await f.root(), '');
        assert.equal(f.calls.length, 0);
    });
}

for (const method of ['POST', 'PUT', 'DELETE']) {
    it(`leaves ${method} root operations under their original permission checks`, async () => {
        const f = rootFixture({ currentDomain: 'python', method });
        assert.equal(await f.root(), '');
        assert.equal(f.calls.length, 0);
    });
}

it('does not redirect a guest at the bare host root or grant it a membership', async () => {
    const f = rootFixture({ uid: 0, memberships: [], allowed: [] });
    assert.equal(await f.root(), '');
    assert.equal(f.calls.length, 0);
    assert.equal(f.memberships.length, 0);
});

it('does not apply a root HTTP redirect to a WebSocket request', async () => {
    const f = rootFixture({ currentDomain: 'python', websocket: true });
    assert.equal(await f.root(), '');
    assert.equal(f.calls.length, 0);
});

it('keeps an already joined and accessible root even when a different saved default exists', async () => {
    const f = rootFixture({ currentDomain: 'python', defaultDomain: 'cpp', allowed: ['python', 'cpp'], memberships: [
        { domainId: 'python', join: true }, { domainId: 'cpp', join: true },
    ] });
    assert.equal(await f.root(), '');
    assert.equal(f.calls.length, 0);
});

it('keeps the existing all-domain-view privilege at an already joined root', async () => {
    const f = rootFixture({ currentDomain: 'python', viewAllDomains: true, allowed: [], memberships: [
        { domainId: 'python', join: true }, { domainId: 'cpp', join: true },
    ] });
    assert.equal(await f.root(), '');
});

it('moves a remembered root out of an unauthorized workspace only to an authorized joined workspace', async () => {
    const f = rootFixture({ currentDomain: 'python', workspaceEnabled: true, assignedWorkspaceIds: ['own-school'],
        domains: [{ _id: 'python', workspaceId: 'other-school' }, { _id: 'cpp', workspaceId: 'own-school' }],
        allowed: ['python', 'cpp'], memberships: [{ domainId: 'python', join: true }, { domainId: 'cpp', join: true }] });
    assert.equal(await f.root(false), '/d/cpp/');
});

it('does not manufacture a remembered root destination from an unjoined or inaccessible domain', async () => {
    for (const options of [{ memberships: [] }, { allowed: [] }, {
        memberships: [{ domainId: 'python', join: false }, { domainId: 'deleted', join: true }],
    }]) {
        const f = rootFixture({ currentDomain: 'python', ...options });
        assert.equal(await f.root(), '');
        assert.equal(f.account.perm, 0n);
    }
});

async function dispatchRoot(f, options = {}) {
    const serverSource = fs.readFileSync(path.join(__dirname, '../packages/hydrooj/src/service/server.ts'), 'utf8');
    const hookStart = serverSource.indexOf("on('handler/create/http',");
    const hookEnd = serverSource.indexOf('const signedInConnections', hookStart);
    const mixinStart = serverSource.indexOf('server.httpHandlerMixin({');
    const mixinEnd = serverSource.indexOf('server.wsHandlerMixin({', mixinStart);
    const controlClass = serverSource.match(/class RootDomainRedirect extends NotFoundError\s*\{[^}]*\}/);
    assert.ok(hookStart >= 0 && hookEnd > hookStart && mixinStart >= 0 && mixinEnd > mixinStart && controlClass,
        'HTTP root gate, error normalization and control exception must exist');
    const state = { events: [], permissionChecks: 0, privilegeChecks: 0, checkerRuns: 0, homeRuns: 0,
        errorCalls: 0, disposed: 0, loggedErrors: [] };
    class UserFacingError extends Error {
        constructor(message = '') { super(message); this.code = 404; this.params = []; }
        msg() { return this.message; }
    }
    class NotFoundError extends UserFacingError {}
    class PermissionError extends UserFacingError { constructor() { super('domain view denied'); this.code = 403; } }
    class PrivilegeError extends UserFacingError { constructor() { super('profile required'); this.code = 403; } }
    const captured = {};
    const logger = { warn() {}, error(...args) { state.loggedErrors.push(args); } };
    const hookCode = transformSync(
        `${controlClass[0]}\n${serverSource.slice(mixinStart, mixinEnd)}\n${serverSource.slice(hookStart, hookEnd)}`,
        { loader: 'ts', format: 'cjs', target: 'es2022' },
    ).code;
    vm.runInNewContext(hookCode, {
        on(event, callback) { assert.equal(event, 'handler/create/http'); captured.hook = callback; },
        server: { httpHandlerMixin(mixin) { captured.onerror = mixin.onerror; } },
        NotFoundError, PermissionError, PrivilegeError, UserFacingError, PERM, PRIV,
        process: { env: {} }, logger, errorMessage: (message) => message,
        isScratchDomain: () => false, isOjDomainPath: () => false,
        isClassTimeIngestionRequest: () => false, isGuestAccessiblePath: () => false,
        argv: { options: { benchmark: true } }, oauth: { providers: {} },
        async resolveWorkspaceAccess() { return { allowed: options.workspaceAllowed !== false, redirect: '/workspace-denied' }; },
        async getRootDomainRedirect(handler, workspaceAllowed) {
            state.events.push('root-redirect-check');
            return f.rootFor(handler, workspaceAllowed);
        },
        require(name) {
            assert.equal(name, '../lib/contest_entry');
            return { async resolveContestEntry() { state.events.push('contest-entry'); } };
        },
    }, { filename: 'root-http-gate-fixture.js' });
    assert.equal(typeof captured.hook, 'function');
    assert.equal(typeof captured.onerror, 'function');

    // Use the real dispatcher sequence, not a synthetic "if redirect, return"
    // shortcut: handler/create/http normally continues into checker/prepare/get.
    const framework = fs.readFileSync(path.join(__dirname, '../framework/framework/server.ts'), 'utf8');
    const dispatchStart = framework.indexOf('private async handleHttp(');
    const dispatchEnd = framework.indexOf('private async handleWS(', dispatchStart);
    assert.ok(dispatchStart >= 0 && dispatchEnd > dispatchStart);
    const dispatcherCode = transformSync(
        `class Dispatcher {\nconstructor(context) { this.ctx = context; this.activeHandlers = new Map(); }\n`
        + framework.slice(dispatchStart, dispatchEnd) + '\n}\nmodule.exports = Dispatcher;',
        { loader: 'ts', format: 'cjs', target: 'es2022' },
    ).code;
    const dispatcherModule = { exports: {} };
    vm.runInNewContext(dispatcherCode, {
        module: dispatcherModule, exports: dispatcherModule.exports, Symbol, logger,
        kHandler: Symbol('fixture-handler'),
        InvalidOperationError: FixtureError, MethodNotAllowedError: FixtureError,
        async forkContextWithScope() {
            return { ctx: {}, [Symbol.asyncDispose]: async () => { state.disposed++; } };
        },
    }, { filename: 'real-http-dispatcher-fixture.js' });
    const runtime = {
        async parallel(event, handler) {
            if (event === 'handler/create/http') await captured.hook(handler);
        },
        async serial() {},
    };
    const dispatcher = new dispatcherModule.exports(runtime);
    const koa = { HydroContext: { args: { ...f.handler.args } }, params: {},
        method: f.handler.request.method, request: { body: {} } };
    class HomeHandler {
        constructor() {
            Object.assign(this, f.handler);
            this.args = koa.HydroContext.args;
            this.onerror = async (error) => { state.errorCalls++; await captured.onerror.call(this, error); };
        }

        checkPriv(privilege) {
            state.privilegeChecks++;
            if (!this.user.hasPriv(privilege)) throw new PrivilegeError();
        }

        checkPerm(permission) {
            state.permissionChecks++;
            state.events.push('permission-check');
            if (!this.user.hasPerm(permission)) throw new PermissionError();
        }

        async get() { state.homeRuns++; this.response.template = 'home.html'; }
        async head() { state.homeRuns++; this.response.template = 'home.html'; }
    }
    await dispatcher.handleHttp(koa, HomeHandler, function checker() { state.checkerRuns++; }, {});
    assert.equal(dispatcher.activeHandlers.size, 0);
    assert.equal(state.disposed, 1);
    return { ...state, response: koa.handler.response };
}

for (const method of ['GET', 'HEAD']) {
    it(`HTTP ${method} root gate redirects the remembered C++ user before permission checks or HomeHandler`, async () => {
        const f = rootFixture({ uid: 53, method, currentDomain: 'python', defaultDomain: 'C0001',
            domains: ['python', 'C0001'], memberships: [{ domainId: 'C0001', join: true }], allowed: ['C0001'] });
        const result = await dispatchRoot(f);
        assert.equal(result.response.redirect, '/d/C0001/');
        assert.equal(result.response.status, 200);
        assert.equal(result.response.template, null);
        assert.equal(Object.keys(result.response.body).length, 0);
        assert.equal(result.permissionChecks, 0);
        assert.equal(result.checkerRuns, 0);
        assert.equal(result.homeRuns, 0);
        assert.equal(result.errorCalls, 1, 'Control exception is normalized into a clean redirect');
        assert.equal(result.loggedErrors.length, 0);
    });
}

it('HTTP root redirect also stops HomeHandler when the wrong root is guest-visible', async () => {
    const f = rootFixture({ currentDomain: 'python', allowed: ['python', 'cpp'] });
    const result = await dispatchRoot(f);
    assert.equal(result.response.redirect, '/d/cpp/');
    assert.equal(result.permissionChecks, 0);
    assert.equal(result.homeRuns, 0);
});

it('HTTP root selection runs before the workspace rejection and only selects an owned visible workspace', async () => {
    const f = rootFixture({ currentDomain: 'python', workspaceEnabled: true, assignedWorkspaceIds: ['own-school'],
        domains: [{ _id: 'python', workspaceId: 'other-school' }, { _id: 'cpp', workspaceId: 'own-school' }],
        allowed: ['python', 'cpp'], memberships: [{ domainId: 'python', join: true }, { domainId: 'cpp', join: true }] });
    const result = await dispatchRoot(f, { workspaceAllowed: false });
    assert.equal(result.response.redirect, '/d/cpp/');
    assert.equal(result.response.status, 200);
    assert.equal(result.permissionChecks, 0);
    assert.equal(result.homeRuns, 0);
});

it('HTTP root gate leaves an already authorized homepage under normal handler dispatch', async () => {
    const f = rootFixture({ currentDomain: 'python', allowed: ['python', 'cpp'], memberships: [
        { domainId: 'python', join: true }, { domainId: 'cpp', join: true },
    ] });
    const result = await dispatchRoot(f);
    assert.equal(result.response.redirect, undefined);
    assert.equal(result.permissionChecks, 1);
    assert.equal(result.checkerRuns, 1);
    assert.equal(result.homeRuns, 1);
    assert.equal(result.errorCalls, 0);
    assert.equal(result.response.template, 'home.html');
});

it('HTTP gate retains explicit-domain permission checks instead of moving a denied deep link to C++', async () => {
    const f = rootFixture({ currentDomain: 'python', originalPath: '/d/python/p/1000', requestPath: '/p/1000' });
    const result = await dispatchRoot(f);
    assert.notEqual(result.response.redirect, '/d/cpp/');
    assert.equal(result.permissionChecks, 1);
    assert.equal(result.homeRuns, 0);
    assert.ok(result.events.indexOf('root-redirect-check') < result.events.indexOf('permission-check'));
});
