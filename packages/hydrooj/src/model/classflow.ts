import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { Context } from '../context';
import { AccessDeniedError, CreateError as createErrorClass, UserFacingError, ValidationError } from '../error';
import type { DomainDoc, Udoc } from '../interface';
import db from '../service/db';
import { BUILTIN_ROLES, PERM, PRIV } from './builtin';
import domain from './domain';
import user from './user';
import workspace from './workspace';

const legacyId = workspace.LEGACY_WORKSPACE_ID;
const teachingRoles = ['owner', 'admin', 'teacher'];
const digest = (text: string) => createHash('sha256').update(text).digest();
const safeUrl = (raw: string) => {
    const u = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    const allowedProtocol = u.protocol === 'https:' || (local && u.protocol === 'http:');
    if (u.username || u.password || u.search || u.hash || !allowedProtocol) throw new Error();
    return u;
};

export function classFlowConfig(env: NodeJS.ProcessEnv = process.env) {
    try {
        if (!env.CLASSFLOW_ISSUER || !env.CLASSFLOW_EMBED_ORIGIN || !env.CLASSFLOW_CALLBACK_URLS
            || !env.CLASSFLOW_SHARED_SECRET || env.CLASSFLOW_SHARED_SECRET.length < 32) return null;
        const issuer = safeUrl(env.CLASSFLOW_ISSUER);
        const embed = safeUrl(env.CLASSFLOW_EMBED_ORIGIN);
        const callbacks = env.CLASSFLOW_CALLBACK_URLS.split(',').map((raw) => safeUrl(raw.trim()));
        const cutover = env.CLASSFLOW_CUTOVER_AT ? Date.parse(env.CLASSFLOW_CUTOVER_AT) : Infinity;
        if (issuer.pathname !== '/' || embed.pathname !== '/' || !callbacks.some((u) => u.origin === embed.origin)
            || callbacks.some((u) => u.pathname !== '/onebyone/callback') || Number.isNaN(cutover)) return null;
        return { issuer: issuer.origin, embedOrigin: embed.origin, callbacks: callbacks.map((u) => u.href),
            cutover, secret: env.CLASSFLOW_SHARED_SECRET };
    } catch {
        return null;
    }
}

export function classFlowServiceUrl(embedOrigin: string, pathname: string) {
    const origin = new URL(process.env.CLASSFLOW_INTERNAL_ORIGIN || embedOrigin);
    const localHttp = origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost', 'host.docker.internal'].includes(origin.hostname);
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
        || (origin.protocol !== 'https:' && !localHttp)) throw new Error('Invalid ClassFlow service origin');
    return new URL(pathname, origin);
}

export const ClassFlowUnavailable = createErrorClass('ClassFlowUnavailable', UserFacingError, '课表服务尚未配置。', 503);
export const ClassFlowClientError = createErrorClass('ClassFlowClientError', UserFacingError, '课表服务认证失败。', 401);
export const ClassFlowCodeError = createErrorClass('ClassFlowCodeError', UserFacingError, '登录已过期，请重新进入课表。', 400);

export function requireClassFlowConfig() {
    const config = classFlowConfig();
    if (!config) throw new ClassFlowUnavailable();
    return config;
}

export function verifyServiceClient(header: unknown, secret: string) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || !timingSafeEqual(digest(header.slice(7)), digest(secret))) {
        throw new ClassFlowClientError();
    }
}

type Config = NonNullable<ReturnType<typeof classFlowConfig>>;
interface LoginCode {
    _id: string; uid: number; challenge: string; callback: string; version: number; expiresAt: Date;
}
declare module '../service/db' {
    interface Collections { 'classflow.login.code': LoginCode }
}
const codes = db.collection('classflow.login.code');

export function checkAuthorization(query: Record<string, any>, config: Config) {
    if (query.client_id !== 'classflow' || query.response_type !== 'code' || query.code_challenge_method !== 'S256'
        || !config.callbacks.includes(query.redirect_uri) || typeof query.code_challenge !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/.test(query.code_challenge) || typeof query.state !== 'string'
        || !/^[A-Za-z0-9._~-]{16,256}$/.test(query.state)) throw new ValidationError('authorization');
    return { redirectUri: String(query.redirect_uri), state: String(query.state), challenge: String(query.code_challenge) };
}

export async function createLoginCode(uid: number, version: number, callback: string, challenge: string) {
    const code = randomBytes(32).toString('base64url');
    await codes.insertOne({ _id: digest(code).toString('hex'), uid, challenge, callback, version, expiresAt: new Date(Date.now() + 90_000) });
    return code;
}

type Classroom = Pick<DomainDoc, '_id' | 'owner' | 'workspaceId' | 'roles' | 'name'>;
interface Membership { uid: number, domainId: string, displayName?: string, role?: string }
function permissions(doc: Classroom, membership: Membership) {
    const role = membership.role || 'default';
    return BigInt(doc.roles?.[role] ?? BUILTIN_ROLES[role] ?? 0);
}

/**
 * Follow the same roster boundary as workspace student management. For legacy
 * classroom-only teachers limit the roster to classrooms they actually manage.
 */
async function teachingScope(uid: number) {
    const account = await user.coll.findOne({ _id: uid }, { projection: {
        uname: 1, priv: 1, accountDisabled: 1, accountSessionVersion: 1, regat: 1, classFlowPromptSeenAt: 1, defaultDomain: 1,
    } });
    if (!account || uid <= 1 || account.accountDisabled || !(account.priv & PRIV.PRIV_USER_PROFILE)
        || ((account.priv & PRIV.PRIV_JUDGE) && !(account.priv & PRIV.PRIV_EDIT_SYSTEM))) throw new AccessDeniedError();

    const [modernIds, assigned] = await Promise.all([
        workspace.isEnabled() ? workspace.collMember.distinct('workspaceId', {
            uid, workspaceId: { $ne: legacyId }, status: 'active', role: { $in: ['owner', 'admin', 'teacher'] },
        }) : [],
        workspace.getAssignedWorkspaceIds(uid),
    ]);
    const activeModernIds = modernIds.length
        ? await workspace.coll.distinct('_id', { _id: { $in: modernIds }, status: 'active' }) : [];
    const legacy = assigned.length ? null : await workspace.get(legacyId);
    const allowLegacy = legacy?.status === 'active';
    const domainQueries = [];
    if (activeModernIds.length) domainQueries.push({ workspaceId: { $in: activeModernIds } });
    if (allowLegacy) domainQueries.push(workspace.getDomainQuery(legacyId));
    if (!domainQueries.length) throw new AccessDeniedError();
    const [domains, joined, legacyMember] = await Promise.all([
        domain.coll.find({ $or: domainQueries }).project<Classroom>({ name: 1, owner: 1, workspaceId: 1, roles: 1 }).toArray(),
        domain.collUser.find({ uid, join: true, blockedByStudentManagement: { $ne: true } }).project<Membership>({ domainId: 1, role: 1 }).toArray(),
        allowLegacy ? workspace.collMember.findOne({ workspaceId: legacyId, uid }) : null,
    ]);
    const memberships = new Map(joined.map((r) => [r.domainId, r]));
    const managesLegacy = allowLegacy && (legacy?.ownerUid === uid
        || (legacyMember?.status === 'active' && teachingRoles.includes(legacyMember.role)));
    const classrooms = domains.filter((d) => {
        if (workspace.resolveDomainWorkspaceId(d) !== legacyId || managesLegacy) return true;
        if (legacyMember) return false;
        return d.owner === uid || (memberships.has(d._id) && !!(permissions(d, memberships.get(d._id)) & PERM.PERM_EDIT_DOMAIN));
    });
    if (!activeModernIds.length && !managesLegacy && !classrooms.length) throw new AccessDeniedError();
    return { account, classrooms, activeModernIds, memberships };
}

export async function classFlowStudentManagement(uid: number) {
    const { account, classrooms, activeModernIds, memberships } = await teachingScope(uid);
    const preferred = classrooms.find((d) => d._id.toLowerCase() === account.defaultDomain?.toLowerCase());
    if (activeModernIds.length) {
        const workspaceCode = preferred?.workspaceId || activeModernIds.sort()[0];
        return { route: 'workspace_students', args: { workspaceCode } };
    }
    if ((account.priv & PRIV.PRIV_ALL) === PRIV.PRIV_ALL) return { route: 'manage_user_management', args: {} };
    const manageable = classrooms.filter((d) => d.owner === uid || (memberships.has(d._id)
        && !!(permissions(d, memberships.get(d._id)) & PERM.PERM_EDIT_DOMAIN)));
    const classroom = manageable.find((d) => d === preferred) || manageable.sort((a, b) => a._id.localeCompare(b._id))[0];
    if (classroom) return { route: 'domain_add_student', args: { domainId: classroom._id } };
    return { route: 'workspace_dashboard', args: { workspaceCode: legacyId } };
}

export async function classFlowCreationScope(uid: number) {
    const { account, classrooms } = await teachingScope(uid);
    const allowed = await Promise.all(classrooms.map((classroom) => workspace.canCreateStudentInDomain(uid, classroom)));
    const choices = classrooms.filter((_, i) => allowed[i]).sort((a, b) => a._id.localeCompare(b._id));
    if (!choices.length) throw new AccessDeniedError();
    return { choices, preferred: choices.find((item) => item._id === account.defaultDomain)?._id || choices[0]._id,
        verifyAdmin: choices.some((item) => workspace.resolveDomainWorkspaceId(item) === legacyId)
            && (account.priv & PRIV.PRIV_ALL) === PRIV.PRIV_ALL };
}

function teacherCohort(regat: Date | undefined, config: Config) {
    return regat && +new Date(regat) >= config.cutover ? 'new' : 'existing';
}

export async function classFlowTeacherStatus(uid: number, config: Config) {
    try {
        const { account } = await teachingScope(uid);
        return { needsOnboarding: teacherCohort(account.regat, config) === 'existing' && !account.classFlowPromptSeenAt };
    } catch (error) {
        if (error instanceof AccessDeniedError) return null;
        throw error;
    }
}

export async function getClassFlowTeacher(uid: number) {
    const config = requireClassFlowConfig();
    const { account, classrooms } = await teachingScope(uid);
    const byId = new Map(classrooms.map((d) => [d._id, d]));
    const workspaceIds = [...new Set(classrooms.map((d) => workspace.resolveDomainWorkspaceId(d)))];
    const [joined, staffUids, suspended, excludedLegacy] = await Promise.all([
        domain.collUser.find({ uid: { $gt: 1 }, domainId: { $in: [...byId.keys()] }, join: true, blockedByStudentManagement: { $ne: true } })
            .project<Membership>({ uid: 1, domainId: 1, role: 1, displayName: 1 }).sort({ domainId: 1, uid: 1 }).toArray(),
        workspace.collMember.distinct('uid', { workspaceId: { $in: workspaceIds }, status: 'active' }),
        workspace.collStudent.find({ workspaceId: { $in: workspaceIds }, status: 'disabled' }).project({ uid: 1, workspaceId: 1 }).toArray(),
        workspaceIds.includes(legacyId) ? workspace.getExcludedLegacyUids() : new Set<number>(),
    ]);
    const staff = new Set([uid, ...staffUids, ...classrooms.map((d) => d.owner)]);
    const inactive = new Set(suspended.map((r) => JSON.stringify([r.workspaceId, r.uid])));
    const roster = new Map<number, { name: string, domainIds: string[] }>();
    for (const row of joined) {
        const classroom = byId.get(row.domainId);
        const ws = workspace.resolveDomainWorkspaceId(classroom);
        const perm = permissions(classroom, row);
        if ((perm & PERM.PERM_EDIT_DOMAIN) || workspace.isPlatformAdmin(row.uid)) staff.add(row.uid);
        if (!(perm & PERM.PERM_VIEW) || inactive.has(JSON.stringify([ws, row.uid])) || (ws === legacyId && excludedLegacy.has(row.uid))) continue;
        const entry = roster.get(row.uid) || { name: '', domainIds: [] };
        entry.name ||= row.displayName || '';
        entry.domainIds.push(row.domainId);
        roster.set(row.uid, entry);
    }
    const students = await user.coll.find({ _id: { $in: [...roster.keys()].filter((id) => !staff.has(id)) }, accountDisabled: { $ne: true },
        $or: [{ classFlowOrigin: { $exists: false } }, { 'classFlowOrigin.ready': true }] })
        .project<Pick<Udoc, '_id' | 'uname' | 'priv' | 'defaultDomain' | 'classFlowOrigin'>>({
            uname: 1, priv: 1, defaultDomain: 1, classFlowOrigin: 1,
        })
        .sort({ _id: 1 }).toArray();
    return {
        iss: config.issuer, sub: String(uid), name: account.uname,
        cohort: teacherCohort(account.regat, config),
        session_version: account.accountSessionVersion || 0,
        students: students.filter((s) => (s.priv & PRIV.PRIV_USER_PROFILE) && !(s.priv & (PRIV.PRIV_EDIT_SYSTEM | PRIV.PRIV_JUDGE)))
            .map((s) => {
                const { name, domainIds } = roster.get(s._id);
                return { uid: s._id, username: s.uname, name: name || s.uname, domainIds,
                    ...(s.classFlowOrigin?.teacherUid === uid ? { classflowStudentId: s.classFlowOrigin.studentId } : {}),
                    domainId: domainIds.find((id) => id.toLowerCase() === s.defaultDomain?.toLowerCase()) || domainIds[0] };
            }),
    };
}

export async function redeemLoginCode(body: Record<string, any>, config: Config) {
    if (body.client_id !== 'classflow' || body.grant_type !== 'authorization_code' || !config.callbacks.includes(body.redirect_uri)
        || typeof body.code !== 'string' || !/^[\w-]{43}$/.test(body.code)
        || typeof body.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)) throw new ClassFlowCodeError();
    const row = await codes.findOneAndDelete({
        _id: digest(body.code).toString('hex'), challenge: digest(body.code_verifier).toString('base64url'),
        callback: body.redirect_uri, expiresAt: { $gt: new Date() },
    });
    if (!row) throw new ClassFlowCodeError();
    const identity = await getClassFlowTeacher(row.uid);
    if (identity.session_version !== row.version) throw new ClassFlowCodeError();
    if (identity.cohort === 'existing') {
        await user.coll.updateOne({ _id: row.uid, classFlowPromptSeenAt: { $exists: false } },
            { $set: { classFlowPromptSeenAt: new Date() } });
    }
    return identity;
}

export async function apply(ctx: Context) {
    await ctx.db.ensureIndexes(codes, { key: { expiresAt: 1 }, name: 'expire', expireAfterSeconds: 0 });
}
