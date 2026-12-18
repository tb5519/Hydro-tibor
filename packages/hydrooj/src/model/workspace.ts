import { Filter } from 'mongodb';
import { Context } from '../context';
import type {
    DomainDoc, WorkspaceDoc, WorkspaceMemberDoc, WorkspaceRole, WorkspaceStatus,
} from '../interface';
import db from '../service/db';
import { BUILTIN_ROLES, DOMAIN_PERMISSION_PLACEHOLDER_INDEX, PERM, PRIV } from './builtin';
import domain from './domain';
import system from './system';

export const LEGACY_WORKSPACE_ID = 'tang';
export const LEGACY_WORKSPACE_NAME = '唐老师工作区';

const coll = db.collection('workspace');
const collMember = db.collection('workspace.member');
const collStudent = db.collection('workspace.student');
const collUser = db.collection('user');

function normalizeCode(code: string) {
    return code.trim().toLowerCase();
}

class WorkspaceModel {
    static coll = coll;
    static collMember = collMember;
    static collStudent = collStudent;
    static LEGACY_WORKSPACE_ID = LEGACY_WORKSPACE_ID;
    private static legacyOwnerUid = 0;

    static isEnabled() {
        return system.get('workspace.enabled') === true;
    }

    static canCreateTeacherWorkspace() {
        return WorkspaceModel.isEnabled() && system.get('workspace.newTeacherEnabled') === true;
    }

    static isPlatformAdmin(uid: number) {
        const configured = system.get('workspace.platformAdminUids');
        return WorkspaceModel.isEnabled()
            && Array.isArray(configured)
            && configured.some((item) => Number(item) === uid);
    }

    static isLegacyOwner(uid: number) {
        return WorkspaceModel.isEnabled() && WorkspaceModel.legacyOwnerUid > 1
            && uid === WorkspaceModel.legacyOwnerUid;
    }

    static resolveDomainWorkspaceId(ddoc?: Pick<DomainDoc, 'workspaceId'> | null) {
        return ddoc?.workspaceId || LEGACY_WORKSPACE_ID;
    }

    static getDomainQuery(workspaceId: string): Filter<DomainDoc> {
        if (workspaceId === LEGACY_WORKSPACE_ID) {
            return {
                $or: [
                    { workspaceId: LEGACY_WORKSPACE_ID },
                    { workspaceId: { $exists: false } },
                ],
            };
        }
        return { workspaceId };
    }

    static async getLegacyWorkspace(): Promise<WorkspaceDoc> {
        const systemDomain = await domain.get('system');
        const legacyOwner = await domain.coll.aggregate<{ _id: number }>([
            {
                $match: {
                    $and: [
                        WorkspaceModel.getDomainQuery(LEGACY_WORKSPACE_ID),
                        { _id: { $ne: 'system' }, owner: { $gt: 1 } },
                    ],
                },
            },
            { $group: { _id: '$owner', domainCount: { $sum: 1 } } },
            { $sort: { domainCount: -1, _id: 1 } },
            { $limit: 1 },
        ]).next();
        const now = new Date(0);
        const ownerUid = legacyOwner?._id || systemDomain?.owner || 1;
        WorkspaceModel.legacyOwnerUid = ownerUid;
        return {
            _id: LEGACY_WORKSPACE_ID,
            code: LEGACY_WORKSPACE_ID,
            name: LEGACY_WORKSPACE_NAME,
            ownerUid,
            status: 'active',
            legacy: true,
            createdAt: now,
            updatedAt: now,
        };
    }

    static async get(workspaceIdOrCode: string): Promise<WorkspaceDoc | null> {
        const key = normalizeCode(workspaceIdOrCode);
        const stored = await coll.findOne({ $or: [{ _id: key }, { code: key }] });
        if (stored) return stored;
        if (key === LEGACY_WORKSPACE_ID) return WorkspaceModel.getLegacyWorkspace();
        return null;
    }

    static async list(): Promise<WorkspaceDoc[]> {
        const stored = await coll.find().sort({ createdAt: 1, _id: 1 }).toArray();
        if (stored.some((item) => item._id === LEGACY_WORKSPACE_ID)) return stored;
        return [await WorkspaceModel.getLegacyWorkspace(), ...stored];
    }

    static async create(code: string, name: string, ownerUid: number): Promise<WorkspaceDoc> {
        const normalizedCode = normalizeCode(code);
        if (!/^[a-z][a-z0-9-]{2,31}$/.test(normalizedCode) || normalizedCode === LEGACY_WORKSPACE_ID) {
            throw new Error('Invalid workspace code');
        }
        const existing = await WorkspaceModel.get(normalizedCode);
        if (existing) throw new Error('Workspace already exists');
        const now = new Date();
        const workspace: WorkspaceDoc = {
            _id: normalizedCode,
            code: normalizedCode,
            name: name.trim(),
            ownerUid,
            status: 'active',
            createdAt: now,
            updatedAt: now,
        };
        await coll.insertOne(workspace);
        await collMember.updateOne(
            { workspaceId: workspace._id, uid: ownerUid },
            {
                $set: {
                    role: 'owner',
                    status: 'active',
                },
                $setOnInsert: { createdAt: now },
            },
            { upsert: true },
        );
        return workspace;
    }

    static async setStatus(workspaceId: string, status: WorkspaceStatus) {
        return coll.updateOne({ _id: workspaceId }, { $set: { status, updatedAt: new Date() } });
    }

    static async addMember(workspaceId: string, uid: number, role: WorkspaceRole = 'teacher') {
        return collMember.updateOne(
            { workspaceId, uid },
            {
                $set: { role, status: 'active' },
                $setOnInsert: { createdAt: new Date() },
            },
            { upsert: true },
        );
    }

    static async disableMember(workspaceId: string, uid: number) {
        return collMember.updateOne(
            { workspaceId, uid, role: { $ne: 'owner' } },
            { $set: { status: 'disabled' } },
        );
    }

    static async getMember(workspaceId: string, uid: number): Promise<WorkspaceMemberDoc | null> {
        const workspace = await WorkspaceModel.get(workspaceId);
        if (!workspace) return null;
        if (workspace.legacy && uid === workspace.ownerUid) {
            return {
                workspaceId: workspace._id,
                uid,
                role: 'owner',
                status: 'active',
                createdAt: new Date(0),
            };
        }
        return collMember.findOne({ workspaceId: workspace._id, uid, status: 'active' });
    }

    static async getPrimaryForUser(uid: number): Promise<WorkspaceDoc | null> {
        const memberships = await collMember.find({
            uid,
            workspaceId: { $ne: LEGACY_WORKSPACE_ID },
            status: 'active',
        }).sort({ createdAt: 1, workspaceId: 1 }).toArray();
        if (!memberships.length) return null;
        const workspaces = await coll.find({
            _id: { $in: memberships.map((item) => item.workspaceId) },
            status: 'active',
        }).toArray();
        const workspaceMap = new Map(workspaces.map((item) => [item._id, item]));
        return memberships.map((item) => workspaceMap.get(item.workspaceId)).find(Boolean) || null;
    }

    static async getMembers(workspaceId: string): Promise<WorkspaceMemberDoc[]> {
        const workspace = await WorkspaceModel.get(workspaceId);
        if (!workspace) return [];
        if (workspace.legacy) {
            return [{
                workspaceId: workspace._id,
                uid: workspace.ownerUid,
                role: 'owner',
                status: 'active',
                createdAt: new Date(0),
            }];
        }
        return collMember.find({ workspaceId: workspace._id, status: 'active' })
            .sort({ role: 1, createdAt: 1, uid: 1 })
            .toArray();
    }

    static async addStudent(workspaceId: string, uid: number, createdBy: number) {
        return collStudent.updateOne(
            { workspaceId, uid },
            {
                $set: { status: 'active', createdBy },
                $setOnInsert: { joinedAt: new Date() },
            },
            { upsert: true },
        );
    }

    static async disableStudent(workspaceId: string, uid: number) {
        return collStudent.updateOne(
            { workspaceId, uid },
            { $set: { status: 'disabled' } },
        );
    }

    static async getPrimaryForStudent(uid: number): Promise<WorkspaceDoc | null> {
        const students = await collStudent.find({
            uid,
            workspaceId: { $ne: LEGACY_WORKSPACE_ID },
            status: 'active',
        }).sort({ joinedAt: 1, workspaceId: 1 }).toArray();
        if (!students.length) return null;
        const workspaces = await coll.find({
            _id: { $in: students.map((item) => item.workspaceId) },
            status: 'active',
        }).toArray();
        const workspaceMap = new Map(workspaces.map((item) => [item._id, item]));
        return students.map((item) => workspaceMap.get(item.workspaceId)).find(Boolean) || null;
    }

    static async getAssignedWorkspaceIds(uid: number) {
        const [memberWorkspaceIds, studentWorkspaceIds, joinedDomainIds] = await Promise.all([
            collMember.distinct('workspaceId', {
                uid, workspaceId: { $ne: LEGACY_WORKSPACE_ID }, status: 'active',
            }),
            collStudent.distinct('workspaceId', {
                uid, workspaceId: { $ne: LEGACY_WORKSPACE_ID }, status: 'active',
            }),
            domain.collUser.distinct('domainId', { uid, join: true }),
        ]);
        const assignedDomains = joinedDomainIds.length
            ? await domain.coll.find({
                _id: { $in: joinedDomainIds },
                workspaceId: { $exists: true, $ne: LEGACY_WORKSPACE_ID },
            }).project<{ workspaceId?: string }>({ workspaceId: 1 }).toArray()
            : [];
        return Array.from(new Set([
            ...memberWorkspaceIds,
            ...studentWorkspaceIds,
            ...assignedDomains.map((item) => item.workspaceId).filter(Boolean),
        ]));
    }

    static async isAssignedToOtherWorkspace(uid: number, workspaceId: string) {
        return (await WorkspaceModel.getAssignedWorkspaceIds(uid)).some((item) => item !== workspaceId);
    }

    static async canCreateStudentInDomain(uid: number, classroom: Pick<DomainDoc, '_id' | 'workspaceId' | 'owner' | 'roles'>) {
        const workspaceId = WorkspaceModel.resolveDomainWorkspaceId(classroom);
        const [space, account] = await Promise.all([
            WorkspaceModel.get(workspaceId), collUser.findOne({ _id: uid }, { projection: { priv: 1, accountDisabled: 1 } }),
        ]);
        if (!space || space.status !== 'active' || !account || account.accountDisabled || !(account.priv & PRIV.PRIV_USER_PROFILE)) return false;
        const platformAdmin = WorkspaceModel.isPlatformAdmin(uid);
        if (workspaceId !== LEGACY_WORKSPACE_ID) {
            if (!WorkspaceModel.isEnabled()) return false;
            const member = await WorkspaceModel.getMember(workspaceId, uid);
            return platformAdmin || ['owner', 'admin', 'teacher'].includes(member?.role || '');
        }
        if (platformAdmin) return true;
        if (await WorkspaceModel.isAssignedToOtherWorkspace(uid, workspaceId)) return false;
        const member = await collMember.findOne({ workspaceId, uid });
        if (member && (member.status !== 'active' || member.role === 'assistant')) return false;
        if (account.priv === PRIV.PRIV_ALL || (WorkspaceModel.isEnabled() && (space.ownerUid === uid || member))) return true;
        if (classroom._id === 'system') return false;
        if (classroom.owner === uid) return true;
        const joined = await domain.collUser.findOne({ domainId: classroom._id, uid, join: true, blockedByStudentManagement: { $ne: true } });
        if (!joined) return false;
        const role = joined.role || 'default';
        return !!(BigInt(classroom.roles?.[role] ?? BUILTIN_ROLES[role] ?? 0) & PERM.PERM_EDIT_DOMAIN);
    }

    static async getStudentSwitchDomain(actorUid: number, uid: number, currentDomain: Pick<DomainDoc, '_id' | 'workspaceId'>) {
        return WorkspaceModel.getStudentAdministrationDomain(actorUid, uid, currentDomain, false);
    }

    static async canManageLegacyStudentAccount(actorUid: number, uid: number) {
        // The legacy roster includes ordinary learners whose only joined classroom is "system".
        return !!await WorkspaceModel.getStudentAdministrationDomain(actorUid, uid, { _id: 'system' }, true);
    }

    /** Scope an account-level rename to ordinary students from the actor's roster. */
    static async renameableStudents(workspaceId: string, uids: number[], classroomId?: string, includeSystem = false) {
        const candidates = [...new Set(uids)].filter(uid => uid > 1 && !WorkspaceModel.isPlatformAdmin(uid));
        if (!candidates.length) return new Set<number>();
        const uid = { $in: candidates };
        const [accounts, staff, registrations, ownedDomains, memberships] = await Promise.all([
            collUser.find({ _id: uid }).project<{ _id: number; priv: number }>({ priv: 1 }).toArray(),
            collMember.distinct('uid', { uid }),
            collStudent.distinct('uid', { uid, $or: [
                { workspaceId, status: 'disabled' },
                { workspaceId: { $nin: [workspaceId, LEGACY_WORKSPACE_ID] }, status: 'active' },
            ] }),
            domain.coll.distinct('owner', { owner: uid }),
            domain.collUser.find({ uid, join: true }).project<{
                uid: number; domainId: string; role?: string; blockedByStudentManagement?: boolean;
            }>({ uid: 1, domainId: 1, role: 1, blockedByStudentManagement: 1 }).toArray(),
        ]);
        const allowed = new Set(accounts
            .filter(account => (account.priv & PRIV.PRIV_USER_PROFILE) && !(account.priv & ~PRIV.PRIV_DEFAULT))
            .map(account => account._id));
        for (const excludedUid of [...staff, ...registrations, ...ownedDomains]) allowed.delete(excludedUid);
        if (!allowed.size) return allowed;
        const classrooms = await domain.coll.find({ _id: { $in: [...new Set(memberships.map(item => item.domainId))] } })
            .project<Pick<DomainDoc, '_id' | 'workspaceId' | 'roles'>>({ workspaceId: 1, roles: 1 }).toArray();
        const classroomsById = new Map(classrooms.map(classroom => [classroom._id, classroom]));
        const permitted = new Set<number>();
        const legacyRoleFormBit = 1n << BigInt(DOMAIN_PERMISSION_PLACEHOLDER_INDEX);
        for (const membership of memberships) {
            const classroom = classroomsById.get(membership.domainId);
            if (!classroom || !allowed.has(membership.uid)) continue;
            const role = membership.role || 'default';
            const permissions = BigInt(classroom.roles?.[role] ?? BUILTIN_ROLES[role] ?? 0);
            const inWorkspace = WorkspaceModel.resolveDomainWorkspaceId(classroom) === workspaceId;
            // Every account joins "system" when created. That technical membership alone grants no scoped rename access.
            if ((permissions & ~(PERM.PERM_DEFAULT | legacyRoleFormBit)) || (!inWorkspace && classroom._id !== 'system')) {
                allowed.delete(membership.uid);
            } else if (inWorkspace && !membership.blockedByStudentManagement && (permissions & PERM.PERM_VIEW)
                && (classroomId ? classroom._id === classroomId : includeSystem || classroom._id !== 'system')) {
                permitted.add(membership.uid);
            }
        }
        return new Set([...permitted].filter(uid => allowed.has(uid)));
    }

    /** Both actions affect the whole account, including its permissions in other classrooms. */
    private static async getStudentAdministrationDomain(
        actorUid: number, uid: number, currentDomain: Pick<DomainDoc, '_id' | 'workspaceId'>, includeSystemRoster: boolean,
    ) {
        const workspaceId = WorkspaceModel.resolveDomainWorkspaceId(currentDomain);
        if (uid <= 1 || uid === actorUid || WorkspaceModel.isPlatformAdmin(uid)) return null;
        const [admin, target, space, actorSpaces, otherWorkspace, staff, registration, owner, memberships] = await Promise.all([
            collUser.findOne({ _id: actorUid }, { projection: { priv: 1 } }),
            collUser.findOne({ _id: uid }, { projection: { priv: 1 } }), WorkspaceModel.get(workspaceId),
            WorkspaceModel.getAssignedWorkspaceIds(actorUid), WorkspaceModel.isAssignedToOtherWorkspace(uid, workspaceId),
            collMember.findOne({ uid, status: 'active' }, { projection: { _id: 1 } }),
            collStudent.findOne({ uid, workspaceId }, { projection: { status: 1 } }),
            domain.coll.findOne({ owner: uid }, { projection: { _id: 1 } }),
            domain.collUser.find({ uid, join: true }).project<{ domainId: string; role?: string; blockedByStudentManagement?: boolean }>({
                domainId: 1, role: 1, blockedByStudentManagement: 1,
            }).toArray(),
        ]);
        if (!(admin?.priv & PRIV.PRIV_EDIT_SYSTEM) || !(target?.priv & PRIV.PRIV_USER_PROFILE)
            || (target.priv & ~PRIV.PRIV_DEFAULT) || space?.status !== 'active' || space.ownerUid === uid
            || otherWorkspace || staff || registration?.status === 'disabled' || owner) return null;
        if (!WorkspaceModel.isPlatformAdmin(actorUid)
            && !(actorSpaces.length ? actorSpaces.includes(workspaceId) : workspaceId === LEGACY_WORKSPACE_ID)) return null;
        if (workspaceId !== LEGACY_WORKSPACE_ID && !WorkspaceModel.isPlatformAdmin(actorUid)
            && !await WorkspaceModel.getMember(workspaceId, actorUid)) return null;
        const joined = new Map(memberships.map((item) => [item.domainId, item]));
        const classrooms = await domain.coll.find({ _id: { $in: [...joined.keys()] } })
            .project<Pick<DomainDoc, '_id' | 'workspaceId' | 'roles'>>({ workspaceId: 1, roles: 1 }).toArray();
        // Older releases persisted the empty-role form marker alongside real permissions.
        const legacyRoleFormBit = 1n << BigInt(DOMAIN_PERMISSION_PLACEHOLDER_INDEX);
        let destination: string | null = null;
        for (const classroom of classrooms) {
            const membership = joined.get(classroom._id);
            const role = membership.role || 'default';
            const perm = BigInt(classroom.roles?.[role] ?? BUILTIN_ROLES[role] ?? 0);
            if (perm & ~(PERM.PERM_DEFAULT | legacyRoleFormBit)) return null;
            if (membership.blockedByStudentManagement) continue;
            if (classroom._id === 'system') {
                if ((includeSystemRoster || registration?.status === 'active') && (perm & PERM.PERM_VIEW)) destination ||= 'system';
                continue;
            }
            if (WorkspaceModel.resolveDomainWorkspaceId(classroom) !== workspaceId) return null;
            if ((perm & PERM.PERM_VIEW) && (!destination || destination === 'system' || classroom._id === currentDomain._id)) {
                destination = classroom._id;
            }
        }
        return destination;
    }

    static async getExcludedLegacyUids() {
        const modernDomainIds = await domain.coll.distinct('_id', {
            workspaceId: { $exists: true, $ne: LEGACY_WORKSPACE_ID },
        });
        const [memberUids, studentUids, modernDomainUids] = await Promise.all([
            collMember.distinct('uid', { workspaceId: { $ne: LEGACY_WORKSPACE_ID }, status: 'active' }),
            collStudent.distinct('uid', { workspaceId: { $ne: LEGACY_WORKSPACE_ID }, status: 'active' }),
            modernDomainIds.length
                ? domain.collUser.distinct('uid', {
                    domainId: { $in: modernDomainIds }, uid: { $gt: 1 }, join: true,
                })
                : Promise.resolve([] as number[]),
        ]);
        return new Set([...memberUids, ...studentUids, ...modernDomainUids]);
    }

    static async getDomains(workspaceId: string) {
        return domain.getMulti(WorkspaceModel.getDomainQuery(workspaceId))
            .project<DomainDoc>({ _id: 1, name: 1, owner: 1, avatar: 1, workspaceId: 1, domainType: 1 })
            .sort({ _id: 1 })
            .toArray();
    }

    static async getStats(workspaceId: string) {
        const domains = await WorkspaceModel.getDomains(workspaceId);
        const domainIds = domains.map((item) => item._id);
        const [candidateUids, members, excludedLegacyUids] = await Promise.all([
            domainIds.length
                ? domain.collUser.distinct('uid', { domainId: { $in: domainIds }, uid: { $gt: 1 }, join: true })
                : Promise.resolve([] as number[]),
            WorkspaceModel.getMembers(workspaceId),
            workspaceId === LEGACY_WORKSPACE_ID
                ? WorkspaceModel.getExcludedLegacyUids()
                : Promise.resolve(new Set<number>()),
        ]);
        const memberUids = new Set(members.map((item) => item.uid));
        const accounts = candidateUids.length
            ? await collUser.find({ _id: { $in: candidateUids } }).project({ _id: 1, priv: 1 }).toArray()
            : [];
        const studentUids = accounts.filter((item) => (
            (item.priv & PRIV.PRIV_USER_PROFILE)
            && !(item.priv & PRIV.PRIV_EDIT_SYSTEM)
            && !memberUids.has(item._id)
            && !excludedLegacyUids.has(item._id)
        )).map((item) => item._id);
        return {
            domainCount: domains.length,
            studentCount: studentUids.length,
            teacherCount: members.length,
        };
    }
}

export async function apply(_ctx: Context) {
    await WorkspaceModel.getLegacyWorkspace();
    await Promise.all([
        db.ensureIndexes(
            coll,
            { key: { code: 1 }, name: 'code', unique: true },
            { key: { status: 1, createdAt: 1 }, name: 'status_createdAt' },
        ),
        db.ensureIndexes(
            collMember,
            { key: { workspaceId: 1, uid: 1 }, name: 'workspace_uid', unique: true },
            { key: { uid: 1, status: 1 }, name: 'uid_status' },
        ),
        db.ensureIndexes(
            collStudent,
            { key: { workspaceId: 1, uid: 1 }, name: 'workspace_uid', unique: true },
            { key: { uid: 1, status: 1 }, name: 'uid_status' },
        ),
    ]);
}

export default WorkspaceModel;
global.Hydro.model.workspace = WorkspaceModel;
