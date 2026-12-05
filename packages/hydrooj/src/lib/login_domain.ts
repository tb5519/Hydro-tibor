import { PERM, PRIV } from '../model/builtin';
import domain from '../model/domain';
import user, { type User } from '../model/user';
import workspace from '../model/workspace';
import type { Handler } from '../service/server';
import { isPlatformOwnerAccount } from './platform_owner';

export async function getDefaultDomainLoginRedirect(handler: Handler, udoc: User) {
    if (workspace.isPlatformAdmin(udoc._id) && !isPlatformOwnerAccount(udoc)) return handler.url('platform_dashboard');
    const workspaceEnabled = workspace.isEnabled();
    const [joined, assignedWorkspaceIds] = await Promise.all([
        domain.getJoinedByUser(udoc._id),
        workspaceEnabled && udoc._id > 1 ? workspace.getAssignedWorkspaceIds(udoc._id) : Promise.resolve(null),
    ]);
    const visible = joined.filter((ddoc) => {
        if (assignedWorkspaceIds === null) return true;
        const workspaceId = workspace.resolveDomainWorkspaceId(ddoc);
        return assignedWorkspaceIds.length
            ? assignedWorkspaceIds.includes(workspaceId)
            : workspaceId === workspace.LEGACY_WORKSPACE_ID;
    }).sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    const accessible = new Map<string, boolean>();
    async function canEnter(domainId: string) {
        if (!accessible.has(domainId)) {
            const scopedUser = await user.getById(domainId, udoc._id);
            const membership = scopedUser?._dudoc;
            const blocked = membership?.join === false && membership.blockedByStudentManagement;
            accessible.set(domainId, !!scopedUser && !blocked
                && (scopedUser.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN) || scopedUser.hasPerm(PERM.PERM_VIEW)));
        }
        return accessible.get(domainId);
    }
    const defaultDomain = typeof udoc._udoc.defaultDomain === 'string' ? udoc._udoc.defaultDomain.trim() : '';
    if (defaultDomain) {
        const ddoc = await domain.get(defaultDomain);
        if (ddoc && visible.some((item) => item._id === ddoc._id) && await canEnter(ddoc._id)) {
            return handler.url('homepage', { domainId: ddoc._id });
        }
    }
    if (workspaceEnabled) {
        const assignedWorkspace = await workspace.getPrimaryForUser(udoc._id);
        if (assignedWorkspace) {
            return handler.url('workspace_dashboard', { workspaceCode: assignedWorkspace.code });
        }
        const studentWorkspace = await workspace.getPrimaryForStudent(udoc._id);
        if (studentWorkspace) {
            const domains = await workspace.getDomains(studentWorkspace._id);
            const workspaceDomains = new Set(domains.map((item) => item._id));
            for (const ddoc of visible.filter((item) => workspaceDomains.has(item._id))) {
                // eslint-disable-next-line no-await-in-loop
                if (await canEnter(ddoc._id)) return handler.url('homepage', { domainId: ddoc._id });
            }
        }
    }
    // Legacy learners may have no workspace record or a stale saved default.
    // Never send them back to the login page's domain without checking access.
    for (const ddoc of visible) {
        // eslint-disable-next-line no-await-in-loop
        if (await canEnter(ddoc._id)) return handler.url('homepage', { domainId: ddoc._id });
    }
    return '';
}

/** Select a landing page only for the neutral root of a remembered session. */
export async function getRootDomainRedirect(handler: Handler, workspaceAllowed = true) {
    const currentUser = handler.user as User;
    if (!currentUser || currentUser._id <= 0 || handler.request.websocket
        || !['GET', 'HEAD'].includes(handler.request.method.toUpperCase())
        || handler.context.originalPath !== '/') return '';

    const membership = currentUser._dudoc;
    const joined = membership?.join === true && membership.domainId === handler.domain?._id;
    const canView = currentUser.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN) || currentUser.hasPerm(PERM.PERM_VIEW);
    if (workspaceAllowed && joined && canView) return '';
    return getDefaultDomainLoginRedirect(handler, currentUser);
}
