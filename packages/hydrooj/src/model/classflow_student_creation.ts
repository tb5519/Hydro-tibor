import { randomUUID } from 'crypto';
import { CreateError as createErrorClass, UserAlreadyExistError, UserFacingError } from '../error';
import type { ClassFlowStudentOrigin } from '../interface';
import { classFlowServiceUrl, requireClassFlowConfig } from './classflow';
import { deliverClassFlowRosters } from './classflow_delivery';
import user from './user';

const LookupError = createErrorClass('ClassFlowStudentLookupError', UserFacingError, '暂时无法读取 ClassFlow 学员，请稍后重试。', 503);
export const TargetChanged = createErrorClass('ClassFlowStudentTargetChanged', UserFacingError, '该学员已对应、已忽略或已移出名单，请返回课表查看。', 409);

export function classFlowCreatedAccount(key: string) {
    return user.coll.findOne({ 'classFlowOrigin.key': key }, {
        projection: { uname: 1, classFlowOrigin: 1, classFlowRosterDelivery: 1 },
    });
}

export async function classFlowStudentTarget(teacherUid: number, studentId: number) {
    const config = requireClassFlowConfig();
    const response = await fetch(classFlowServiceUrl(config.embedOrigin, '/onebyone/internal/student-create-target'), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sub: String(teacherUid), studentId }),
    }).catch(() => { throw new LookupError(); });
    if ([403, 404, 409].includes(response.status)) throw new TargetChanged();
    if (!response.ok) throw new LookupError();
    const target = await response.json().catch(() => null);
    if (target?.studentId !== studentId || typeof target.displayName !== 'string' || typeof target.username !== 'string') throw new LookupError();
    return { displayName: target.displayName, username: target.username };
}

export async function createClassFlowStudent(origin: ClassFlowStudentOrigin, uname: string, password: string, ip: string) {
    // Identical submissions can race with different usernames. Only the account
    // carrying this unique source may be recovered after a duplicate-key error.
    await user.coll.createIndex({ 'classFlowOrigin.key': 1 }, { sparse: true, unique: true, name: 'classflow_student_origin' });
    try {
        await user.createInDomain(origin.domainId, `${randomUUID()}@invalid.local`, uname, password, undefined, ip, undefined, origin);
    } catch (error) {
        if (!(error instanceof UserAlreadyExistError) || !await classFlowCreatedAccount(origin.key)) throw error;
    }
    const account = await classFlowCreatedAccount(origin.key);
    await deliverClassFlowRosters(account._id);
}
