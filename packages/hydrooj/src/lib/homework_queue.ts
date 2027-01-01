import { createHash } from 'crypto';
import type { Collection, Filter, UpdateFilter } from 'mongodb';
import { ObjectId } from 'mongodb';
import type { Tdoc } from '../interface';
import { NORMAL_STATUS, STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import * as document from '../model/document';
import domain from '../model/domain';
import problem from '../model/problem';
import record from '../model/record';
import user from '../model/user';

const queues = document.coll as Collection<Tdoc>;

interface SubmissionSummary {
    score?: number | null;
    firstAccepted?: ObjectId | null;
    latest?: ObjectId;
}

interface HomeworkAttempt {
    rid?: ObjectId | string;
    status?: number;
    score?: number;
}

interface HomeworkStatus {
    docId: ObjectId;
    journal?: (HomeworkAttempt & { pid: number })[];
    detail?: Record<number, HomeworkAttempt>;
}

// Older homework journals may outlive their records. Recover only missing
// attempts, never a contest/practice run excluded by the formal record query.
async function recoverHomeworkTimes(
    domainId: string, tasks: Pick<Tdoc, 'docId' | 'pids'>[], statuses: Map<string, HomeworkStatus>,
    summaries: Map<string, SubmissionSummary>,
) {
    const missing = new Map<string, { key: string, rid: ObjectId, accepted: boolean }>();
    for (const task of tasks) {
        const status = statuses.get(String(task.docId));
        if (!status) continue;
        const assigned = new Set(task.pids);
        const consider = (pid: number, entry?: HomeworkAttempt) => {
            if (!assigned.has(pid) || !entry?.rid || !ObjectId.isValid(entry.rid)) return;
            const key = `${domainId}:${pid}`;
            const summary = summaries.get(key);
            const rid = typeof entry.rid === 'string' ? new ObjectId(entry.rid) : entry.rid;
            const accepted = entry.status === STATUS.STATUS_ACCEPTED;
            if (summary?.latest && rid <= summary.latest
                && (!accepted || (summary.firstAccepted && rid >= summary.firstAccepted))) return;
            missing.set(String(rid), { key, rid, accepted });
        };
        for (const entry of status.journal || []) consider(entry.pid, entry);
        for (const pid of assigned) consider(pid, status.detail?.[pid]);
    }
    if (!missing.size) return;
    const ids = Array.from(missing.values(), (item) => item.rid);
    for await (const doc of record.coll.find({ _id: { $in: ids } }, { projection: { _id: 1 } })) {
        missing.delete(String(doc._id));
    }
    for (const { key, rid, accepted } of missing.values()) {
        const summary = summaries.get(key) || {};
        if (!summary.latest || rid > summary.latest) summary.latest = rid;
        if (accepted && (!summary.firstAccepted || rid < summary.firstAccepted)) summary.firstAccepted = rid;
        summaries.set(key, summary);
    }
}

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

export async function loadHomeworkQueue(
    domainId: string, uid: number, legacyVisibility: Filter<Tdoc> = {}, includeScores = false, includeTimes = false,
) {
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
            .project<HomeworkStatus>({
                docId: 1, detail: 1,
                ...(includeTimes ? { 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } : {}),
            }).toArray(),
    ]);
    const targets = new Map<number, typeof available[number]>();
    const reviewTargets = new Map<number, { task: typeof available[number], done: boolean, rid: string }>();
    const accepted = new Set<number>();
    const legacyScores = new Map<number, number>();
    const legacySubmissions = new Set<number>();
    const statusByTask = new Map(statuses.map((status) => [String(status.docId), status]));
    for (const task of available) {
        const detail = statusByTask.get(String(task.docId))?.detail;
        for (const pid of task.pids || []) {
            const previous = targets.get(pid);
            if (!previous || (previous.endAt <= now && task.endAt > now)) targets.set(pid, task);
            const result = detail?.[pid];
            const done = result?.status === STATUS.STATUS_ACCEPTED;
            if (done) accepted.add(pid);
            if (includeScores && result) {
                if (result.rid) legacySubmissions.add(pid);
                if (NORMAL_STATUS.includes(result.status) && Number.isFinite(result.score)) {
                    legacyScores.set(pid, Math.max(legacyScores.get(pid) ?? result.score, result.score));
                }
            }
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
    const sourceDataPromise = Promise.all([...sources].map(async ([bank, ids]) => {
        const [ddoc, docs, results] = await Promise.all([
            domain.get(bank),
            bank === domainId && ids.length === pids.length
                ? pdict : problem.getList(bank, [...new Set(ids)], true, false, ['docId', 'pid', 'title'], true),
            problem.getListStatus(bank, uid, ids),
        ]);
        return [bank, { name: ddoc?.name || bank, docs, results }] as const;
    }));
    // Ordinary problem status only retains the latest non-AC result. Read the
    // actual submissions so a lower retry cannot erase a higher earned score.
    // Contest scores, pretests, and other learners' records are out of scope.
    type RecordGroup = SubmissionSummary & { _id: { domainId: string, pid: number } };
    const recordsPromise = includeScores || includeTimes ? record.coll.aggregate<RecordGroup>([
        {
            $match: {
                uid,
                input: { $exists: false }, hackTarget: { $exists: false }, 'files.hack': { $exists: false }, practiceContest: { $exists: false },
                $or: [...sources].map(([bank, ids]) => ({
                    domainId: bank, pid: { $in: [...new Set(ids)] },
                    contest: bank === domainId ? { $in: [null, ...available.map((task) => task.docId)] } : null,
                })),
            },
        },
        {
            $group: {
                _id: { domainId: '$domainId', pid: '$pid' },
                ...(includeScores ? {
                    score: { $max: { $cond: [{ $and: [{ $in: ['$status', NORMAL_STATUS] }, { $isNumber: '$score' }] }, '$score', null] } },
                } : {}),
                ...(includeTimes ? {
                    firstAccepted: { $min: { $cond: [{ $eq: ['$status', STATUS.STATUS_ACCEPTED] }, '$_id', null] } },
                    latest: { $max: '$_id' },
                } : {}),
            },
        },
    ]).toArray() : [];
    const [sourceEntries, records] = await Promise.all([sourceDataPromise, recordsPromise]);
    const sourceData = new Map(sourceEntries);
    const summaries = new Map<string, SubmissionSummary>(records.map((item) => [
        `${item._id.domainId}:${item._id.pid}`, item,
    ] as const));
    if (includeTimes) await recoverHomeworkTimes(domainId, available, statusByTask, summaries);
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
        const local = summaries.get(`${domainId}:${pid}`);
        const originalAttempts = summaries.get(`${bank}:${sourceId}`);
        const scores = [legacyScores.get(pid), local?.score, originalAttempts?.score]
            .filter((score): score is number => Number.isFinite(score));
        const completed = accepted.has(pid) || source.results[sourceId]?.status === STATUS.STATUS_ACCEPTED
            || sourceData.get(domainId).results[pid]?.status === STATUS.STATUS_ACCEPTED;
        const firstAccepted = Math.min(
            local?.firstAccepted?.getTimestamp().getTime() ?? Infinity,
            originalAttempts?.firstAccepted?.getTimestamp().getTime() ?? Infinity,
        );
        questions.push({
            tid: task.docId, pid, pidLabel: String(original.pid || original.docId), title: original.title,
            reviewTid: reviewTask.docId, owner: reviewTask.owner, maintainer: reviewTask.maintainer,
            sourceName: bank === domainId ? '' : source.name,
            completed,
            completedAt: completed && Number.isFinite(firstAccepted) ? firstAccepted : 0,
            lastSubmittedAt: Math.max(local?.latest?.getTimestamp().getTime() || 0, originalAttempts?.latest?.getTimestamp().getTime() || 0),
            score: scores.length ? contest.normalizeContestScore(Math.max(...scores)) : null,
            hasSubmission: includeScores && (legacySubmissions.has(pid) || !!local || !!originalAttempts || completed),
        });
    }
    return questions;
}
