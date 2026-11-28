import { randomUUID } from 'crypto';
import type { Context } from '../context';
import type { Handler } from '../service/server';
import { PERM } from './builtin';
import { classFlowConfig } from './classflow';
import user from './user';

const field = 'classFlowRosterDelivery';

// The pending delivery is saved in the same Mongo write as the new learner's
// completed profile. The HTTP call is retried separately from account creation.
export function classFlowDeliveryFields(handler: Handler) {
    if (!classFlowConfig() || !handler.session?._id || handler.session.uid !== handler.user._id
        || handler.session.sudoUid || handler.session.scope !== PERM.PERM_ALL.toString()) return {};
    return { [field]: { teacherUid: handler.user._id, nextAttemptAt: new Date(), attempts: 0 } };
}

function deliveryUrl(embedOrigin: string) {
    const origin = new URL(process.env.CLASSFLOW_INTERNAL_ORIGIN || embedOrigin);
    const localHttp = origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost', 'host.docker.internal'].includes(origin.hostname);
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
        || (origin.protocol !== 'https:' && !localHttp)) {
        throw new Error('Invalid ClassFlow delivery origin');
    }
    return new URL('/onebyone/internal/roster-changed', origin);
}

export async function deliverClassFlowRosters() {
    const config = classFlowConfig();
    if (!config) return;
    const url = deliveryUrl(config.embedOrigin);
    /* eslint-disable no-await-in-loop -- Claim one notification at a time so a slow service cannot exhaust all the leases. */
    for (let count = 0; count < 12; count++) {
        const lease = randomUUID();
        // If this process stops, another worker may redeliver after the lease.
        const doc = await user.coll.findOneAndUpdate({ [`${field}.nextAttemptAt`]: { $lte: new Date() } }, {
            $set: { [`${field}.lease`]: lease, [`${field}.nextAttemptAt`]: new Date(Date.now() + 60000) },
            $inc: { [`${field}.attempts`]: 1 },
        }, { sort: { [`${field}.nextAttemptAt`]: 1 }, projection: { [field]: 1 }, returnDocument: 'after' });
        if (!doc) break;
        const claim = { _id: doc._id, [`${field}.lease`]: lease };
        const { teacherUid, attempts } = doc[field];
        try {
            const response = await fetch(url, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
                headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ sub: String(teacherUid) }),
            });
            if (!response.ok || (await response.json()).ok !== true) throw new Error('Delivery not confirmed');
        } catch {
            const delay = Math.min(3600, 5 * 2 ** Math.min(attempts, 10));
            await user.coll.updateOne(claim, { $set: { [`${field}.nextAttemptAt`]: new Date(Date.now() + delay * 1000) } });
            continue;
        }
        await user.coll.updateOne(claim, { $unset: { [field]: '' } });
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
