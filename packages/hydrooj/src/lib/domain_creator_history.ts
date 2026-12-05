/* eslint-disable no-await-in-loop */
import type { ObjectId } from 'mongodb';
import type { MongoService } from '../service/db';
import type { DomainDoc, OplogDoc } from '../interface';

/** Run once on upgrade. A stale creation event may not confer control over a reused classroom ID. */
export async function restoreDomainCreationHistory(database: Pick<MongoService, 'collection'>) {
    const domains = database.collection('domain');
    const members = database.collection('domain.user');
    const events = database.collection('oplog');
    const candidates = await domains.find({ createdBy: { $exists: false }, workspaceId: { $type: 'string' } })
        .project<DomainDoc>({ _id: 1, workspaceId: 1, owner: 1 }).toArray();
    if (!candidates.length) return;
    const byCode = new Map(candidates.map(d => [d._id.toLowerCase(), d]));
    const creations = new Map<string, OplogDoc>();
    // The operation logger stores the active classroom in domainId. The successful workspace.createDomain
    // operation records the newly created classroom in args.domainCode and the actual workspace in workspaceId.
    const cursor = events.find({ type: { $in: ['workspace.createDomain', 'domain.delete'] } })
        .project<OplogDoc>({ type: 1, time: 1, domainId: 1, workspaceId: 1, operator: 1, 'args.domainCode': 1 })
        .sort({ time: 1, _id: 1 });
    for await (const event of cursor) {
        const id = event.type === 'domain.delete' ? event.domainId : event.args?.domainCode;
        if (typeof id !== 'string') continue;
        const key = id.toLowerCase();
        const d = byCode.get(key);
        if (!d) continue;
        if (event.type === 'domain.delete' || id !== d._id || event.workspaceId !== d.workspaceId
            || !Number.isSafeInteger(event.operator) || event.operator <= 1) creations.delete(key);
        else creations.set(key, event);
    }
    for (const [key, event] of creations) {
        const d = byCode.get(key)!;
        // Domain.add creates the owner's row before logging success. A later row can belong to a new
        // incarnation, even if the historical delete was manual and has no audit event.
        const owner = await members.findOne({ domainId: d._id, uid: d.owner }, { projection: { _id: 1 } });
        const membershipTime = (owner?._id as ObjectId | undefined)?.getTimestamp?.();
        if (!membershipTime || !(event.time instanceof Date) || membershipTime > event.time) continue;
        await domains.updateOne({ _id: d._id, workspaceId: d.workspaceId, owner: d.owner, createdBy: { $exists: false } },
            { $set: { createdBy: event.operator } });
    }
}
