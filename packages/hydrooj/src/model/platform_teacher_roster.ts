import type { DomainDoc, WorkspaceDoc } from '../interface';
import { BUILTIN_ROLES, PERM, PRIV } from './builtin';
import domain from './domain';
import user from './user';
import workspace from './workspace';

export async function platformTeacherRoster(): Promise<Map<number, string>> {
    const legacy = workspace.LEGACY_WORKSPACE_ID;
    const [spaces, classrooms] = await Promise.all([
        workspace.coll.find({}).project<Pick<WorkspaceDoc, '_id' | 'ownerUid' | 'status'>>({ ownerUid: 1, status: 1 }).toArray(),
        domain.coll.find(workspace.getDomainQuery(legacy)).project<Pick<DomainDoc, '_id' | 'owner' | 'roles'>>({ owner: 1, roles: 1 }).toArray(),
    ]);
    const active = spaces.filter((space) => space.status === 'active');
    const activeIds = new Set(active.map((space) => space._id));
    // The original installation may have domains and staff without a workspace document.
    if (!spaces.some((space) => space._id === legacy)) activeIds.add(legacy);
    const teachers = new Set(active.map((space) => space.ownerUid).filter((uid) => uid > 1));
    const staff = await workspace.collMember.distinct('uid', {
        workspaceId: { $in: [...activeIds] }, status: 'active', role: { $in: ['owner', 'admin', 'teacher'] }, uid: { $gt: 1 },
    });
    for (const uid of staff) teachers.add(uid);

    if (activeIds.has(legacy) && classrooms.length) {
        const roleQueries = classrooms.map((room) => {
            const roles = Object.entries({ ...BUILTIN_ROLES, ...room.roles })
                .filter(([role, perm]) => role !== 'guest' && !!(BigInt(perm) & PERM.PERM_EDIT_DOMAIN))
                .map(([role]) => role);
            // Before named roles, a missing membership role meant "default".
            return { domainId: room._id, role: { $in: roles.includes('default') ? [...roles, null] : roles } };
        });
        const [editors, assignedElsewhere, ineligibleMembers, learners] = await Promise.all([
            domain.collUser.distinct('uid', { $or: roleQueries, uid: { $gt: 1 }, join: true, blockedByStudentManagement: { $ne: true } }),
            workspace.getExcludedLegacyUids(),
            workspace.collMember.distinct('uid', { workspaceId: legacy, $or: [{ status: 'disabled' }, { role: 'assistant' }] }),
            workspace.collStudent.distinct('uid', { workspaceId: legacy, status: 'active' }),
        ]);
        const excluded = new Set([...assignedElsewhere, ...ineligibleMembers, ...learners]);
        for (const uid of [...editors, ...classrooms.map((room) => room.owner)]) {
            if (uid > 1 && !excluded.has(uid)) teachers.add(uid);
        }
    }
    if (!teachers.size) return new Map();
    const accounts = await user.coll.find({ _id: { $in: [...teachers] }, accountDisabled: { $ne: true } })
        .project<{ _id: number, uname: string, displayName?: string, priv: number }>({ uname: 1, displayName: 1, priv: 1 }).toArray();
    const roster = new Map<number, string>();
    for (const account of accounts) {
        // Full administrators also have the judge bit. Dedicated judge accounts do not teach.
        if (!(account.priv & PRIV.PRIV_USER_PROFILE) || ((account.priv & PRIV.PRIV_JUDGE) && !(account.priv & PRIV.PRIV_EDIT_SYSTEM))) continue;
        roster.set(account._id, account.displayName || account.uname || String(account._id));
    }
    return roster;
}
