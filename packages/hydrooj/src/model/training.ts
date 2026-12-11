import { flatten } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { TrainingAlreadyEnrollError, TrainingNotFoundError } from '../error';
import { TrainingDoc, TrainingNode } from '../interface';
import * as document from './document';

export function getStatus(domainId: string, tid: ObjectId, uid: number) {
    return document.getStatus(domainId, document.TYPE_TRAINING, tid, uid);
}

export function getMultiStatus(domainId: string, query: Filter<TrainingDoc>) {
    return document.getMultiStatus(domainId, document.TYPE_TRAINING, query);
}

export async function getListStatus(domainId: string, uid: number, tids: ObjectId[]) {
    const tsdocs = await getMultiStatus(
        domainId, { uid, docId: { $in: Array.from(new Set(tids)) } },
    ).toArray();
    const r = {};
    for (const tsdoc of tsdocs) r[tsdoc.docId] = tsdoc;
    return r;
}

function changeAttend(domainId: string, tid: ObjectId, delta: 1 | -1) {
    // Enrollment state and its display counter live in separate documents. Keep
    // the signed balance so a racing remove cannot lose its decrement when its
    // counter update reaches Mongo before the corresponding enroll increment.
    // Only attend is public, and it can never become negative.
    return document.coll.findOneAndUpdate(
        { domainId, docType: document.TYPE_TRAINING, docId: tid },
        [
            { $set: { enrollmentCountBalance: { $add: [
                { $ifNull: ['$enrollmentCountBalance', { $ifNull: ['$attend', 0] }] }, delta,
            ] } } },
            { $set: { attend: { $max: [0, '$enrollmentCountBalance'] } } },
        ],
        { returnDocument: 'after' },
    );
}

export async function enroll(domainId: string, tid: ObjectId, uid: number) {
    try {
        const status = await document.setIfNotStatus(
            domainId, document.TYPE_TRAINING, tid, uid, 'enroll', 1, 1, {},
        );
        if (!status) throw new TrainingAlreadyEnrollError(tid, uid);
    } catch (e) {
        if (e instanceof TrainingAlreadyEnrollError) throw e;
        throw new TrainingAlreadyEnrollError(tid, uid);
    }
    return changeAttend(domainId, tid, 1);
}

export async function unenroll(domainId: string, tid: ObjectId, uid: number) {
    // Do not upsert: absent or already removed learners are an idempotent no-op.
    // Preserve all progress; a later enrollment resumes the same status record.
    const status = await document.collStatus.findOneAndUpdate(
        { domainId, docType: document.TYPE_TRAINING, docId: tid, uid, enroll: 1 },
        { $set: { enroll: 0 } },
        { returnDocument: 'after' },
    );
    if (!status) return false;
    await changeAttend(domainId, tid, -1);
    return true;
}

export function setStatus(domainId: string, tid: ObjectId, uid: number, $set: any) {
    return document.setStatus(domainId, document.TYPE_TRAINING, tid, uid, $set);
}

export function add(
    domainId: string, title: string, content: string,
    owner: number, dag: TrainingNode[] = [], description = '', pin = 0,
    allowSelfEnroll = true, initialAttendCount = 0, requireSequentialChapters = false,
) {
    return document.add(domainId, content, owner, document.TYPE_TRAINING, null, null, null, {
        dag,
        title,
        description,
        attend: 0,
        pin,
        allowSelfEnroll,
        requireSequentialChapters,
        initialAttendCount,
        initialAttendActualCount: 0,
    });
}

export function canSelfEnroll(tdoc: TrainingDoc) {
    return tdoc.allowSelfEnroll !== false;
}

export function getDisplayAttend(tdoc: TrainingDoc) {
    const actual = Math.max(0, Number.isFinite(+tdoc.attend) ? Math.floor(+tdoc.attend) : 0);
    if (tdoc.initialAttendCount === undefined) return actual;
    const initial = Math.max(0, Number.isFinite(+tdoc.initialAttendCount)
        ? Math.floor(+tdoc.initialAttendCount) : 0);
    const actualAtSave = Math.max(0, Number.isFinite(+tdoc.initialAttendActualCount)
        ? Math.floor(+tdoc.initialAttendActualCount) : 0);
    return Math.max(0, initial + actual - actualAtSave);
}

export function edit(domainId: string, tid: ObjectId, $set: Partial<TrainingDoc>) {
    return document.set(domainId, document.TYPE_TRAINING, tid, $set);
}

export function del(domainId: string, tid: ObjectId) {
    return Promise.all([
        document.deleteOne(domainId, document.TYPE_TRAINING, tid),
        document.deleteMultiStatus(domainId, document.TYPE_TRAINING, { docId: tid }),
    ]);
}

export function getPids(dag: TrainingNode[]) {
    return Array.from(new Set(flatten(dag.map((node) => node.pids))));
}

export function isDone(node: TrainingNode, doneNids: Set<number> | number[], donePids: Set<number> | number[]) {
    return new Set(doneNids).isSupersetOf(new Set(node.requireNids))
        && new Set(donePids).isSupersetOf(new Set(node.pids));
}

export function isProgress(node: TrainingNode, doneNids: Set<number> | number[], donePids: Set<number> | number[], progPids: Set<number> | number[]) {
    return new Set(doneNids).isSupersetOf(new Set(node.requireNids))
        && !new Set(donePids).isSupersetOf(new Set(node.pids))
        && new Set(donePids).union(new Set(progPids)).intersection(new Set(node.pids)).size;
}

export function isOpen(node: TrainingNode, doneNids: Set<number> | number[], donePids: Set<number> | number[], progPids: Set<number> | number[]) {
    return new Set(doneNids).isSupersetOf(new Set(node.requireNids))
        && !new Set(donePids).isSupersetOf(new Set(node.pids))
        && !new Set(donePids).union(new Set(progPids)).intersection(new Set(node.pids)).size;
}

export const isInvalid = (node: TrainingNode, doneNids: Set<number> | number[]) =>
    !new Set(doneNids).isSupersetOf(new Set(node.requireNids));

export function getChapterProgress(
    tdoc: Pick<TrainingDoc, 'dag' | 'requireSequentialChapters'>,
    donePids: Iterable<number>,
    progPids: Iterable<number> = [],
) {
    const savedDag = tdoc.dag || [];
    const sequential = tdoc.requireSequentialChapters === true;
    const dag = sequential ? savedDag.map((node, index) => ({
        ...node, requireNids: index ? [savedDag[index - 1]._id] : [],
    })) : savedDag;
    const accepted = new Set([...donePids].map(Number));
    const attempted = new Set([...progPids].map(Number));
    const prerequisitesLeft = new Map<number, number>();
    const dependents = new Map<number, number[]>();
    const chapterProblems = new Map<number, { pids: number[], solved: number[] }>();
    const ready: number[] = [];
    for (const node of dag) {
        const nid = Number(node._id);
        const pids = [...new Set(node.pids.map(Number))];
        chapterProblems.set(nid, { pids, solved: pids.filter((pid) => accepted.has(pid)) });
        const prerequisites = new Set((node.requireNids || []).map(Number));
        prerequisitesLeft.set(nid, prerequisites.size);
        for (const prerequisite of prerequisites) {
            if (!dependents.has(prerequisite)) dependents.set(prerequisite, []);
            dependents.get(prerequisite).push(nid);
        }
        if (!prerequisites.size) ready.push(nid);
    }
    const doneNids = new Set<number>();
    // Only an unlocked, completed chapter releases its dependents. A cycle has no ready member.
    for (let index = 0; index < ready.length; index++) {
        const nid = ready[index];
        const { pids, solved } = chapterProblems.get(nid);
        if (solved.length !== pids.length) continue;
        doneNids.add(nid);
        for (const dependent of dependents.get(nid) || []) {
            const remaining = prerequisitesLeft.get(dependent) - 1;
            prerequisitesLeft.set(dependent, remaining);
            if (!remaining) ready.push(dependent);
        }
    }
    const visibleDonePids = new Set<number>();
    let nextNid: number | undefined;
    const nsdict = Object.fromEntries(dag.map((node) => {
        const nid = Number(node._id);
        const { pids, solved } = chapterProblems.get(nid);
        const locked = prerequisitesLeft.get(nid) !== 0;
        if (!locked) for (const pid of solved) visibleDonePids.add(pid);
        const complete = doneNids.has(nid);
        const active = !locked && !complete;
        const inProgress = active && (solved.length > 0 || pids.some((pid) => attempted.has(pid)));
        const doneCount = sequential && locked ? 0 : solved.length;
        if (active && nextNid === undefined) nextNid = nid;
        return [nid, {
            progress: pids.length ? Math.floor(100 * (doneCount / pids.length)) : 100,
            doneCount,
            totalCount: pids.length,
            isDone: complete,
            isInvalid: locked,
            isProgress: inProgress,
            isOpen: active && !inProgress,
        }];
    }));
    return { dag, doneNids, nsdict, visibleDonePids, done: doneNids.size === dag.length, nextNid };
}

export async function count(domainId: string, query: Filter<TrainingDoc>) {
    return await document.count(domainId, document.TYPE_TRAINING, query);
}

export async function get(domainId: string, tid: ObjectId) {
    const tdoc = await document.get(domainId, document.TYPE_TRAINING, tid);
    if (!tdoc) throw new TrainingNotFoundError(domainId, tid);
    for (const i in tdoc.dag) {
        for (const j in tdoc.dag[i].pids) {
            if (Number.isSafeInteger(Number.parseInt(tdoc.dag[i].pids[j], 10))) {
                tdoc.dag[i].pids[j] = Number.parseInt(tdoc.dag[i].pids[j], 10);
            }
        }
    }
    return tdoc;
}

export const getMulti = (domainId: string, query: Filter<TrainingDoc> = {}) =>
    document.getMulti(domainId, document.TYPE_TRAINING, query).sort({ pin: -1, _id: -1 });

export async function getList(domainId: string, tids: ObjectId[]) {
    const tdocs = await getMulti(
        domainId, { _id: { $in: Array.from(new Set(tids)) } },
    ).toArray();
    const r = {};
    for (const tdoc of tdocs) r[tdoc.docId.toString()] = tdoc;
    return r;
}

global.Hydro.model.training = {
    getPids,
    canSelfEnroll,
    getDisplayAttend,
    getChapterProgress,
    isDone,
    isProgress,
    isOpen,
    isInvalid,
    add,
    edit,
    del,
    count,
    get,
    getList,
    getMulti,
    getMultiStatus,
    getStatus,
    enroll,
    unenroll,
    setStatus,
    getListStatus,
};
