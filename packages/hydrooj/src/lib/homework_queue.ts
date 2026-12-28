import { createHash } from 'crypto';
import { ObjectId } from 'mongodb';
import type { Collection, Filter, UpdateFilter } from 'mongodb';
import type { Tdoc } from '../interface';
import { STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import * as document from '../model/document';
import domain from '../model/domain';
import problem from '../model/problem';
import user from '../model/user';

const queues = document.coll as Collection<Tdoc>;

// Keep one stable judging context per learner and classroom. The existing
// document key makes concurrent additions converge on that same homework.
function homeworkQueueId(domainId: string, uid: number) {
    return new ObjectId(createHash('sha256').update(JSON.stringify(['homework-queue', domainId, uid])).digest().subarray(0, 12));
}

export async function updateHomeworkQueue(domainId: string, uid: number, owner: number, pids: number[], remove = false) {
    const docId = homeworkQueueId(domainId, uid);
    const now = new Date();
    const endAt = new Date('2099-12-31T23:59:59.999Z');
    const key = { domainId, docType: document.TYPE_CONTEST, docId };
    const insert = {
        ...key, title: '我的作业', content: '', owner, rule: 'homework', assignedUsers: [uid],
        beginAt: now, endAt, penaltySince: endAt, penaltyRules: {}, rated: false, attend: 1,
        homeworkNoDeadline: true, homeworkQueueUid: uid,
    };
    const update: UpdateFilter<Tdoc> = remove
        ? { $addToSet: { homeworkQueueRemovedPids: { $each: pids }, maintainer: owner }, $pull: { pids: { $in: pids } } }
        : { $addToSet: { pids: { $each: pids }, maintainer: owner }, $pull: { homeworkQueueRemovedPids: { $in: pids } } };
    if (remove) {
        // A learner can remove an inherited question before ever receiving a new one.
        await queues.updateOne(key, { $setOnInsert: { ...insert, pids: [] } }, { upsert: true });
        await queues.updateOne(key, update);
    } else {
        // A failed write may be retried without clearing the learner's previous submissions.
        await document.collStatus.updateOne({ ...key, uid }, { $setOnInsert: { attend: 1, startAt: now } }, { upsert: true });
        await queues.updateOne(key, { $setOnInsert: insert, ...update }, { upsert: true });
    }
}

export async function loadHomeworkQueue(domainId: string, uid: number, legacyVisibility: Filter<Tdoc> = {}) {
    const now = new Date();
    const tasks = await contest.getMulti(domainId, {
        rule: 'homework',
        assignedUsers: uid,
        beginAt: { $lte: now },
        $or: [{ homeworkQueueUid: uid }, { $and: [{ homeworkQueueUid: { $exists: false } }, legacyVisibility] }],
    }).sort({ beginAt: -1, _id: -1 }).project<Pick<Tdoc,
        'docId' | 'pids' | 'beginAt' | 'endAt' | 'owner' | 'maintainer' | 'assign' | 'homeworkQueueUid' | 'homeworkQueueRemovedPids'
    >>({
        docId: 1, pids: 1, beginAt: 1, endAt: 1, owner: 1, maintainer: 1, assign: 1,
        homeworkQueueUid: 1, homeworkQueueRemovedPids: 1,
    }).toArray();
    const personal = tasks.find((task) => task.homeworkQueueUid === uid);
    const removed = new Set(personal?.homeworkQueueRemovedPids || []);
    const groups = tasks.some((task) => task.assign?.length)
        ? new Set((await user.listGroup(domainId, uid)).map((group) => group.name))
        : new Set<string>();
    const available = tasks.filter((task) => !task.assign?.length || task.assign.some((group) => groups.has(group)));
    const pids = [...new Set(available.flatMap((task) => task.pids || []).filter((pid) => !removed.has(pid)))];
    if (!pids.length) return [];

    const [pdict, statuses] = await Promise.all([
        problem.getList(domainId, pids, true, false, ['docId', 'pid', 'title', 'reference'], true),
        contest.getMultiStatus(domainId, { uid, docId: { $in: available.map((task) => task.docId) } })
            .project({ docId: 1, detail: 1 }).toArray(),
    ]);
    const targets = new Map<number, typeof available[number]>();
    const reviewTargets = new Map<number, { task: typeof available[number], done: boolean, rid: string }>();
    const accepted = new Set<number>();
    const detailByTask = new Map(statuses.map((status) => [String(status.docId), status.detail]));
    for (const task of available) {
        const detail = detailByTask.get(String(task.docId));
        for (const pid of task.pids || []) {
            const previous = targets.get(pid);
            if (!previous || (previous.endAt <= now && task.endAt > now)) targets.set(pid, task);
            const result = detail?.[pid];
            const done = result?.status === STATUS.STATUS_ACCEPTED;
            if (done) accepted.add(pid);
            if (result?.rid) {
                const current = reviewTargets.get(pid);
                const rid = String(result.rid);
                if (!current || (done && !current.done) || (done === current.done && rid > current.rid)) {
                    reviewTargets.set(pid, { task, done, rid });
                }
            }
        }
    }
    const sources = new Map<string, number[]>([[domainId, pids.slice()]]);
    for (const doc of Object.values(pdict)) {
        if (!doc.reference) continue;
        const { domainId: bank, pid } = doc.reference;
        if (!sources.has(bank)) sources.set(bank, []);
        sources.get(bank).push(pid);
    }
    const sourceData = new Map(await Promise.all([...sources].map(async ([bank, ids]) => {
        const [ddoc, docs, results] = await Promise.all([
            domain.get(bank),
            bank === domainId && ids.length === pids.length
                ? pdict : problem.getList(bank, [...new Set(ids)], true, false, ['docId', 'pid', 'title'], true),
            problem.getListStatus(bank, uid, ids),
        ]);
        return [bank, { name: ddoc?.name || bank, docs, results }] as const;
    })));
    const questions = [];
    for (const pid of pids) {
        const doc = pdict[pid];
        if (!doc) continue;
        const task = targets.get(pid);
        const bank = doc.reference?.domainId || domainId;
        const sourceId = doc.reference?.pid || pid;
        const source = sourceData.get(bank);
        const original = source?.docs[sourceId];
        if (!original) continue;
        const reviewTask = reviewTargets.get(pid)?.task || task;
        questions.push({
            tid: task.docId, pid, pidLabel: String(original.pid || original.docId), title: original.title,
            reviewTid: reviewTask.docId, owner: reviewTask.owner, maintainer: reviewTask.maintainer,
            sourceName: bank === domainId ? '' : source.name,
            completed: accepted.has(pid) || source.results[sourceId]?.status === STATUS.STATUS_ACCEPTED
                || sourceData.get(domainId).results[pid]?.status === STATUS.STATUS_ACCEPTED,
        });
    }
    return questions;
}
