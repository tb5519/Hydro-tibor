import { createHash } from 'crypto';
import type { Collection, Filter } from 'mongodb';
import { ObjectId } from 'mongodb';
import type { ProblemDict, Tdoc } from '../interface';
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
    uid: number;
    docId: ObjectId;
    journal?: (HomeworkAttempt & { pid: number })[];
    detail?: Record<number, HomeworkAttempt>;
}

type QueueTask = Pick<Tdoc,
    'docId' | 'pids' | 'beginAt' | 'endAt' | 'owner' | 'maintainer' | 'assign' | 'assignedUsers'
    | 'homeworkQueueUid' | 'homeworkQueueRemovedPids' | 'homeworkQueueAssignedAt'
>;

interface LearnerQueue {
    tasks: Map<string, QueueTask>;
    assignedAt: Map<number, number>;
    statuses: Map<string, HomeworkStatus>;
    summaries: Map<string, SubmissionSummary>;
}

// Older homework journals may outlive their records. Recover only missing
// attempts, never a contest/practice run excluded by the formal record query.
async function recoverHomeworkTimes(domainId: string, learners: Map<number, LearnerQueue>) {
    const missing = new Map<string, { key: string, rid: ObjectId, accepted: boolean, summaries: Map<string, SubmissionSummary> }>();
    for (const { tasks, statuses, summaries } of learners.values()) {
        for (const task of tasks.values()) {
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
                missing.set(String(rid), { key, rid, accepted, summaries });
            };
            for (const entry of status.journal || []) consider(entry.pid, entry);
            for (const pid of assigned) consider(pid, status.detail?.[pid]);
        }
    }
    if (!missing.size) return;
    const ids = Array.from(missing.values(), (item) => item.rid);
    for await (const doc of record.coll.find({ _id: { $in: ids } }, { projection: { _id: 1 } })) {
        missing.delete(String(doc._id));
    }
    for (const { key, rid, accepted, summaries } of missing.values()) {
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
    if (remove) {
        // A learner can remove an inherited question before ever receiving a new one.
        await queues.updateOne(key, { $setOnInsert: { ...insert, pids: [] } }, { upsert: true });
        await queues.updateOne(key, {
            $addToSet: { homeworkQueueRemovedPids: { $each: pids }, maintainer: owner },
            $pull: { pids: { $in: pids } },
            $unset: Object.fromEntries(pids.map((pid) => [`homeworkQueueAssignedAt.${pid}`, ''])),
        });
    } else {
        // A failed write may be retried without clearing the learner's previous submissions.
        await document.collStatus.updateOne({ ...key, uid }, { $setOnInsert: { attend: 1, startAt: now } }, { upsert: true });
        // Add questions and stamp only new entries in one write. Concurrent additions
        // and retries must not reorder old work or reset a learner's original dates.
        const additions = [...new Set(pids)];
        await queues.updateOne(key, [
            { $replaceWith: { $mergeObjects: [{ $literal: { ...insert, pids: [] } }, '$$ROOT'] } },
            { $set: {
                maintainer: { $setUnion: [{ $ifNull: ['$maintainer', []] }, [owner]] },
                homeworkQueueRemovedPids: { $setDifference: [{ $ifNull: ['$homeworkQueueRemovedPids', []] }, additions] },
                pids: { $concatArrays: ['$pids', { $filter: { input: additions, cond: { $not: [{ $in: ['$$this', '$pids'] }] } } }] },
                ...Object.fromEntries(additions.map((pid) => [`homeworkQueueAssignedAt.${pid}`, {
                    $cond: [{ $in: [pid, '$pids'] }, { $ifNull: [`$homeworkQueueAssignedAt.${pid}`, '$beginAt'] }, now],
                }])),
            } },
        ], { upsert: true });
    }
}

// Use the same visibility, submission and completion rules for the roster and
// the selected workspace. Query each bank once, even for a whole classroom.
async function getLearnerQueues(domainId: string, uids: number[], legacyVisibility: Filter<Tdoc>, now: Date) {
    const learners = new Map<number, LearnerQueue>();
    for (const uid of uids) {
        learners.set(uid, { tasks: new Map(), assignedAt: new Map(), statuses: new Map(), summaries: new Map() });
    }
    if (!uids.length) return learners;
    const tasks = await contest.getMulti(domainId, {
        rule: 'homework', assignedUsers: { $in: uids }, beginAt: { $lte: now },
        $or: [{ homeworkQueueUid: { $in: uids } }, { $and: [{ homeworkQueueUid: { $exists: false } }, legacyVisibility] }],
    }).sort({ beginAt: -1, _id: -1 }).project<QueueTask>({
        docId: 1, pids: 1, beginAt: 1, endAt: 1, owner: 1, maintainer: 1, assign: 1, assignedUsers: 1,
        homeworkQueueUid: 1, homeworkQueueRemovedPids: 1, homeworkQueueAssignedAt: 1,
    }).toArray();
    const groups = new Map<string, Set<number>>();
    if (tasks.some((task) => task.assign?.length)) {
        for (const group of await user.listGroup(domainId, uids.length === 1 ? uids[0] : undefined)) {
            groups.set(group.name, new Set(group.uids));
        }
    }
    const removed = new Map<number, Set<number>>();
    for (const task of tasks) {
        if (task.homeworkQueueUid) removed.set(task.homeworkQueueUid, new Set(task.homeworkQueueRemovedPids || []));
    }
    for (const task of tasks) {
        for (const uid of Array.isArray(task.assignedUsers) ? task.assignedUsers : [task.assignedUsers]) {
            const learner = learners.get(uid);
            if (!learner || (task.homeworkQueueUid && task.homeworkQueueUid !== uid)) continue;
            if (task.assign?.length && !task.assign.some((name) => name === String(uid) || groups.get(name)?.has(uid))) continue;
            learner.tasks.set(String(task.docId), task);
            for (const pid of task.pids || []) {
                if (removed.get(uid)?.has(pid)) continue;
                const date = task.homeworkQueueAssignedAt?.[pid] || task.beginAt;
                learner.assignedAt.set(pid, Math.max(learner.assignedAt.get(pid) || 0, date.getTime()));
            }
        }
    }
    return learners;
}

interface BankData {
    name: string;
    docs: ProblemDict;
    accepted: Set<string>;
}

function buildQuestions(
    domainId: string, uid: number, { tasks, assignedAt, statuses, summaries }: LearnerQueue,
    sourceData: Map<string, BankData>, now: Date, includeScores: boolean,
) {
    const targets = new Map<number, QueueTask>();
    const reviewTargets = new Map<number, { task: QueueTask, done: boolean, rid: string }>();
    const accepted = new Set<number>();
    const legacyScores = new Map<number, number>();
    const legacySubmissions = new Set<number>();
    for (const task of tasks.values()) {
        const detail = statuses.get(String(task.docId))?.detail;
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
    const questions = [];
    for (const [pid, addedAt] of assignedAt) {
        const doc = sourceData.get(domainId).docs[pid];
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
        const latest = !local?.latest || originalAttempts?.latest > local.latest ? originalAttempts?.latest : local.latest;
        const scores = [legacyScores.get(pid), local?.score, originalAttempts?.score]
            .filter((score): score is number => Number.isFinite(score));
        const completed = accepted.has(pid) || source.accepted.has(`${uid}:${sourceId}`)
            || sourceData.get(domainId).accepted.has(`${uid}:${pid}`);
        const firstAccepted = Math.min(
            local?.firstAccepted?.getTimestamp().getTime() ?? Infinity,
            originalAttempts?.firstAccepted?.getTimestamp().getTime() ?? Infinity,
        );
        questions.push({
            tid: task.docId, pid, pidLabel: String(original.pid || original.docId), title: original.title,
            reviewTid: reviewTask.docId, owner: reviewTask.owner, maintainer: reviewTask.maintainer,
            sourceName: bank === domainId ? '' : source.name,
            completed, assignedAt: addedAt,
            completedAt: completed && Number.isFinite(firstAccepted) ? firstAccepted : 0,
            lastSubmittedAt: latest?.getTimestamp().getTime() || 0,
            lastSubmissionId: latest?.toHexString() || '',
            score: scores.length ? contest.normalizeContestScore(Math.max(...scores)) : null,
            hasSubmission: includeScores && (legacySubmissions.has(pid) || !!local || !!originalAttempts || completed),
        });
    }
    return questions;
}

async function loadHomeworkQueues(
    domainId: string, uids: number[], legacyVisibility: Filter<Tdoc>, includeScores: boolean, includeTimes: boolean,
) {
    const now = new Date();
    const learners = await getLearnerQueues(domainId, uids, legacyVisibility, now);
    const active = [...learners].filter(([, learner]) => learner.assignedAt.size);
    const result = new Map<number, ReturnType<typeof buildQuestions>>();
    if (!active.length) return result;
    const activeIds = active.map(([uid]) => uid);
    const pids = [...new Set(active.flatMap(([, learner]) => [...learner.assignedAt.keys()]))];
    const tids = [...new Set(active.flatMap(([, learner]) => [...learner.tasks.values()]))].map((task) => task.docId);
    const [pdict, statuses] = await Promise.all([
        problem.getList(domainId, pids, true, false, ['docId', 'pid', 'title', 'reference'], true),
        contest.getMultiStatus(domainId, { uid: { $in: activeIds }, docId: { $in: tids } })
            .project<HomeworkStatus>({
                uid: 1, docId: 1, detail: 1,
                ...(includeTimes ? { 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } : {}),
            }).toArray(),
    ]);
    for (const status of statuses) learners.get(status.uid).statuses.set(String(status.docId), status);
    const sources = new Map<string, Set<number>>([[domainId, new Set(pids)]]);
    for (const doc of Object.values(pdict)) {
        if (!doc.reference) continue;
        const { domainId: bank, pid } = doc.reference;
        if (!sources.has(bank)) sources.set(bank, new Set());
        sources.get(bank).add(pid);
    }
    const sourceData = new Map<string, BankData>();
    const banks = Promise.all([...sources].map(async ([bank, ids]) => {
        const [ddoc, docs, solved] = await Promise.all([
            domain.get(bank),
            bank === domainId && ids.size === pids.length
                ? pdict : problem.getList(bank, [...ids], true, false, ['docId', 'pid', 'title', 'reference'], true),
            problem.getMultiStatus(bank, { uid: { $in: activeIds }, docId: { $in: [...ids] }, status: STATUS.STATUS_ACCEPTED })
                .project<{ uid: number, docId: number }>({ uid: 1, docId: 1 }).toArray(),
        ]);
        sourceData.set(bank, { name: ddoc?.name || bank, docs, accepted: new Set(solved.map((s) => `${s.uid}:${s.docId}`)) });
    }));

    // Keep the judging context until each record has been matched to its own
    // learner's visible tasks. Another student's assignment cannot grant credit.
    type RecordGroup = SubmissionSummary & { _id: { uid: number, domainId: string, pid: number, contest?: ObjectId } };
    const recordsPromise = includeScores || includeTimes ? record.coll.aggregate<RecordGroup>([
        {
            $match: {
                uid: { $in: activeIds },
                input: { $exists: false }, hackTarget: { $exists: false }, 'files.hack': { $exists: false }, practiceContest: { $exists: false },
                $or: [...sources].map(([bank, ids]) => ({
                    domainId: bank, pid: { $in: [...ids] }, contest: bank === domainId ? { $in: [null, ...tids] } : null,
                })),
            },
        },
        {
            $group: {
                _id: { uid: '$uid', domainId: '$domainId', pid: '$pid', contest: '$contest' },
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
    const [records] = await Promise.all([recordsPromise, banks]);
    for (const { _id, score, firstAccepted, latest } of records) {
        const learner = learners.get(_id.uid);
        if (_id.contest && !learner.tasks.has(String(_id.contest))) continue;
        const key = `${_id.domainId}:${_id.pid}`;
        const summary = learner.summaries.get(key) || {};
        if (Number.isFinite(score)) summary.score = Math.max(summary.score ?? score, score);
        if (firstAccepted && (!summary.firstAccepted || firstAccepted < summary.firstAccepted)) summary.firstAccepted = firstAccepted;
        if (latest && (!summary.latest || latest > summary.latest)) summary.latest = latest;
        learner.summaries.set(key, summary);
    }
    if (includeTimes) await recoverHomeworkTimes(domainId, learners);
    for (const [uid, learner] of active) result.set(uid, buildQuestions(domainId, uid, learner, sourceData, now, includeScores));
    return result;
}

export async function loadHomeworkQueue(
    domainId: string, uid: number, legacyVisibility: Filter<Tdoc> = {}, includeScores = false, includeTimes = false,
) {
    const result = await loadHomeworkQueues(domainId, [uid], legacyVisibility, includeScores, includeTimes);
    return result.get(uid) || [];
}

export async function loadHomeworkRoster<T extends { uid: number }>(
    domainId: string, learners: T[], visibility: Filter<Tdoc>, selectedUid?: number,
) {
    const items = await loadHomeworkQueues(domainId, learners.map((learner) => learner.uid), visibility, false, true);
    const ranked = learners.map((learner) => {
        // Preserve record ordering within a second as well as the displayed timestamp.
        let submitted = '';
        let pending = -1;
        for (const question of items.get(learner.uid) || []) {
            if (question.lastSubmissionId > submitted) submitted = question.lastSubmissionId;
            if (!question.completed) pending = Math.max(pending, question.assignedAt);
        }
        return { learner, submitted, pending };
    });
    // Stable sort retains the existing name/UID order when activity ties.
    ranked.sort((a, b) => b.submitted.localeCompare(a.submitted) || b.pending - a.pending);
    const ordered = ranked.map(({ learner }) => learner);
    const selected = selectedUid ? ordered.find((item) => item.uid === selectedUid) : ordered[0];
    return { learners: ordered, selected, items: items.get(selected?.uid) || [] };
}
