import { AccessDeniedError, CsrfTokenError, ValidationError, VerifyPasswordError } from '../error';
import type { DomainDoc } from '../interface';
import { classFlowDeliveryFields } from '../model/classflow_delivery';
import { PERM, PRIV } from '../model/builtin';
import domain from '../model/domain';
import * as oplog from '../model/oplog';
import user from '../model/user';
import workspace from '../model/workspace';
import type { Handler } from '../service/server';
import { randomstring } from '../utils';
import { withDomainMembershipRemoval } from './domain_membership';

export function hasStudentUsernameSession(h: Handler) {
    return !!h.session._id && h.session.uid === h.user._id && !h.session.sudoUid
        && h.session.scope === PERM.PERM_ALL.toString() && h.user.hasPriv(PRIV.PRIV_USER_PROFILE);
}

export function checkStudentUsernameRequest(h: Handler) {
    if (!hasStudentUsernameSession(h)) throw new AccessDeniedError();
    const { origin, referer, 'sec-fetch-site': site } = h.request.headers;
    if (site && site !== 'same-origin') throw new CsrfTokenError();
    let source: string;
    try {
        source = typeof origin === 'string' ? origin : new URL(referer).origin;
    } catch { throw new CsrfTokenError(); }
    if (source !== `https://${h.request.host}`
        && !(h.context.protocol === 'http' && source === `http://${h.request.host}`)) throw new CsrfTokenError();
}

export async function renameClassroomStudent(handler: Handler, workspaceId: string, uid: number, uname: string, classroomId?: string) {
    checkStudentUsernameRequest(handler);
    const allowed = async () => uid !== handler.user._id && (await workspace.renameableStudents(workspaceId, [uid], classroomId)).has(uid);
    if (!await allowed()) throw new AccessDeniedError();
    return withDomainMembershipRemoval([uid], [], async () => {
        if (!await allowed()) throw new AccessDeniedError();
        const current = await user.coll.findOne({ _id: uid }, { projection: { uname: 1 } });
        if (!current) throw new AccessDeniedError();
        if (current.uname !== uname) {
            await user.renameStudent(uid, uname);
            await oplog.log(handler, 'student.renameUsername', { workspaceId, classroomId, uid, previousUname: current.uname, uname });
        }
        return current.uname;
    }, 'uid');
}

export async function createClassroomStudent(handler: Handler, classroom: DomainDoc, account: {
    uname: string; password: string; verifyPassword: string; displayName: string; mail?: string; studentLevel?: number;
}, workspaceId = classroom.workspaceId) {
    if (account.password !== account.verifyPassword) throw new VerifyPasswordError();
    const displayName = account.displayName.trim();
    if (!displayName || displayName.length > 64) throw new ValidationError('displayName');
    const mail = account.mail?.trim() || `${randomstring(12)}@invalid.local`;
    const uid = await user.createInDomain(classroom._id, mail, account.uname, account.password);
    await domain.setUserInDomain(classroom._id, uid, { join: true, role: 'default', displayName });
    if (workspaceId) await workspace.addStudent(workspaceId, uid, handler.user._id);
    await user.setById(uid, {
        defaultDomain: classroom._id, cppEditorMode: 'proficient', studentLevel: account.studentLevel ?? 1,
        ...classFlowDeliveryFields(handler),
    });
    return uid;
}
