import { ValidationError, VerifyPasswordError } from '../error';
import type { DomainDoc } from '../interface';
import { classFlowDeliveryFields } from '../model/classflow_delivery';
import domain from '../model/domain';
import user from '../model/user';
import workspace from '../model/workspace';
import type { Handler } from '../service/server';
import { randomstring } from '../utils';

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
