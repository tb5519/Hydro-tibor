import type { DomainDoc } from '../interface';
import { BUILTIN_ROLES, PERM, PRIV } from '../model/builtin';
import domain from '../model/domain';
import user from '../model/user';
import workspace from '../model/workspace';
import { inAssignedTeachingWorkspace } from '../service/layers/workspace';
import type { Handler } from '../service/server';
import { isPlatformOwnerAccount } from './platform_owner';

type ManagedDomain = Pick<DomainDoc, '_id' | 'name' | 'avatar' | 'workspaceId' | 'domainType'>;
const projection = { _id: 1, name: 1, avatar: 1, workspaceId: 1, domainType: 1 };
const requested = new WeakMap<Handler, Promise<ManagedDomain[]>>();

export function canUseDomainSettings(h: Handler) {
    if (h.user._id <= 1 || h.session.sudoUid || !h.user.hasPriv(PRIV.PRIV_USER_PROFILE)) return false;
    try {
        return (h.user.scope & BigInt(h.session.scope ?? h.user.scope) & PERM.PERM_EDIT_DOMAIN) === PERM.PERM_EDIT_DOMAIN;
    } catch { return false; }
}

async function list(h: Handler): Promise<ManagedDomain[]> {
    if (!canUseDomainSettings(h)) return [];
    if (isPlatformOwnerAccount(h.user)) return domain.coll.find({}).project<ManagedDomain>(projection).sort({ _id: 1 }).toArray();
    const uid = h.user._id;
    const memberships = await domain.collUser.find({ uid })
        .project<{ domainId: string, role?: string, roleSource?: string, join?: boolean, blockedByStudentManagement?: boolean }>({
            domainId: 1, role: 1, roleSource: 1, join: 1, blockedByStudentManagement: 1,
        }).toArray();
    const membershipsByDomain = new Map(memberships.map(m => [m.domainId, m]));
    const joined = memberships.filter(m => m.join && !m.blockedByStudentManagement && m.roleSource !== 'workspace');
    const candidates = await domain.coll.find({
        $or: [{ owner: uid }, { createdBy: uid }, { _id: { $in: joined.map(m => m.domainId) } }],
    }).project<DomainDoc>({ ...projection, roles: 1, owner: 1, createdBy: 1 }).sort({ _id: 1 }).toArray();
    if (!candidates.length) return [];
    const scopeIds = [...new Set(candidates.map(d => workspace.resolveDomainWorkspaceId(d)))];
    const [staff, active] = await Promise.all([
        workspace.collMember.find({ uid, workspaceId: { $in: scopeIds } }).project<{ workspaceId: string, status: string }>({
            workspaceId: 1, status: 1,
        }).toArray(),
        workspace.isEnabled() ? workspace.coll.distinct('_id', { _id: { $in: scopeIds }, status: 'active' }) : null,
    ]);
    const staffByScope = new Map(staff.map(m => [m.workspaceId, m.status]));
    return candidates.filter((d) => {
        const scope = workspace.resolveDomainWorkspaceId(d);
        const membership = membershipsByDomain.get(d._id);
        if (membership?.blockedByStudentManagement || staffByScope.get(scope) === 'disabled') return false;
        if (active && scope !== workspace.LEGACY_WORKSPACE_ID && !active.includes(scope)) return false;
        if (d.owner === uid || d.createdBy === uid) return true;
        if (!membership?.join || membership.roleSource === 'workspace') return false;
        const role = membership.role || 'default';
        // Old workspaces granted root to every teacher automatically. Only an explicit grant counts here.
        if (!membership.roleSource && role === 'root' && scope !== workspace.LEGACY_WORKSPACE_ID && staffByScope.has(scope)) return false;
        return (BigInt(d.roles?.[role] ?? BUILTIN_ROLES[role] ?? 0) & PERM.PERM_EDIT_DOMAIN) === PERM.PERM_EDIT_DOMAIN;
    }).map(({ _id, name, avatar, workspaceId, domainType }) => ({ _id, name, avatar, workspaceId, domainType }));
}

/** The menu and editor share one scoped lookup per HTTP request. Mutations get a fresh lookup. */
export function teacherManagedDomains(h: Handler) {
    if (!requested.has(h)) requested.set(h, list(h));
    return requested.get(h)!;
}

export async function canManageAnyDomain(h: Handler) {
    if (!canUseDomainSettings(h)) return false;
    return isPlatformOwnerAccount(h.user) || (await teacherManagedDomains(h)).length > 0;
}

// The advanced tools live in the classroom itself and retain its normal entry and editing requirements.
export async function canOpenNativeDomainTools(h: Handler, target: DomainDoc) {
    const account = await user.getById(target._id, h.user._id, h.user.scope);
    if (!account?.hasPerm(PERM.PERM_EDIT_DOMAIN) || (!account.hasPerm(PERM.PERM_VIEW) && !account.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN))) return false;
    if (workspace.isPlatformAdmin(h.user._id)) return true;
    if (account._dudoc?.blockedByStudentManagement && account._dudoc.join === false) return false;
    return !workspace.isEnabled() || inAssignedTeachingWorkspace(await workspace.getAssignedWorkspaceIds(h.user._id),
        workspace.resolveDomainWorkspaceId(target));
}
