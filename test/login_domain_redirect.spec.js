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

const PERM = { PERM_VIEW: 1n, PERM_ALL: 255n };
const PRIV = { PRIV_USER_PROFILE: 1, PRIV_EDIT_SYSTEM: 2, PRIV_VIEW_ALL_DOMAIN: 4 };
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
    const module = { exports: {} };
    vm.runInNewContext(code, {
        module, exports: module.exports, Handler, domain, user, workspace, PERM, PRIV,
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
