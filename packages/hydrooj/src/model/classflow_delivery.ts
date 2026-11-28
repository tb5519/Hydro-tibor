import { randomUUID } from 'crypto';
import type { Context } from '../context';
import type { Handler } from '../service/server';
import { PERM } from './builtin';
import { classFlowConfig, classFlowServiceUrl } from './classflow';
import domain from './domain';
import user from './user';
import workspace from './workspace';

const field = 'classFlowRosterDelivery';

// The pending delivery is saved in the same Mongo write as the new learner's
// completed profile. The HTTP call is retried separately from account creation.
export function classFlowDeliveryFields(handler: Handler) {
    if (!classFlowConfig() || !handler.session?._id || handler.session.uid !== handler.user._id
        || handler.session.sudoUid || handler.session.scope !== PERM.PERM_ALL.toString()) return {};
    return { [field]: { teacherUid: handler.user._id, nextAttemptAt: new Date(), attempts: 0 } };
}

async function finishStudentProfile(uid: number) {
    const row = await user.coll.findOne({ _id: uid, 'classFlowOrigin.ready': { $ne: true }, classFlowOrigin: { $exists: true } },
        { projection: { classFlowOrigin: 1, accountDisabled: 1 } });
    if (!row?.classFlowOrigin) return;
    const { teacherUid, domainId, displayName } = row.classFlowOrigin;
    const classroom = await domain.get(domainId);
    if (row.accountDisabled || !classroom || !await workspace.canCreateStudentInDomain(teacherUid, classroom)) {
        throw new Error('Classroom assignment is no longer available');
    }
    await domain.setUserInDomain(domainId, uid, { join: true, role: 'default', displayName });
    if (classroom.workspaceId) await workspace.addStudent(classroom.workspaceId, uid, teacherUid);
    await user.coll.updateOne({ _id: uid }, { $set: { 'classFlowOrigin.ready': true } });
}

export async function deliverClassFlowRosters(onlyUid?: number) {
    const config = classFlowConfig();
    if (!config) return;
    const url = classFlowServiceUrl(config.embedOrigin, '/onebyone/internal/roster-changed');
    /* eslint-disable no-await-in-loop -- Claim one notification at a time so a slow service cannot exhaust all the leases. */
    for (let count = 0; count < (onlyUid ? 1 : 12); count++) {
        const lease = randomUUID();
        // If this process stops, another worker may redeliver after the lease.
        const doc = await user.coll.findOneAndUpdate({ ...(onlyUid ? { _id: onlyUid } : {}), [`${field}.nextAttemptAt`]: { $lte: new Date() } }, {
            $set: { [`${field}.lease`]: lease, [`${field}.nextAttemptAt`]: new Date(Date.now() + 60000) },
            $inc: { [`${field}.attempts`]: 1 },
        }, { sort: { [`${field}.nextAttemptAt`]: 1 }, projection: { [field]: 1, classFlowOrigin: 1 }, returnDocument: 'after' });
        if (!doc) break;
        const claim = { _id: doc._id, [`${field}.lease`]: lease };
        const { teacherUid, attempts } = doc[field];
        try {
            const origin = doc.classFlowOrigin;
            if (origin && !origin.ready) await finishStudentProfile(doc._id);
            const response = await fetch(url, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
                headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ sub: String(teacherUid), ...(origin ? { uid: doc._id, studentId: origin.studentId } : {}) }),
            });
            if (origin && response.status === 409) {
                await user.coll.updateOne(claim, { $set: { 'classFlowOrigin.conflict': true } });
            }
            if (!response.ok || (await response.json()).ok !== true) throw new Error('Delivery not confirmed');
        } catch {
            const delay = Math.min(3600, 5 * 2 ** Math.min(attempts, 10));
            await user.coll.updateOne(claim, { $set: { [`${field}.nextAttemptAt`]: new Date(Date.now() + delay * 1000) } });
            continue;
        }
        await user.coll.updateOne(claim, { $unset: { [field]: '', ...(doc.classFlowOrigin ? { 'classFlowOrigin.conflict': '' } : {}) } });
    }
    /* eslint-enable no-await-in-loop */
}

export async function apply(ctx: Context) {
    if (!classFlowConfig()) return;
    await ctx.db.ensureIndexes(user.coll, { key: { [`${field}.nextAttemptAt`]: 1 }, sparse: true, name: 'classflow_delivery_due' });
    let running = false;
    ctx.interval(async () => {
        if (running) return;
        running = true;
        try {
            await deliverClassFlowRosters();
        } catch {
            ctx.logger.warn('Could not process pending ClassFlow roster updates');
        } finally {
            running = false;
        }
    }, 5000);
}
