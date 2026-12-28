import { escapeRegExp } from 'lodash';
import { lookup } from 'mime-types';
import moment from 'moment-timezone';
import { ObjectId } from 'mongodb';
import { Context } from '../context';
import { CsrfTokenError, NotFoundError, PermissionError, ValidationError } from '../error';
import { tryRedirectAsset } from '../lib/asset_delivery';
import { isMediaCacheRequest, setMediaCacheHeaders } from '../lib/media_cache';
import { isScratchDomain } from '../lib/domain_type';
import { assignmentLearnerRoster, learnerAssignmentState, sortAssignmentLearners, teacherAssignmentSummary } from '../lib/scratch_assignment_progress';
import { submissionFullyCorrect, submissionReviewStatus } from '../lib/scratch_review';
import { getScratchEditorVersion } from '../lib/scratch_editor_assets';
import { SCRATCH_MAX_FILE_SIZE } from '../lib/scratch_files';
import { BUILTIN_ROLES, PERM, PRIV } from '../model/builtin';
import domain from '../model/domain';
import * as scratch from '../model/scratch';
import * as scratchObjective from '../model/scratch_objective';
import { compareProblemCodes, ensureDomainProblemCodes, getProblemCode, problemCodeKey } from '../model/scratch_problem_id';
import storage from '../model/storage';
import user from '../model/user';
import { Handler } from '../service/server';

function objectId(value: unknown, field: string, optional = false) {
    if (optional && !value) return null;
    if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw new ValidationError(field);
    return new ObjectId(value);
}

// Keep this list in sync with the pinned @turbowarp/scratch-l10n
// src/supported-locales.js used by build/scratch. Locale keys are case-sensitive.
const SCRATCH_EDITOR_LOCALES = new Set([
    'ab', 'af', 'ar', 'am', 'an', 'ast', 'az', 'id', 'bn', 'be', 'bg', 'ca', 'cs', 'cy', 'da', 'de',
    'et', 'el', 'en', 'es', 'es-419', 'eo', 'eu', 'fa', 'fil', 'fr', 'fy', 'ga', 'gd', 'gl', 'ko',
    'ha', 'hy', 'he', 'hi', 'hr', 'xh', 'zu', 'is', 'it', 'ka', 'kk', 'qu', 'sw', 'ht', 'ku', 'ckb',
    'lv', 'lt', 'hu', 'mi', 'mn', 'nl', 'ja', 'ja-Hira', 'nb', 'nn', 'oc', 'or', 'uz', 'th', 'km',
    'pl', 'pt', 'pt-br', 'rap', 'ro', 'ru', 'nso', 'tn', 'sk', 'sl', 'sr', 'fi', 'sv', 'vi', 'tr',
    'uk', 'zh-cn', 'zh-tw',
]);
const DEFAULT_SCRATCH_EDITOR_LOCALE = 'zh-cn';

export class ScratchHandler extends Handler {
    actor: scratch.ScratchActor;

    async assignmentLearners(members: { uid: number, role?: string }[], historical: number[] = []) {
        const roles = new Map(members.map((member) => [member.uid, member.role]));
        const ids = [...new Set([...roles.keys(), ...historical])];
        const accounts = this.actor.isTeacher && ids.length ? await user.coll.find({ _id: { $in: ids } })
            .project<{ _id: number, priv: number }>({ _id: 1, priv: 1 }).toArray() : [];
        return new Set(accounts.filter((account) => {
            if (!(account.priv & PRIV.PRIV_USER_PROFILE) || (account.priv & PRIV.PRIV_MANAGE_ALL_DOMAIN)) return false;
            const role = roles.get(account._id) || 'default';
            const permission = BigInt(this.domain.roles?.[role] ?? BUILTIN_ROLES?.[role] ?? 0);
            return (permission & PERM.PERM_EDIT_DOMAIN) !== PERM.PERM_EDIT_DOMAIN;
        }).map((account) => account._id));
    }

    async prepare() {
        if (!isScratchDomain(this.domain)) throw new NotFoundError('Scratch 域');
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const isTeacher = this.user.hasPerm(PERM.PERM_EDIT_DOMAIN);
        if (!isTeacher && !await domain.collUser.findOne({
            domainId: this.domain._id, uid: this.user._id, join: true, blockedByStudentManagement: { $ne: true },
        })) {
            throw new PermissionError('请先加入该 Scratch 域');
        }
        if (this.request.method.toLowerCase() === 'post') {
            const source = this.request.headers.origin || this.request.headers.referer;
            try {
                if (typeof source !== 'string' || new URL(source).host !== this.request.host) throw new CsrfTokenError();
            } catch {
                throw new CsrfTokenError();
            }
        }
        this.actor = { domainId: this.domain._id, uid: this.user._id, isTeacher };
        this.UiContext.scratch = { domainId: this.domain._id, isTeacher,
            communityEnabled: this.domain.scratchCommunityEnabled !== false, editorVersion: getScratchEditorVersion() };
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    routeId(field: string) {
        return objectId(this.request.params[field], field);
    }

    async renderScratch(template: string, body: Record<string, any>) {
        const uids = new Set<number>();
        for (const value of Object.values(body)) {
            for (const doc of Array.isArray(value) ? value : [value]) {
                if (doc?.owner) uids.add(doc.owner);
                if (doc?.reviewer) uids.add(doc.reviewer);
                for (const uid of doc?.recipientIds || []) uids.add(uid);
            }
        }
        const publicDoc = (doc: any) => {
            if (doc?.objectiveQuiz?.items) return { ...doc, objectiveQuiz: {
                paperIds: doc.objectiveQuiz.paperIds, total: doc.objectiveQuiz.items.length,
            } };
            if (doc?.workId && doc?.assignmentId && Object.hasOwn(doc, 'reviewedAt')) return {
                ...doc, reviewStatus: submissionReviewStatus(doc), fullyCorrect: submissionFullyCorrect(doc),
            };
            return doc;
        };
        const publicBody = Object.fromEntries(Object.entries(body).map(([key, value]) => [key,
            Array.isArray(value) ? value.map(publicDoc) : publicDoc(value)]));
        this.response.template = template;
        this.response.body = {
            ...publicBody, isTeacher: this.actor.isTeacher, domainId: this.actor.domainId,
            udict: await user.getListForRender(this.actor.domainId, [...uids], this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO)),
        };
    }

    private async assignmentData(assignments: scratch.ScratchAssignment[], includeRows: boolean, selectedStudent = 0) {
        const ids = assignments.map((assignment) => assignment._id);
        const scope = { domainId: this.actor.domainId, assignmentId: { $in: ids },
            ...(!this.actor.isTeacher ? { owner: this.actor.uid } : selectedStudent ? { owner: selectedStudent } : {}) };
        // Only the latest submission and latest reviewed snapshot are needed, regardless of how many versions exist.
        const [works, latest, feedback, results, members] = await Promise.all([
            scratch.works.find(scope).project<scratch.ScratchWork>({ _id: 1, owner: 1, assignmentId: 1, currentFileId: 1, revision: 1 }).toArray(),
            scratch.submissions.aggregate<{ _id: { assignmentId: ObjectId, owner: number }, doc: scratch.ScratchSubmission }>([
                { $match: scope }, { $sort: { createdAt: -1, _id: -1 } },
                { $project: { _id: 1, assignmentId: 1, owner: 1, reviewedAt: 1, reviewStatus: 1, grade: 1, createdAt: 1, revision: 1 } },
                { $group: { _id: { assignmentId: '$assignmentId', owner: '$owner' }, doc: { $first: '$$ROOT' } } },
            ]).toArray(),
            !this.actor.isTeacher || includeRows ? scratch.submissions.aggregate<{ _id: { assignmentId: ObjectId, owner: number }, doc: scratch.ScratchSubmission }>([
                { $match: { ...scope, reviewedAt: { $type: 'date' } } }, { $sort: { createdAt: -1, _id: -1 } },
                { $project: { _id: 1, assignmentId: 1, owner: 1, reviewedAt: 1, reviewStatus: 1, createdAt: 1, revision: 1, grade: 1, feedback: 1 } },
                { $group: { _id: { assignmentId: '$assignmentId', owner: '$owner' }, doc: { $first: '$$ROOT' } } },
            ]).toArray() : [],
            scratchObjective.results.aggregate<{ assignmentId: ObjectId, owner: number, revision: string, updatedAt: Date, answers: Record<string, { correct: boolean }> }>([
                { $match: scope },
                { $project: { _id: 0, assignmentId: 1, owner: 1, revision: 1, updatedAt: 1, answers: { $arrayToObject: { $map: {
                    input: { $objectToArray: { $ifNull: ['$answers', {}] } }, as: 'answer',
                    in: { k: '$$answer.k', v: { correct: '$$answer.v.correct' } },
                } } } } },
            ]).toArray(),
            this.actor.isTeacher ? domain.collUser.find({ domainId: this.actor.domainId })
                .project<{ uid: number, join?: boolean, blockedByStudentManagement?: boolean, role?: string }>({ uid: 1, join: 1, blockedByStudentManagement: 1, role: 1 }).toArray() : [],
        ]);
        const memberMap = new Map(members.map((member) => [member.uid, member] as const));
        const historicalIds = [...works.map((work) => work.owner), ...latest.map((item) => item._id.owner), ...results.map((item) => item.owner)];
        const learners = await this.assignmentLearners(members, historicalIds);
        const currentLearners = [...learners].filter((uid) => {
            const member = memberMap.get(uid);
            return member?.join && !member.blockedByStudentManagement;
        });
        const key = (assignmentId: unknown, uid: number) => `${assignmentId}:${uid}`;
        const workMap = new Map(works.map((work) => [key(work.assignmentId, work.owner), work]));
        const latestMap = new Map(latest.map((item) => [key(item._id.assignmentId, item._id.owner), item.doc]));
        const feedbackMap = new Map(feedback.map((item) => [key(item._id.assignmentId, item._id.owner), item.doc] as const));
        const resultMap = new Map(results.map((result) => [`${key(result.assignmentId, result.owner)}:${result.revision}`, result]));
        const historicalByAssignment = new Map<string, Set<number>>();
        for (const entry of [...works, ...latest.map((item) => item.doc), ...results]) {
            const id = `${entry.assignmentId}`;
            if (!historicalByAssignment.has(id)) historicalByAssignment.set(id, new Set());
            historicalByAssignment.get(id).add(entry.owner);
        }
        const stateFor = (assignment: scratch.ScratchAssignment, uid: number) => {
            const entry = key(assignment._id, uid);
            return learnerAssignmentState(assignment, uid, workMap.get(entry), latestMap.get(entry), feedbackMap.get(entry),
                resultMap.get(`${entry}:${assignment.objectiveQuiz?.revision}`));
        };
        const historicalLearners = (assignment: scratch.ScratchAssignment) => {
            const id = assignment._id.toHexString();
            return [...(historicalByAssignment.get(id) || [])].filter((uid) => learners.has(uid)
                && (workMap.has(key(id, uid)) || latestMap.has(key(id, uid)) || resultMap.has(`${key(id, uid)}:${assignment.objectiveQuiz?.revision}`)));
        };
        return { currentLearners, historicalByAssignment, stateFor, historicalLearners };
    }

    async assignmentProgress(assignments: scratch.ScratchAssignment[], includeRows = true, selectedStudent = 0) {
        if (!assignments.length && !this.actor.isTeacher) return { assignmentStates: {}, learnerRows: {}, currentLearners: [] as number[] };
        const { currentLearners, stateFor, historicalLearners } = await this.assignmentData(assignments, includeRows, selectedStudent);
        const learnerRows: Record<string, ReturnType<typeof learnerAssignmentState>[]> = {};
        const assignmentStates: Record<string, ReturnType<typeof learnerAssignmentState> | ReturnType<typeof teacherAssignmentSummary>> = {};
        for (const assignment of assignments) {
            const id = assignment._id.toHexString();
            const assigned = (uid: number) => assignment.audience !== 'selected' || assignment.recipientIds?.includes(uid);
            const current = new Set(currentLearners.filter((uid) => (!selectedStudent || uid === selectedStudent) && assigned(uid)));
            const historical = this.actor.isTeacher && includeRows ? historicalLearners(assignment) : [];
            const uids = this.actor.isTeacher ? [...new Set([...current, ...historical])] : [this.actor.uid];
            const rows = uids.map((uid) => {
                const state = stateFor(assignment, uid);
                if (this.actor.isTeacher && !current.has(uid)) state.historical = true;
                return state;
            });
            if (includeRows) learnerRows[id] = sortAssignmentLearners(rows);
            assignmentStates[id] = this.actor.isTeacher ? teacherAssignmentSummary(rows) : rows[0];
        }
        return { assignmentStates, learnerRows, currentLearners };
    }

    async learnerAssignmentOverview(assignments: scratch.ScratchAssignment[], requested: number) {
        scratch.requireTeacher(this.actor);
        const { currentLearners, historicalByAssignment, stateFor } = await this.assignmentData(assignments, false);
        if (requested && !currentLearners.includes(requested)) throw new ValidationError('student', null, '请选择当前域的学员。');
        const names = await user.getListForRender(this.actor.domainId, currentLearners, !!this.user?.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO));
        const studentOptions = assignmentLearnerRoster(currentLearners.map((uid) => ({
            uid, name: names[uid]?.displayName || names[uid]?.uname || String(uid), uname: names[uid]?.uname || '',
        })), assignments, historicalByAssignment, stateFor);
        const selectedLearner = requested ? studentOptions.find((s) => s.uid === requested) : studentOptions[0];
        const selectedStudent = selectedLearner?.uid || 0;
        const assigned = selectedStudent ? assignments.filter((item) => receivesAssignment(item, selectedStudent)) : [];
        const assignmentStates = Object.fromEntries(assigned.map((item) => {
            const row = stateFor(item, selectedStudent);
            return [item._id.toHexString(), {
                ...teacherAssignmentSummary([row]), submissionId: row.submissionId, submittedAt: row.submittedAt,
                reviewed: row.reviewed, fullyCorrect: row.fullyCorrect, workId: row.workId, hasSavedWork: row.hasSavedWork,
                objectiveTotal: row.objectiveTotal, objectiveAnswered: row.objectiveAnswered, objectiveCorrect: row.objectiveCorrect,
            }];
        }));
        return { studentOptions, selectedLearner, selectedStudent, assignmentStates };
    }

    async isCurrentLearner(uid: number) {
        const member = await domain.collUser.findOne({ domainId: this.actor.domainId, uid, join: true, blockedByStudentManagement: { $ne: true } });
        return !!member && (await this.assignmentLearners([member])).has(uid);
    }

    async nextLearnerReview(uid: number): Promise<string | null> {
        scratch.requireTeacher(this.actor);
        const domainId = this.actor.domainId;
        if (!await this.isCurrentLearner(uid)) return null;
        const assignments = await scratch.listAssignments({ domainId, uid, isTeacher: false }).project({ _id: 1 }).toArray();
        // Pick the latest version *before* filtering reviewed work, or an older
        // unreviewed draft would reappear after its replacement was graded.
        const next = await scratch.submissions.aggregate<{ _id: ObjectId }>([
            { $match: { domainId, owner: uid, assignmentId: { $in: assignments.map((item) => item._id) } } },
            { $sort: { createdAt: -1, _id: -1 } },
            { $group: { _id: '$assignmentId', latest: { $first: { _id: '$_id', reviewedAt: '$reviewedAt', createdAt: '$createdAt' } } } },
            { $match: { 'latest.reviewedAt': null } },
            { $sort: { 'latest.createdAt': 1, 'latest._id': 1 } }, { $limit: 1 }, { $project: { _id: '$latest._id' } },
        ]).next();
        return next?._id.toHexString() || null;
    }

    upload(name = 'file', required = true) {
        const file = this.request.files?.[name];
        if (!file || !file.size) {
            if (required) throw new ValidationError(name);
            return undefined;
        }
        if (file.size > SCRATCH_MAX_FILE_SIZE) throw new ValidationError(name, null, '文件不能超过 20 MB。');
        return file;
    }

    assignmentInput(): scratch.AssignmentInput {
        const { title, description, deadline } = this.request.body;
        let parsed: Date = null;
        if (deadline) {
            const time = moment.tz(deadline, 'YYYY-MM-DDTHH:mm', true, this.user.timeZone || 'Asia/Shanghai');
            if (!time.isValid()) throw new ValidationError('deadline');
            parsed = time.toDate();
        }
        const { projectRequired, objectivePaperIds, assignmentMode, projectProblemId, audience, recipientIds } = this.request.body;
        const audienceInput = { ...(audience !== undefined ? { audience } : {}), ...(recipientIds !== undefined ? { recipientIds } : {}) };
        if (assignmentMode !== undefined && !['project', 'objective', 'mixed'].includes(assignmentMode)) throw new ValidationError('assignmentMode');
        if (projectRequired !== undefined && ![true, false, 'true', 'false', '1', '0'].includes(projectRequired)) {
            throw new ValidationError('projectRequired');
        }
        if (assignmentMode) {
            const ids = assignmentMode === 'project' ? [] : scratchObjective.parsePaperIds(objectivePaperIds);
            if (assignmentMode !== 'project' && !ids.length) throw new ValidationError('objectivePaperIds', null, '请先选择一套客观题');
            return { ...audienceInput, title, description, deadline: parsed, projectRequired: assignmentMode !== 'objective', objectivePaperIds: ids,
                ...(projectProblemId !== undefined ? { projectProblemId } : {}) };
        }
        return {
            ...audienceInput, title, description, deadline: parsed,
            ...(projectRequired !== undefined ? { projectRequired: [true, 'true', '1'].includes(projectRequired) } : {}),
            ...(objectivePaperIds !== undefined ? { objectivePaperIds: scratchObjective.parsePaperIds(objectivePaperIds) } : {}),
            ...(projectProblemId !== undefined ? { projectProblemId } : {}),
        };
    }

    materialSaved() {
        if (this.request.body.materialResponse === 'json') {
            this.response.type = 'application/json';
            this.response.body = { ok: true };
        } else this.response.redirect = this.url('scratch_materials');
    }

    async materialInput() {
        const { title, category, recipientIds, assignmentId, audience } = this.request.body;
        const parts = Array.isArray(recipientIds) ? recipientIds : `${recipientIds || ''}`.split(/[\s,，]+/).filter(Boolean);
        const ids = [...new Set<number>(parts.map((part) => +part))];
        if (ids.some((id) => !Number.isSafeInteger(id) || id < 1) || ids.length > 500) throw new ValidationError('recipientIds');
        const linked = objectId(assignmentId, 'assignmentId', true);
        // Old forms omit audience. With an explicit selection, never interpret an empty list as a broadcast.
        if (audience !== undefined) {
            if (audience !== 'all' && audience !== 'selected') throw new ValidationError('audience');
            if (audience === 'selected' && !ids.length) throw new ValidationError('recipientIds', null, '请先选择接收素材的学员。');
            if (audience === 'all' && ids.length) throw new ValidationError('recipientIds');
            if (linked) {
                const task = await scratch.requireActiveAssignment(this.actor, linked);
                if (task.kind === 'problem') throw new ValidationError('assignmentId');
                if (task.audience === 'selected' && ids.some((id) => !task.recipientIds?.includes(id))) {
                    throw new ValidationError('recipientIds', null, '请只选择这份作业的接收学员。');
                }
            }
        }
        if (ids.length) {
            const members = await domain.collUser.find({ domainId: this.domain._id, uid: { $in: ids }, join: true,
                blockedByStudentManagement: { $ne: true } }).project<{ uid: number, role?: string }>({ uid: 1, role: 1 }).toArray();
            const count = audience === undefined ? members.length : (await this.assignmentLearners(members)).size;
            if (count !== ids.length) throw new ValidationError('recipientIds', null, '接收名单有变动，请重新选择当前课堂的学员。');
        }
        return { title, category, recipientIds: ids, assignmentId: linked };
    }
}

export class ScratchMainHandler extends ScratchHandler {
    async get() {
        const ownScope = { domainId: this.actor.domainId, owner: this.actor.uid };
        const [assignments, works, submissions, continuationWork] = await Promise.all([
            scratch.listAssignments(this.actor).limit(6).toArray(),
            scratch.listWorks(this.actor).limit(6).toArray(),
            scratch.listSubmissions(this.actor).limit(6).toArray(),
            scratch.listWorks(this.actor, undefined, this.actor.uid, true).limit(1).next(),
        ]);
        const assignmentScope = { ...ownScope, assignmentId: { $in: assignments.map((assignment) => assignment._id) } };
        const [assignmentWorks, latestSubmissions] = assignments.length ? await Promise.all([
            scratch.works.find(assignmentScope).limit(6).toArray(),
            scratch.submissions.aggregate<{ _id: ObjectId, submissionId: ObjectId, reviewedAt: Date | null, grade?: string, reviewStatus?: unknown }>([
                { $match: assignmentScope },
                { $sort: { createdAt: -1, _id: -1 } },
                { $group: { _id: '$assignmentId', submissionId: { $first: '$_id' }, reviewedAt: { $first: '$reviewedAt' },
                    grade: { $first: '$grade' }, reviewStatus: { $first: '$reviewStatus' } } },
            ]).toArray(),
        ]) : [[], []];
        const assignmentStates = Object.fromEntries(assignments.map((assignment) => {
            const work = assignmentWorks.find((item) => item.assignmentId.equals(assignment._id));
            const submission = latestSubmissions.find((item) => item._id.equals(assignment._id));
            return [assignment._id.toHexString(), {
                workId: work?._id || null,
                hasSavedWork: !!work?.currentFileId,
                submitted: !!submission,
                reviewed: !!submission?.reviewedAt,
                changesRequested: submissionReviewStatus(submission) === 'changes_requested',
                reviewStatus: submissionReviewStatus(submission),
                fullyCorrect: submissionFullyCorrect(submission),
                submissionId: submission?.submissionId || null,
            }];
        }));
        await this.renderScratch('scratch_main.html', { assignments, works, submissions, continuationWork, assignmentStates });
    }
}
export class ScratchWorksHandler extends ScratchHandler {
    async get() {
        const page = Math.max(1, Math.floor(+this.request.query.page || 1));
        const ownerQuery = this.request.query.owner;
        let selectedOwner: number = null;
        if (ownerQuery !== undefined && ownerQuery !== '') {
            if (typeof ownerQuery !== 'string' || !/^[1-9]\d*$/.test(ownerQuery)) throw new ValidationError('owner');
            selectedOwner = +ownerQuery;
            if (!Number.isSafeInteger(selectedOwner) || selectedOwner < 1) throw new ValidationError('owner');
            if (!this.actor.isTeacher && selectedOwner !== this.actor.uid) throw new PermissionError('Scratch 作品访问');
            if (this.actor.isTeacher && selectedOwner !== this.actor.uid
                && !await domain.collUser.findOne({ domainId: this.domain._id, uid: selectedOwner, join: true })) {
                throw new ValidationError('owner', null, '请选择当前域的学员。');
            }
        }
        const [works, numPages, count] = await scratch.paginateScratch(scratch.listWorks(this.actor, undefined, selectedOwner), page, 50);
        let studentOptions: { uid: number, uname: string }[] = [];
        if (this.actor.isTeacher) {
            const owners = await scratch.works.distinct('owner', { domainId: this.domain._id });
            const members = await domain.collUser.find({ domainId: this.domain._id, uid: { $in: owners }, join: true })
                .project<{ uid: number }>({ uid: 1 }).toArray();
            const ids = members.map((member) => member.uid);
            if (owners.includes(this.actor.uid) && !ids.includes(this.actor.uid)) ids.push(this.actor.uid);
            const names = await user.getListForRender(this.domain._id, ids, false);
            studentOptions = ids.map((uid) => ({ uid, uname: names[uid]?.displayName || names[uid]?.uname || String(uid) }))
                .sort((a, b) => a.uname.localeCompare(b.uname, 'zh-CN'));
        }
        await this.renderScratch('scratch_works.html', { works, page, numPages, count, studentOptions, selectedOwner });
    }

    async post() {
        await this.limitRate('scratch_create', 60, 20);
        const work = this.request.body.materialId
            ? await scratch.createWorkFromMaterial(this.actor, objectId(this.request.body.materialId, 'materialId'), this.request.body.title)
            : await scratch.createWork(this.actor, this.request.body.title);
        this.response.redirect = this.url('scratch_editor', { query: { workId: work._id } });
    }
}
export class ScratchWorkHandler extends ScratchHandler {
    wantsJson() {
        return this.request.json || `${this.request.headers.accept || ''}`.includes('application/json');
    }

    async get() {
        const work = await scratch.getWork(this.actor, this.routeId('workId'));
        const [submissions, assignment] = await Promise.all([
            scratch.listSubmissions(this.actor, { workId: work._id }).limit(50).toArray(),
            work.assignmentId ? scratch.getAssignment(this.actor, work.assignmentId) : null,
        ]);
        await this.renderScratch('scratch_work.html', { work, submissions, assignment });
    }

    async post() {
        if (this.request.body.operation) return;
        const workId = this.routeId('workId');
        await scratch.renameWork(this.actor, workId, this.request.body.title);
        if (this.wantsJson()) {
            this.response.type = 'application/json';
            this.response.body = { ok: true, workId: workId.toHexString(), title: `${this.request.body.title}`.trim() };
        } else this.response.redirect = this.url('scratch_work', { workId });
    }

    async postCopy() {
        const work = await scratch.copyWork(this.actor, this.routeId('workId'));
        if (this.wantsJson()) {
            this.response.type = 'application/json';
            this.response.body = { ok: true, workId: work._id.toHexString(), title: work.title };
        } else this.response.redirect = this.url('scratch_editor', { query: { workId: work._id } });
    }

    async postDelete() {
        await scratch.deleteWork(this.actor, this.routeId('workId'));
        if (this.wantsJson()) {
            this.response.type = 'application/json';
            this.response.body = { ok: true };
        } else this.response.redirect = this.url('scratch_works');
    }
}
export class ScratchAssignmentsHandler extends ScratchHandler {
    async get() {
        const requestedPage = Math.max(1, Math.floor(+this.request.query.page || 1));
        const showDeleted = this.request.query.status === 'deleted';
        if (showDeleted) scratch.requireTeacher(this.actor);
        const teacher = this.actor.isTeacher;
        const q = teacher ? String(this.request.query.q || '').trim().slice(0, 120) : '';
        const studentView = teacher && !showDeleted && this.request.query.view !== 'assignments';
        const requestedStudent = studentView ? assignmentStudent(this.request.query.student) : 0;
        const filter = !showDeleted && (teacher ? ['pending', 'incomplete', 'changes_requested', 'completed'] : ['todo', 'completed', 'feedback'])
            .includes(`${this.request.query.filter || ''}`) ? `${this.request.query.filter}` : '';
        const available = await scratch.listAssignments(this.actor, showDeleted).project<scratch.ScratchAssignment>({
            _id: 1, domainId: 1, owner: 1, title: 1, deadline: 1, createdAt: 1, updatedAt: 1, audience: 1, recipientIds: 1,
            deletedAt: 1, projectRequired: 1, 'objectiveQuiz.revision': 1, 'objectiveQuiz.paperIds': 1,
            'objectiveQuiz.items.id': 1, 'objectiveQuiz.items.score': 1,
        }).toArray();
        // The roster and its totals cover the whole class even while the teacher
        // searches within one learner's homework or changes pages.
        const overview = studentView ? await this.learnerAssignmentOverview(available, requestedStudent) : null;
        const allAssignments = available.filter((item) => (!q || item.title.toLowerCase().includes(q.toLowerCase()))
            && (!overview || Object.hasOwn(overview.assignmentStates, item._id.toHexString())));
        const allStates = overview ? Object.fromEntries(allAssignments.map((item) => {
            const id = item._id.toHexString();
            return [id, overview.assignmentStates[id]];
        })) : (await this.assignmentProgress(allAssignments, false)).assignmentStates;
        const states = Object.values(allStates);
        const assignmentSummary = this.actor.isTeacher ? {
            total: allAssignments.length,
            pendingReview: states.reduce((sum, state: any) => sum + state.pendingReview, 0),
            changesRequested: states.reduce((sum, state: any) => sum + state.changesRequested, 0),
            pendingAssignments: states.filter((state: any) => state.pendingReview).length,
            returnedAssignments: states.filter((state: any) => state.changesRequested).length,
            incomplete: states.filter((state: any) => state.completed < state.total).length,
            completed: states.filter((state: any) => state.total > 0 && state.completed === state.total).length,
        } : {
            total: allAssignments.length,
            todo: states.filter((state: any) => !state.completed).length,
            completed: states.filter((state: any) => state.completed).length,
            feedback: states.filter((state: any) => state.hasFeedback).length,
        };
        const filtered = allAssignments.filter((assignment) => {
            const state: any = allStates[assignment._id.toHexString()];
            if (filter === 'pending') return state.pendingReview > 0;
            if (filter === 'changes_requested') return state.changesRequested > 0;
            if (filter === 'incomplete') return state.completed < state.total;
            if (filter === 'todo') return !state.completed;
            if (filter === 'completed') return teacher ? state.total > 0 && state.completed === state.total : state.completed;
            if (filter === 'feedback') return state.hasFeedback;
            return true;
        });
        const count = filtered.length;
        const numPages = Math.max(1, Math.ceil(count / 30));
        const page = teacher ? Math.min(requestedPage, numPages) : requestedPage;
        const assignments = filtered.slice((page - 1) * 30, page * 30);
        const assignmentStates = Object.fromEntries(assignments.map((assignment) => [assignment._id.toHexString(), allStates[assignment._id.toHexString()]]));
        await this.renderScratch('scratch_assignments.html', { assignments, assignmentStates, assignmentSummary, filter, page, numPages, count, showDeleted,
            ...(teacher ? { q, studentView, studentOptions: overview?.studentOptions || [], selectedLearner: overview?.selectedLearner,
                selectedStudent: overview?.selectedStudent || 0, selectedName: overview?.selectedLearner?.name, now: new Date() } : {}) });
    }
}

export class ScratchProblemMainHandler extends ScratchHandler {
    async get() {
        const q = `${this.request.query.q || ''}`.trim().slice(0, 120);
        const kind = ['project', 'objective'].includes(`${this.request.query.type || this.request.query.kind}`)
            ? `${this.request.query.type || this.request.query.kind}` : '';
        const page = Math.max(1, Math.floor(+this.request.query.page || 1));
        const [projects, papers] = await Promise.all([
            scratch.assignments.find({ domainId: this.actor.domainId, kind: 'problem', problemPaperId: { $exists: false },
                ...(!this.actor.isTeacher ? { hidden: { $ne: true } } : {}) })
                .project<scratch.ScratchAssignment>({ _id: 1, title: 1, tags: 1, hidden: 1, updatedAt: 1 })
                .sort({ createdAt: -1 }).toArray(),
            scratchObjective.listPublicPapers(this.actor),
        ]);
        const problemCodes = await ensureDomainProblemCodes(this.actor.domainId);
        const projectIds = projects.map((problem) => problem._id);
        const [workDocs, submissionStats, backingDocs, linkedAssignments] = await Promise.all([
            scratch.works.find({ domainId: this.actor.domainId, owner: this.actor.uid, assignmentId: { $in: projectIds } })
                .project<{ assignmentId: ObjectId }>({ _id: 0, assignmentId: 1 }).toArray(),
            scratch.submissions.aggregate<{ _id: ObjectId, count: number, pending: number, ownState: string,
                ownReview?: { reviewedAt?: Date, grade?: string, reviewStatus?: unknown } }>([
                { $match: { domainId: this.actor.domainId, assignmentId: { $in: projectIds },
                    ...(!this.actor.isTeacher ? { owner: this.actor.uid } : {}) } },
                { $sort: { createdAt: -1, _id: -1 } },
                { $group: {
                    _id: { assignmentId: '$assignmentId', owner: '$owner' }, count: { $sum: 1 },
                    pending: { $sum: { $cond: [{ $ifNull: ['$reviewedAt', false] }, 0, 1] } },
                    latestReviewed: { $first: { $ifNull: ['$reviewedAt', false] } },
                    latestGrade: { $first: '$grade' }, latestReviewStatus: { $first: '$reviewStatus' },
                } },
                { $group: {
                    _id: '$_id.assignmentId', count: { $sum: '$count' }, pending: { $sum: '$pending' },
                    ownState: { $max: { $cond: [{ $eq: ['$_id.owner', this.actor.uid] },
                        { $cond: ['$latestReviewed', 'reviewed', 'submitted'] }, ''] } },
                    ownReview: { $max: { $cond: [{ $eq: ['$_id.owner', this.actor.uid] },
                        { reviewedAt: '$latestReviewed', grade: '$latestGrade', reviewStatus: '$latestReviewStatus' }, null] } },
                } },
            ]).toArray(),
            scratch.assignments.find({ domainId: this.actor.domainId, kind: 'problem', problemPaperId: { $in: papers.map((paper) => paper.paperId) } })
                .project<Pick<scratch.ScratchAssignment, '_id' | 'problemPaperId' | 'problemPaperRevision'>>({ _id: 1, problemPaperId: 1, problemPaperRevision: 1 }).toArray(),
            !this.actor.isTeacher && projectIds.length ? scratch.listAssignments(this.actor)
                .project<Pick<scratch.ScratchAssignment, '_id' | 'sourceProblemId' | 'updatedAt'>>({ _id: 1, sourceProblemId: 1, updatedAt: 1 }).toArray() : [],
        ]);
        const visibleProjects = new Set(projectIds.map(String));
        const assignmentById = new Map(linkedAssignments.map((assignment) => [`${assignment._id}`, assignment]));
        const candidateIds = [...projectIds, ...linkedAssignments.map((assignment) => assignment._id)];
        const projectSubmissions = candidateIds.length ? await scratch.submissions.find({
            domainId: this.actor.domainId, owner: this.actor.uid,
            assignmentId: { $in: candidateIds },
        }).sort({ createdAt: -1, _id: -1 }).project<Pick<scratch.ScratchSubmission, '_id' | 'assignmentId' | 'sourceProblemId' | 'createdAt' | 'reviewedAt' | 'grade' | 'reviewStatus'>>({
            _id: 1, assignmentId: 1, sourceProblemId: 1, createdAt: 1, reviewedAt: 1, grade: 1, reviewStatus: 1,
        }).toArray() : [];
        const acceptedByProject = new Map<string, typeof projectSubmissions[number]>();
        const latestByProject = new Map<string, typeof projectSubmissions[number]>();
        for (const submission of projectSubmissions) {
            const directId = `${submission.assignmentId}`;
            const assignment = assignmentById.get(directId);
            // New snapshots never follow the teacher's subsequently editable source.
            // A legacy submission may use the current source only if no authored
            // assignment edit occurred after that submission was created.
            const sourceId = Object.hasOwn(submission, 'sourceProblemId') ? `${submission.sourceProblemId || ''}`
                : assignment?.updatedAt instanceof Date && submission.createdAt instanceof Date
                    && assignment.updatedAt.getTime() < submission.createdAt.getTime() ? `${assignment.sourceProblemId || ''}` : '';
            const id = visibleProjects.has(directId) ? directId : visibleProjects.has(sourceId) ? sourceId : null;
            if (!id) continue;
            if (!latestByProject.has(id)) latestByProject.set(id, submission);
            if (submissionFullyCorrect(submission) && !acceptedByProject.has(id)) acceptedByProject.set(id, submission);
        }
        const quizResults = await scratchObjective.results.aggregate<{ _id: ObjectId, answered: number, correct: number, correctIds: string[] }>([
            { $match: { domainId: this.actor.domainId, owner: this.actor.uid, assignmentId: { $in: backingDocs.map((entry) => entry._id) } } },
            { $project: { assignmentId: 1, answers: { $objectToArray: '$answers' } } },
            { $unwind: '$answers' },
            { $group: {
                _id: '$assignmentId', answered: { $sum: 1 }, correct: { $sum: { $cond: ['$answers.v.correct', 1, 0] } },
                correctIds: { $push: { $cond: ['$answers.v.correct', '$answers.k', null] } },
            } },
        ]).toArray();
        const workByAssignment = new Set(workDocs.map((entry) => `${entry.assignmentId}`));
        const statsByAssignment = new Map(submissionStats.map((entry) => [`${entry._id}`, entry]));
        const backingByPaper = new Map(backingDocs.map((entry) => [`${entry.problemPaperId}:${entry.problemPaperRevision}`, entry]));
        const resultsByAssignment = new Map(quizResults.map((entry) => [`${entry._id}`, entry]));
        const projectItems = projects.map((problem) => {
            const work = workByAssignment.has(`${problem._id}`);
            const history = statsByAssignment.get(`${problem._id}`);
            const latest = latestByProject.get(`${problem._id}`);
            const latestReview = submissionReviewStatus(latest);
            const latestStatus = latest ? (latestReview === 'accepted' ? 'ac' : latestReview === 'changes_requested'
                ? 'changes_requested' : latestReview === 'completed' ? 'reviewed' : 'submitted') : (work ? 'draft' : 'new');
            const accepted = acceptedByProject.get(`${problem._id}`);
            const passed = !!accepted;
            return {
                id: problem._id.toHexString(), kind: 'project', title: problem.title, tags: problem.tags || [], hidden: !!problem.hidden,
                problemCode: problemCodes.get(problemCodeKey('project', problem._id))!,
                url: this.url('scratch_problem_detail', { problemId: problem._id }),
                editUrl: this.actor.isTeacher ? this.url('scratch_problem_edit', { problemId: problem._id }) : null,
                status: passed ? 'ac' : latestStatus, latestStatus, passed,
                latestUrl: latest ? (`${latest.assignmentId}` === `${problem._id}`
                    ? this.url('scratch_problem_detail', { problemId: problem._id })
                    : this.url('scratch_assignment', { assignmentId: latest.assignmentId })) : null,
                acceptedUrl: accepted ? this.url('scratch_submission', { submissionId: accepted._id }) : null,
                questionCount: 1, submissionCount: history?.count || 0, pendingCount: history?.pending || 0,
                updatedAt: problem.updatedAt,
            };
        });
        const paperItems = papers.map((paper) => {
            const backing = backingByPaper.get(`${paper.paperId}:${paper.revision}`);
            const result = backing ? resultsByAssignment.get(`${backing._id}`) : null;
            const progress = {
                total: paper.questionCount, answered: result?.answered || 0,
                completed: result?.answered === paper.questionCount, correct: result?.correct || 0,
                score: (result?.correctIds || []).reduce((sum, id) => sum + (paper.scores[Number(id) - 1] || 0), 0), totalScore: paper.totalScore,
            };
            return {
                id: `${paper.paperId}`, kind: 'objective', title: paper.title, tags: paper.tags, hidden: paper.hidden,
                problemCode: problemCodes.get(problemCodeKey('objective', paper.paperId))!,
                url: this.url(paper.hidden ? 'scratch_problem_paper_edit' : 'scratch_problem_paper', { paperId: paper.paperId }),
                editUrl: this.actor.isTeacher ? this.url('scratch_problem_paper_edit', { paperId: paper.paperId }) : null,
                questionCount: paper.questionCount, totalScore: paper.totalScore,
                status: progress.completed ? (progress.total > 0 && progress.correct === progress.total ? 'ac' : 'completed')
                    : progress.answered ? 'draft' : 'new', ...progress,
            };
        });
        const all = [...projectItems, ...paperItems].sort(compareProblemCodes);
        const filtered = all.filter((item) => (!kind || item.kind === kind)
            && (!q || `${item.problemCode} ${item.title} ${item.tags.join(' ')}`.toLocaleLowerCase().includes(q.toLocaleLowerCase())));
        const stats = { total: all.length, project: projects.length, objective: papers.length,
            pendingReview: this.actor.isTeacher ? submissionStats.reduce((sum, entry) => sum + entry.pending, 0) : 0 };
        await this.renderScratch('scratch_problem_main.html', {
            problems: filtered.slice((page - 1) * 24, page * 24), q, kind, type: kind, page,
            numPages: Math.ceil(filtered.length / 24), count: filtered.length, stats,
        });
    }
}

export class ScratchProblemCreateHandler extends ScratchHandler {
    async get() {
        scratch.requireTeacher(this.actor);
        await this.renderScratch('scratch_problem_create.html', {});
    }
}

export class ScratchProblemEditHandler extends ScratchHandler {
    async get() {
        scratch.requireTeacher(this.actor);
        const problem = this.request.params.problemId ? await scratch.getAssignment(this.actor, this.routeId('problemId')) : null;
        if (problem && (problem.kind !== 'problem' || problem.problemPaperId)) throw new NotFoundError('Scratch 创作题');
        await this.renderScratch('scratch_problem_edit.html', { problem: problem ? { ...problem,
            problemCode: await getProblemCode(this.actor, 'project', problem._id) } : null, tagInput: problem?.tags?.join(', ') || '' });
    }

    async post() {
        scratch.requireTeacher(this.actor);
        await this.limitRate('scratch_problem', 60, 20);
        const problem = await scratch.writeProblem(this.actor, this.request.body,
            this.request.params.problemId ? this.routeId('problemId') : undefined, this.upload('template', false));
        this.response.redirect = this.url('scratch_problem_detail', { problemId: problem._id });
    }
}

export class ScratchProblemHandler extends ScratchHandler {
    async get() {
        const problem = await scratch.getAssignment(this.actor, this.routeId('problemId'));
        if (problem.kind !== 'problem' || problem.problemPaperId) throw new NotFoundError('Scratch 创作题');
        const [work, submissions] = await Promise.all([
            scratch.works.findOne({ domainId: this.actor.domainId, assignmentId: problem._id, owner: this.actor.uid }),
            scratch.listSubmissions(this.actor, { assignmentId: problem._id }).limit(100).toArray(),
        ]);
        await this.renderScratch('scratch_problem_detail.html', {
            problem: { ...problem, id: problem._id, kind: 'project', tags: problem.tags || [],
                problemCode: await getProblemCode(this.actor, 'project', problem._id),
                editUrl: this.actor.isTeacher ? this.url('scratch_problem_edit', { problemId: problem._id }) : null,
                assignmentUrl: this.actor.isTeacher ? this.url('scratch_assignment_create', { query: { projectProblemId: problem._id } }) : null }, work, submissions,
        });
    }

    async post() {
        await this.limitRate('scratch_problem_start', 60, 30);
        const problem = await scratch.getAssignment(this.actor, this.routeId('problemId'));
        if (problem.kind !== 'problem' || problem.problemPaperId) throw new NotFoundError('Scratch 创作题');
        const work = await scratch.createWork(this.actor, problem.title, problem._id);
        this.response.redirect = this.url('scratch_editor', { query: { workId: work._id } });
    }
}

export class ScratchProblemPaperHandler extends ScratchHandler {
    paperId() {
        const value = Number(this.request.params.paperId);
        if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError('paperId');
        return value;
    }

    async get() {
        const paperId = this.paperId();
        const paper = await scratchObjective.getPublicPaper(this.actor, paperId);
        const backing = await scratchObjective.getPracticeAssignment(this.actor, paperId);
        const state = backing ? await scratchObjective.getState(this.actor, backing) : null;
        await this.renderScratch('scratch_problem_detail.html', {
            problem: {
                id: paperId, kind: 'objective', title: paper.title, tags: paper.tag || [],
                problemCode: await getProblemCode(this.actor, 'objective', paperId),
                description: '', questionCount: paper.objectivePaper.items.length,
                totalScore: paper.objectivePaper.items.reduce((sum, item) => sum + item.score, 0),
                editUrl: this.actor.isTeacher ? this.url('scratch_problem_paper_edit', { paperId }) : null,
                assignmentUrl: this.actor.isTeacher ? this.url('scratch_assignment_create', { query: { objectivePaperId: paperId } }) : null,
            },
            objectiveQuiz: state ? {
                total: state.total, answered: state.answered, correct: state.correct, score: state.score, completed: state.completed,
                url: this.url('scratch_objective_quiz', { assignmentId: backing._id }),
            } : null, work: null, submissions: [],
        });
    }

    async post() {
        await this.limitRate('scratch_problem_start', 60, 30);
        const backing = await scratchObjective.getPracticeAssignment(this.actor, this.paperId(), true);
        this.response.redirect = this.url('scratch_objective_quiz', { assignmentId: backing._id });
    }
}

export class ScratchProblemPaperEditHandler extends ScratchProblemPaperHandler {
    async get() {
        const problem = await scratchObjective.getEditablePaper(this.actor, this.paperId());
        await this.renderScratch('scratch_problem_paper_edit.html', { problem, tagInput: problem.tags.join(', ') });
    }

    async post() {
        scratch.requireTeacher(this.actor);
        await this.limitRate('scratch_problem', 60, 20);
        const problem = await scratchObjective.editPaperMetadata(this.actor, this.paperId(), this.request.body);
        this.response.redirect = problem.hidden ? this.url('scratch_problem_main')
            : this.url('scratch_problem_paper', { paperId: problem.paperId });
    }
}

export class ScratchProblemReviewHandler extends ScratchHandler {
    async get() {
        scratch.requireTeacher(this.actor);
        const status = ['pending', 'reviewed', 'all'].includes(`${this.request.query.status}`) ? `${this.request.query.status}` : 'pending';
        const q = `${this.request.query.q || ''}`.trim().slice(0, 120);
        const page = Math.max(1, Math.floor(+this.request.query.page || 1));
        const projects = await scratch.assignments.find({ domainId: this.actor.domainId, kind: 'problem', problemPaperId: { $exists: false } })
            .project<scratch.ScratchAssignment>({ _id: 1, title: 1 }).toArray();
        const base = { domainId: this.actor.domainId, assignmentId: { $in: projects.map((entry) => entry._id) } };
        const filter: Record<string, any> = { ...base,
            ...(status === 'all' ? {} : { reviewedAt: status === 'reviewed' ? { $ne: null } : null }) };
        if (q) {
            const owners = await scratch.submissions.distinct('owner', base);
            const regex = new RegExp(escapeRegExp(q), 'i');
            const [accounts, members] = await Promise.all([
                user.coll.find({ _id: { $in: owners }, $or: [{ uname: regex }, { displayName: regex }] })
                    .project<{ _id: number }>({ _id: 1 }).toArray(),
                domain.collUser.find({ domainId: this.actor.domainId, uid: { $in: owners }, displayName: regex })
                    .project<{ uid: number }>({ _id: 0, uid: 1 }).toArray(),
            ]);
            const matchedIds = [...new Set([...accounts.map((entry) => entry._id), ...members.map((entry) => entry.uid),
                ...owners.filter((uid) => `${uid}`.includes(q))])];
            filter.$or = [{ assignmentId: { $in: projects.filter((entry) => entry.title.toLocaleLowerCase().includes(q.toLocaleLowerCase())).map((entry) => entry._id) } },
                { owner: { $in: matchedIds } }];
        }
        const [docs, count, total, pending] = await Promise.all([
            scratch.submissions.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 30).limit(30)
                .project<scratch.ScratchSubmission>({ _id: 1, owner: 1, workId: 1, assignmentId: 1, revision: 1, createdAt: 1, reviewedAt: 1, reviewStatus: 1, grade: 1 }).toArray(),
            scratch.submissions.countDocuments(filter), scratch.submissions.countDocuments(base),
            scratch.submissions.countDocuments({ ...base, reviewedAt: null }),
        ]);
        const names = await user.getListForRender(this.actor.domainId, [...new Set(docs.map((entry) => entry.owner))], false);
        const projectsById = new Map(projects.map((entry) => [`${entry._id}`, entry]));
        const rows = docs.map((entry) => ({
            ...entry, assignmentTitle: projectsById.get(`${entry.assignmentId}`)?.title || 'Scratch 创作题',
            problemUrl: this.url('scratch_problem_detail', { problemId: entry.assignmentId }),
            studentName: names[entry.owner]?.displayName || names[entry.owner]?.uname || `${entry.owner}`,
            url: this.url('scratch_submission', { submissionId: entry._id }),
            editorUrl: this.url('scratch_editor', { query: { submissionId: entry._id, inspect: 'true' } }),
        }));
        await this.renderScratch('scratch_problem_review.html', {
            submissions: rows, status, q, page, numPages: Math.ceil(count / 30), count,
            stats: { total, pending, reviewed: total - pending },
        });
    }
}

// A learner link is a navigation scope, never a substitute for the owner,
// assignment audience or domain checks used when writing a review.
function assignmentStudent(query: unknown, form?: unknown) {
    const parse = (value: unknown) => {
        if (value == null || value === '') return 0;
        if ((typeof value !== 'string' && typeof value !== 'number') || !/^[1-9]\d*$/.test(String(value))
            || !Number.isSafeInteger(Number(value))) throw new ValidationError('student');
        return Number(value);
    };
    const requested = parse(query);
    const submitted = parse(form);
    if (requested && submitted && requested !== submitted) throw new ValidationError('student');
    return requested || submitted;
}

function receivesAssignment(assignment: scratch.ScratchAssignment, student: number) {
    return !assignment.deletedAt && assignment.kind !== 'problem'
        && (assignment.audience !== 'selected' || assignment.recipientIds?.includes(student));
}

export class ScratchAssignmentEditHandler extends ScratchHandler {
    async get() {
        scratch.requireTeacher(this.actor);
        const id = this.request.params.assignmentId ? this.routeId('assignmentId') : null;
        const assignment = id ? await scratch.requireActiveAssignment(this.actor, id) : null;
        if (assignment?.kind === 'problem') {
            this.response.redirect = assignment.problemPaperId
                ? this.url('scratch_problem_paper', { paperId: assignment.problemPaperId })
                : this.url('scratch_problem_edit', { problemId: assignment._id });
            return;
        }
        const deadlineInput = assignment?.deadline
            ? moment(assignment.deadline).tz(this.user.timeZone || 'Asia/Shanghai').format('YYYY-MM-DDTHH:mm') : '';
        const [objectivePapers, projectProblems] = await Promise.all([
            scratchObjective.listPapers(this.actor),
            scratch.assignments.find({ domainId: this.actor.domainId, kind: 'problem', problemPaperId: { $exists: false },
                projectRequired: { $ne: false } })
                .project<scratch.ScratchAssignment>({ _id: 1, title: 1, tags: 1, templateFileId: 1, hidden: 1 })
                .sort({ createdAt: -1 }).toArray(),
        ]);
        const selectedPaper = Number(this.request.query.objectivePaperId);
        const selectedProjectProblem = !assignment && this.request.query.projectProblemId
            ? await scratch.getProjectProblem(this.actor, objectId(this.request.query.projectProblemId, 'projectProblemId')) : null;
        const projectInfo = (problem: scratch.ScratchAssignment) => ({
            id: problem._id.toHexString(), title: problem.title, tags: problem.tags || [], hidden: !!problem.hidden,
            templateFileId: problem.templateFileId?.toHexString() || null,
            url: this.url('scratch_problem_detail', { problemId: problem._id }),
            previewUrl: this.url('scratch_assignment_project_preview', { problemId: problem._id }),
        });
        const members = await domain.collUser.find({ domainId: this.actor.domainId, join: true, blockedByStudentManagement: { $ne: true } })
            .project<{ uid: number, role?: string }>({ uid: 1, role: 1 }).toArray();
        const memberIds = await this.assignmentLearners(members);
        const requested = assignmentStudent(this.request.query.student);
        if (requested && !memberIds.has(requested)) throw new ValidationError('student', null, '该学员已不在本课堂，请重新选择。');
        const selectedStudent = requested && (!assignment || receivesAssignment(assignment, requested)) ? requested : 0;
        const initialRecipientId = !assignment && selectedStudent ? selectedStudent : null;
        const ids = [...new Set([...memberIds, ...(assignment?.recipientIds || [])])];
        const names = await user.getListForRender(this.actor.domainId, ids, false);
        const assignmentStudents = ids.map((uid) => ({
            uid, uname: names[uid]?.uname || `${uid}`, displayName: names[uid]?.displayName || names[uid]?.uname || `${uid}`,
            avatarUrl: '', unavailable: !memberIds.has(uid),
        })).sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
        await this.renderScratch('scratch_assignment_edit.html', {
            assignment, assignmentStudents, initialRecipientId, selectedStudent, deadlineInput, timeZone: this.user.timeZone || 'Asia/Shanghai',
            objectivePapers,
            projectProblems: projectProblems.map(projectInfo),
            selectedProjectProblemId: (assignment?.sourceProblemId || selectedProjectProblem?._id)?.toHexString() || '',
            selectedProjectProblem: selectedProjectProblem ? { ...projectInfo(selectedProjectProblem), description: selectedProjectProblem.description } : null,
            selectedObjectivePaperIds: !assignment && objectivePapers.some((paper) => paper.docId === selectedPaper) ? [selectedPaper] : null,
        });
    }

    async post() {
        scratch.requireTeacher(this.actor);
        await this.limitRate('scratch_assignment', 60, 20);
        const id = this.request.params.assignmentId ? this.routeId('assignmentId') : null;
        if (id && (await scratch.getAssignment(this.actor, id)).kind === 'problem') throw new ValidationError('assignmentId');
        const student = assignmentStudent(this.request.query?.student, this.request.body.student);
        if (student && !await this.isCurrentLearner(student)) throw new ValidationError('student', null, '该学员已不在本课堂，请重新选择。');
        const assignment = await scratch.writeAssignment(this.actor, this.assignmentInput(), id, this.upload('template', false));
        this.response.redirect = student && receivesAssignment(assignment, student)
            ? this.url('scratch_assignments', { query: { student } })
            : this.url('scratch_assignment', { assignmentId: assignment._id });
    }
}
export class ScratchAssignmentProjectPreviewHandler extends ScratchHandler {
    async get() {
        const problem = await scratch.getProjectProblem(this.actor, this.routeId('problemId'));
        this.response.body = { projectProblem: {
            id: problem._id.toHexString(), title: problem.title, description: problem.description, tags: problem.tags || [], hidden: !!problem.hidden,
            templateFileId: problem.templateFileId?.toHexString() || null,
            url: this.url('scratch_problem_detail', { problemId: problem._id }),
        } };
    }
}
export class ScratchAssignmentHandler extends ScratchHandler {
    async get() {
        const assignment = await scratch.getAssignment(this.actor, this.routeId('assignmentId'));
        const selectedStudent = this.actor.isTeacher ? assignmentStudent(this.request.query?.student) : 0;
        if (selectedStudent && !receivesAssignment(assignment, selectedStudent)) throw new ValidationError('student');
        const history = scratch.listSubmissions(this.actor, { assignmentId: assignment._id });
        if (selectedStudent) history.match({ owner: selectedStudent });
        const [work, works, submissions, materials] = await Promise.all([
            scratch.works.findOne({ domainId: this.domain._id, assignmentId: assignment._id, owner: this.user._id }),
            scratch.listWorks(this.actor, assignment._id, selectedStudent).limit(200).toArray(),
            history.limit(500).toArray(),
            scratch.listMaterials(this.actor, assignment._id).limit(100).toArray(),
        ]);
        const quizUrl = (uid?: number) => this.url('scratch_objective_quiz', { assignmentId: assignment._id, query: uid ? { uid } : {} });
        const quizState = assignment.objectiveQuiz ? await scratchObjective.getState(this.actor, assignment) : null;
        const objectiveQuiz = quizState ? {
            total: quizState.total, answered: quizState.answered, correct: quizState.correct, score: quizState.score,
            totalScore: quizState.totalScore, completed: quizState.completed, url: quizUrl(),
        } : null;
        const { assignmentStates, learnerRows, currentLearners } = await this.assignmentProgress([assignment], true, selectedStudent);
        if (selectedStudent && !currentLearners.includes(selectedStudent)) throw new ValidationError('student');
        const assignmentProgress = assignmentStates[assignment._id.toHexString()];
        const studentProgress = this.actor.isTeacher ? learnerRows[assignment._id.toHexString()]
            .map((item) => ({ ...item, objectiveUrl: assignment.objectiveQuiz ? quizUrl(item.uid) : null })) : [];
        const objectiveResults = this.actor.isTeacher && assignment.objectiveQuiz ? studentProgress.map((item) => ({
            uid: item.uid, owner: item.uid, total: item.objectiveTotal, answered: item.objectiveAnswered, correct: item.objectiveCorrect,
            score: item.objectiveScore, totalScore: item.objectiveTotalScore, completed: item.objectiveCompleted, updatedAt: item.objectiveUpdatedAt, url: quizUrl(item.uid),
        })).sort((a, b) => b.answered - a.answered || a.uid - b.uid) : [];
        // Assignment JSON is a public page contract; never expose stored answer keys in the snapshot.
        const publicAssignment = { ...assignment, objectiveQuiz: assignment.objectiveQuiz ? {
            paperIds: assignment.objectiveQuiz.paperIds, total: assignment.objectiveQuiz.items.length,
        } : null };
        await this.renderScratch('scratch_assignment.html', {
            assignment: publicAssignment, work, works, submissions, materials, objectiveQuiz, objectiveResults,
            assignmentProgress, assignmentStates, studentProgress, ...(selectedStudent ? { selectedStudent } : {}),
        });
    }

    async post() {
        if (this.request.body.operation) return;
        const assignment = await scratch.requireActiveAssignment(this.actor, this.routeId('assignmentId'));
        const work = await scratch.createWork(this.actor, assignment.title, assignment._id);
        this.response.redirect = this.url('scratch_editor', { query: { workId: work._id } });
    }

    async postDelete() {
        const id = this.routeId('assignmentId');
        await scratch.deleteAssignment(this.actor, id);
        const url = this.url('scratch_assignments', { query: { status: 'deleted' } });
        if (this.request.json || `${this.request.headers.accept || ''}`.includes('application/json')) this.response.body = { ok: true, url };
        else this.response.redirect = url;
    }

    async postRestore() {
        const id = this.routeId('assignmentId');
        await scratch.restoreAssignment(this.actor, id);
        const url = this.url('scratch_assignment', { assignmentId: id });
        if (this.request.json || `${this.request.headers.accept || ''}`.includes('application/json')) this.response.body = { ok: true, url };
        else this.response.redirect = url;
    }
}
export class ScratchObjectiveQuizHandler extends ScratchHandler {
    async state() {
        const assignment = await scratch.getAssignment(this.actor, this.routeId('assignmentId'));
        const uid = this.request.query.uid ? Number(this.request.query.uid) : this.actor.uid;
        if (!Number.isSafeInteger(uid) || uid < 1) throw new ValidationError('uid');
        const state = await scratchObjective.getState(this.actor, assignment, uid,
            (filename) => this.url('scratch_objective_file', { assignmentId: assignment._id, filename }));
        const student = await user.getById(this.actor.domainId, uid);
        return { ...state, studentName: student?.displayName || student?.uname || `${uid}`,
            actionUrl: this.url('scratch_objective_quiz', { assignmentId: assignment._id }),
            backUrl: assignment.problemPaperId ? this.url('scratch_problem_paper', { paperId: assignment.problemPaperId })
                : this.url('scratch_assignment', { assignmentId: assignment._id }) };
    }

    async get() {
        const scratchObjectiveQuiz = await this.state();
        this.UiContext.scratchObjectiveQuiz = scratchObjectiveQuiz;
        await this.renderScratch('scratch_objective_quiz.html', { scratchObjectiveQuiz });
    }

    async postAnswer() {
        await this.limitRate('scratch_objective_answer', 60, 120);
        const assignment = await scratch.getAssignment(this.actor, this.routeId('assignmentId'));
        if (typeof this.request.body.revision !== 'string') throw new ValidationError('revision');
        await scratchObjective.answer(this.actor, assignment, this.request.body.questionId, this.request.body.answers, this.request.body.revision);
        this.response.body = { state: await this.state() };
    }
}

export class ScratchObjectiveFileHandler extends ScratchHandler {
    async get() {
        const assignment = await scratch.getAssignment(this.actor, this.routeId('assignmentId'));
        const filename = this.request.params.filename;
        const target = await scratchObjective.getFile(this.actor, assignment, filename);
        const meta = await storage.getMeta(target);
        const inline = /\.(?:png|jpe?g|gif|webp|avif)$/i.test(filename);
        if (meta && (inline || isMediaCacheRequest(this) || this.request.query?.__media_version)
            && tryRedirectAsset(this, { path: target, meta,
                ...(inline ? {} : { contentDisposition: `attachment; filename="${encodeURIComponent(filename)}"` }) })) return;
        this.response.body = await storage.get(target, undefined, meta);
        this.response.type = lookup(filename) || 'application/octet-stream';
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        if (!inline) this.response.disposition = `attachment; filename="${encodeURIComponent(filename)}"`;
        if (meta) setMediaCacheHeaders(this, { path: target, meta });
    }
}
export class ScratchMaterialsHandler extends ScratchHandler {
    async get() {
        if (!this.actor.isTeacher) {
            const materials = await scratch.listMaterials(this.actor).limit(500).toArray();
            await this.renderScratch('scratch_materials.html', { materials, students: [], assignments: [] });
            return;
        }
        const [materials, members, assignments] = await Promise.all([
            scratch.listMaterials(this.actor).sort({ createdAt: -1, _id: -1 }).toArray(),
            domain.collUser.find({ domainId: this.domain._id, join: true, blockedByStudentManagement: { $ne: true } })
                .project<{ uid: number, role?: string }>({ uid: 1, role: 1 }).toArray(),
            scratch.listAssignments(this.actor).project<Pick<scratch.ScratchAssignment, '_id' | 'title' | 'audience' | 'recipientIds'>>({
                _id: 1, title: 1, audience: 1, recipientIds: 1,
            }).toArray(),
        ]);
        const ids = [...await this.assignmentLearners(members)];
        const names = await user.getListForRender(this.domain._id, ids, false);
        const students = ids.map((uid) => ({
            uid, name: names[uid]?.displayName || names[uid]?.uname || String(uid), uname: names[uid]?.uname || '',
        })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        const categories = [...new Set(materials.map((item) => item.category || '未分类'))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
        await this.renderScratch('scratch_materials.html', { materials, students, assignments, categories });
    }

    async post() {
        scratch.requireTeacher(this.actor);
        await this.limitRate('scratch_material', 60, 20);
        await scratch.writeMaterial(this.actor, await this.materialInput(), this.upload());
        this.materialSaved();
    }
}
export class ScratchMaterialHandler extends ScratchHandler {
    async post() {
        if (this.request.body.operation) return;
        scratch.requireTeacher(this.actor);
        await scratch.writeMaterial(this.actor, await this.materialInput(), this.upload('file', false), this.routeId('materialId'));
        this.materialSaved();
    }

    async postDelete() {
        await scratch.deleteMaterial(this.actor, this.routeId('materialId'));
        this.materialSaved();
    }
}
export class ScratchSubmissionHandler extends ScratchHandler {
    async validateLearner(student: number, submission: scratch.ScratchSubmission, assignment: scratch.ScratchAssignment) {
        if (student !== submission.owner || !receivesAssignment(assignment, student) || !await this.isCurrentLearner(student)) {
            throw new ValidationError('student', null, '请选择本次作业对应的学员。');
        }
    }

    async get() {
        const submission = await scratch.getSubmission(this.actor, this.routeId('submissionId'));
        const [work, assignment] = await Promise.all([
            scratch.getWork(this.actor, submission.workId), scratch.getAssignment(this.actor, submission.assignmentId),
        ]);
        const selectedStudent = this.actor.isTeacher ? assignmentStudent(this.request.query?.student) : 0;
        if (selectedStudent) await this.validateLearner(selectedStudent, submission, assignment);
        await this.renderScratch('scratch_submission.html', {
            submission, work, assignment, deadlinePassed: !!assignment.deadline && assignment.deadline.getTime() < Date.now(),
            reviewStatus: submissionReviewStatus(submission),
            fullyCorrect: submissionFullyCorrect(submission), ...(selectedStudent ? { selectedStudent } : {}),
        });
    }

    async post() {
        scratch.requireTeacher(this.actor);
        const grade = this.request.body.grade === '' || this.request.body.grade === undefined ? null : `${this.request.body.grade}`.trim();
        const submissionId = this.routeId('submissionId');
        const student = assignmentStudent(this.request.query?.student, this.request.body.student);
        if (student) {
            const submission = await scratch.getSubmission(this.actor, submissionId);
            await this.validateLearner(student, submission, await scratch.getAssignment(this.actor, submission.assignmentId));
        }
        const assignmentId = await scratch.reviewSubmission(this.actor, submissionId, grade, `${this.request.body.feedback || ''}`, this.request.body.reviewStatus);
        if (student) {
            // Never fall through to the class-wide queue, even after the last
            // submission is reviewed or an assignment leaves this child's list.
            const next = this.request.body.afterReview === 'next' ? await this.nextLearnerReview(student) : submissionId;
            this.response.redirect = next
                ? this.url('scratch_submission', { submissionId: String(next), query: { student } })
                : this.url('scratch_assignments', { query: { student } });
            return;
        }
        this.response.redirect = this.url('scratch_submission', { submissionId });
        if (this.request.body.afterReview !== 'next') return;
        // Resolve the queue after saving, so another teacher's review, a new
        // revision or an audience change cannot send us to a stale submission.
        const assignment = await scratch.getAssignment(this.actor, assignmentId);
        if (assignment.kind === 'problem' || assignment.deletedAt) return;
        const { assignmentStates } = await this.assignmentProgress([assignment], false);
        const state = assignmentStates[assignmentId.toHexString()];
        this.response.redirect = state && 'firstPendingId' in state && state.firstPendingId
            ? this.url('scratch_submission', { submissionId: String(state.firstPendingId) })
            : this.url('scratch_assignment', { assignmentId }) + '#student-progress';
    }
}
export class ScratchEditorHandler extends ScratchHandler {
    async get() {
        const query = this.request.query;
        let work: scratch.ScratchWork;
        let submission: scratch.ScratchSubmission;
        if (query.submissionId) {
            submission = await scratch.getSubmission(this.actor, objectId(query.submissionId, 'submissionId'));
            work = await scratch.getWork(this.actor, submission.workId);
        } else if (query.workId) work = await scratch.getWork(this.actor, objectId(query.workId, 'workId'));
        else if (query.assignmentId) {
            const assignment = await scratch.getAssignment(this.actor, objectId(query.assignmentId, 'assignmentId'));
            work = await scratch.works.findOne({ domainId: this.domain._id, assignmentId: assignment._id, owner: this.user._id });
            if (!work) {
                this.response.redirect = this.url('scratch_assignment', { assignmentId: assignment._id });
                return;
            }
        } else {
            this.response.redirect = this.url('scratch_works');
            return;
        }
        const assignment = work.assignmentId ? await scratch.getAssignment(this.actor, work.assignmentId) : null;
        let readOnly = !!submission || (work.owner !== this.user._id && !this.actor.isTeacher)
            || query.readOnly === 'true' || query.readonly === 'true';
        if (assignment?.deletedAt) readOnly = true;
        const saveForStudent = !readOnly && this.actor.isTeacher && work.owner !== this.user._id;
        const ownerDict = saveForStudent ? await user.getListForRender(this.domain._id, [work.owner], false) : null;
        const ownerName = ownerDict?.[work.owner]?.displayName || ownerDict?.[work.owner]?.uname || String(work.owner);
        const fileId = submission?.fileId || work.currentFileId || assignment?.templateFileId;
        // Assign each editable page a server-ordered generation. A delayed request
        // from an older tab cannot replace a choice already saved by a newer tab.
        const ownerPreference = readOnly
            ? await user.coll.findOne({ _id: work.owner }, { projection: { scratchEditorLocale: 1 } })
            : await user.coll.findOneAndUpdate({ _id: work.owner },
                { $inc: { scratchEditorLocaleSessionCounter: 1 } },
                { returnDocument: 'after', projection: { scratchEditorLocale: 1, scratchEditorLocaleSessionCounter: 1 } });
        const locale = ownerPreference?.scratchEditorLocale;
        this.UiContext.scratchEditor = {
            editorVersion: getScratchEditorVersion(),
            workId: work._id.toHexString(), title: work.title, projectUrl: fileId ? this.url('scratch_file', { fileId }) : null,
            saveUrl: readOnly ? null : this.url('scratch_save', { workId: work._id }),
            locale: SCRATCH_EDITOR_LOCALES.has(locale) ? locale : DEFAULT_SCRATCH_EDITOR_LOCALE,
            languageUrl: readOnly || !ownerPreference ? null : this.url('scratch_language', { workId: work._id }),
            languageGeneration: ownerPreference?.scratchEditorLocaleSessionCounter || null,
            libraryUrl: readOnly ? null : this.url('scratch_library'),
            backUrl: submission ? this.url('scratch_submission', { submissionId: submission._id }) : this.url('scratch_work', { workId: work._id }),
            canSubmit: !readOnly && !saveForStudent && !!assignment && (!assignment.deadline || assignment.deadline.getTime() >= Date.now()),
            readOnly, saveForStudent, ownerName, revision: work.revision, maxFileSize: SCRATCH_MAX_FILE_SIZE,
            problemMode: assignment?.kind === 'problem' || !!assignment?.sourceProblemId,
            submitLabel: assignment?.kind === 'problem' ? '提交作品' : '提交作业',
            inspectCode: !!submission && this.actor.isTeacher && query.inspect === 'true',
        };
        if (!submission && assignment?.kind === 'problem') {
            this.UiContext.scratchEditor.backUrl = this.url('scratch_problem_detail', { problemId: assignment._id });
        } else if (!submission && assignment?.sourceProblemId) {
            this.UiContext.scratchEditor.backUrl = this.url('scratch_assignment', { assignmentId: assignment._id });
        }
        await this.renderScratch('scratch_editor.html', { work, assignment, submission,
            problem: assignment?.kind === 'problem' || assignment?.sourceProblemId ? assignment : null });
    }
}
export class ScratchLanguageHandler extends ScratchHandler {
    async post() {
        await this.limitRate('scratch_language', 60, 60);
        const { locale, session, generation: rawGeneration, sequence: rawSequence } = this.request.body;
        if (typeof locale !== 'string' || !SCRATCH_EDITOR_LOCALES.has(locale)) throw new ValidationError('locale');
        if (typeof session !== 'string'
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session)) {
            throw new ValidationError('session');
        }
        if (typeof rawSequence !== 'number' && (typeof rawSequence !== 'string' || !/^[1-9]\d*$/.test(rawSequence))) {
            throw new ValidationError('sequence');
        }
        const sequence = Number(rawSequence);
        if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 1_000_000_000) throw new ValidationError('sequence');
        if (typeof rawGeneration !== 'number'
            && (typeof rawGeneration !== 'string' || !/^[1-9]\d*$/.test(rawGeneration))) {
            throw new ValidationError('generation');
        }
        const generation = Number(rawGeneration);
        if (!Number.isSafeInteger(generation) || generation < 1 || generation > 1_000_000_000) {
            throw new ValidationError('generation');
        }
        const work = await scratch.getWork(this.actor, this.routeId('workId'));
        if (scratch.workAssignmentId(work)) await scratch.requireActiveAssignment(this.actor, scratch.workAssignmentId(work));
        const updated = await user.coll.findOneAndUpdate({
            _id: work.owner,
            scratchEditorLocaleSessionCounter: { $gte: generation },
            $or: [
                { 'scratchEditorLocaleRevision.generation': { $exists: false } },
                { 'scratchEditorLocaleRevision.generation': { $lt: generation } },
                { 'scratchEditorLocaleRevision.generation': generation,
                    'scratchEditorLocaleRevision.session': session,
                    'scratchEditorLocaleRevision.sequence': { $lt: sequence } },
            ],
        }, {
            $set: { scratchEditorLocale: locale, scratchEditorLocaleRevision: { session, generation, sequence } },
        }, { returnDocument: 'after', projection: { scratchEditorLocale: 1 } });
        const current = updated || await user.coll.findOne({ _id: work.owner }, { projection: { scratchEditorLocale: 1 } });
        if (!current) throw new NotFoundError('Scratch 作品作者');
        this.response.body = {
            ok: true, accepted: !!updated,
            locale: SCRATCH_EDITOR_LOCALES.has(current.scratchEditorLocale)
                ? current.scratchEditorLocale : DEFAULT_SCRATCH_EDITOR_LOCALE,
        };
        this.response.type = 'application/json';
    }
}
export class ScratchSaveHandler extends ScratchHandler {
    async post() {
        await this.limitRate('scratch_save', 60, 12);
        const submit = this.request.body.submit;
        if (submit !== undefined && !['true', 'false', true, false].includes(submit)) throw new ValidationError('submit');
        const teacherSave = this.request.body.teacherSave;
        if (teacherSave !== undefined && !['true', 'false', true, false].includes(teacherSave)) throw new ValidationError('teacherSave');
        const { work, submission } = await scratch.saveWork(this.actor, this.routeId('workId'), +this.request.body.revision,
            this.upload(), submit === 'true' || submit === true, this.request.body.title, this.request.body.thumbnail,
            teacherSave === 'true' || teacherSave === true);
        this.response.body = {
            ok: true, workId: work._id.toHexString(), revision: work.revision, title: work.title,
            projectUrl: this.url('scratch_file', { fileId: work.currentFileId }),
            ...(submission ? { submissionId: submission._id.toHexString() } : {}),
        };
        this.response.type = 'application/json';
        if (!this.request.json && !`${this.request.headers.accept || ''}`.includes('application/json')) {
            this.response.redirect = this.url('scratch_work', { workId: work._id });
        }
    }
}
export class ScratchThumbnailHandler extends ScratchHandler {
    async get() {
        const work = await scratch.getWork(this.actor, this.routeId('workId'));
        const assignment = work.assignmentId ? await scratch.getAssignment(this.actor, work.assignmentId) : null;
        const fileId = work.currentFileId || assignment?.templateFileId;
        this.response.type = 'application/json';
        this.response.body = {
            title: work.title, revision: work.revision,
            thumbnailUrl: work.thumbnailFileId ? this.url('scratch_file', { fileId: work.thumbnailFileId }) : null,
            projectUrl: fileId ? this.url('scratch_file', { fileId }) : null,
            canCache: !assignment?.deletedAt && work.owner === this.user._id && (!work.assignmentId || !!work.currentFileId), maxFileSize: SCRATCH_MAX_FILE_SIZE,
        };
    }

    async post() {
        await this.limitRate('scratch_thumbnail', 60, 60);
        const fileId = await scratch.cacheWorkThumbnail(this.actor, this.routeId('workId'),
            +this.request.body.revision, this.request.body.thumbnail);
        this.response.type = 'application/json';
        this.response.body = { ok: true, thumbnailUrl: this.url('scratch_file', { fileId }) };
    }
}
// Every community route, including publication APIs and conditional file
// reads, must pass this check. External token shares remain independent.
export class ScratchCommunityAccessHandler extends ScratchHandler {
    async prepare() {
        await super.prepare();
        if (this.domain.scratchCommunityEnabled === false) throw new PermissionError('创作社区暂未开放');
    }
}

export class ScratchCommunityHandler extends ScratchCommunityAccessHandler {
    async get() {
        const rawPage = this.request.query.page;
        const page = rawPage === undefined ? 1 : +rawPage;
        if ((rawPage !== undefined && typeof rawPage !== 'string') || !Number.isSafeInteger(page) || page < 1) {
            throw new ValidationError('page');
        }
        const query = this.request.query.q;
        if (query !== undefined && typeof query !== 'string') throw new ValidationError('q');
        const q = scratch.cleanText(query, 'q', 80, ' ').trim();
        const mine = ['1', 'true'].includes(`${this.request.query.mine || ''}`);
        const favorites = ['1', 'true'].includes(`${this.request.query.favorites || ''}`);
        if (mine && favorites) throw new ValidationError('favorites');
        const sort = this.request.query.sort ?? (favorites ? 'saved' : 'hot');
        if (typeof sort !== 'string' || !['hot', 'latest', ...(favorites ? ['saved'] : [])].includes(sort)) throw new ValidationError('sort');
        const { communityWorks, pcount, count } = await scratch.pageCommunityWorks(this.actor, q, mine, sort, page, 24, favorites);
        await this.renderScratch('scratch_community.html', { communityWorks, page, pcount, count, q, mine, favorites, sort });
    }
}

export class ScratchCommunityPublishHandler extends ScratchCommunityAccessHandler {
    async get() {
        const { work, publication } = await scratch.getWorkCommunityPublication(this.actor, this.routeId('workId'));
        this.response.type = 'application/json';
        this.response.body = { ok: true, title: work.title, revision: work.revision,
            thumbnailUrl: work.thumbnailFileId ? this.url('scratch_file', { fileId: work.thumbnailFileId }) : null,
            publication: publication ? { id: publication._id.toHexString(), title: publication.title,
                instructions: publication.instructions, revision: publication.revision,
                url: this.url('scratch_community_work', { communityId: publication._id }) } : null };
    }

    async post() {
        await this.limitRate('scratch_community_publish', 60, 30);
        const { publication, updated } = await scratch.publishCommunityWork(this.actor, this.routeId('workId'), this.request.body.instructions ?? '');
        this.response.type = 'application/json';
        this.response.body = { ok: true, id: publication._id.toHexString(), title: publication.title, revision: publication.revision, updated,
            url: this.url('scratch_community_work', { communityId: publication._id }) };
    }
}

export class ScratchCommunityWorkHandler extends ScratchCommunityAccessHandler {
    async get() {
        const communityWork = await scratch.getCommunityWork(this.actor, this.routeId('communityId'));
        const isOwner = communityWork.owner === this.actor.uid;
        const canEdit = isOwner && !!await scratch.works.findOne({ domainId: this.actor.domainId,
            _id: communityWork.workId, owner: this.actor.uid });
        const projectConfig = { editorVersion: getScratchEditorVersion(), title: communityWork.title,
            projectUrl: this.url('scratch_community_project', { communityId: communityWork._id }),
            metricsUrl: this.url('scratch_community_metrics', { communityId: communityWork._id }),
            stateUrl: this.url('scratch_community_state', { communityId: communityWork._id }),
            stateFileId: communityWork.fileId.toHexString(),
            maxFileSize: SCRATCH_MAX_FILE_SIZE, memberOnly: true };
        this.UiContext.scratchPlayer = projectConfig;
        const communityMetrics = await scratch.getCommunityMetrics(this.actor, communityWork._id);
        await this.renderScratch('scratch_community_detail.html', { communityWork, projectConfig, communityMetrics,
            isOwner, canManage: isOwner || this.actor.isTeacher, canEdit });
    }

    async postUnpublish() {
        await this.limitRate('scratch_community_publish', 60, 30);
        await scratch.unpublishCommunityWork(this.actor, this.routeId('communityId'));
        this.response.type = 'application/json';
        this.response.body = { ok: true, url: this.url('scratch_community') };
    }
}

export class ScratchCommunityMetricsHandler extends ScratchCommunityAccessHandler {
    async get() {
        this.response.type = 'application/json';
        this.response.body = await scratch.getCommunityMetrics(this.actor, this.routeId('communityId'));
    }

    async postLike() {
        await this.limitRate('scratch_community_like', 60, 120);
        this.response.type = 'application/json';
        this.response.body = await scratch.likeCommunityWork(this.actor, this.routeId('communityId'), this.request.body.requestId);
    }

    async postFavorite() {
        await this.limitRate('scratch_community_favorite', 60, 120);
        this.response.type = 'application/json';
        const { favorited, requestId, favoriteRevision } = this.request.body;
        this.response.body = await scratch.favoriteCommunityWork(this.actor, this.routeId('communityId'), favorited, requestId, favoriteRevision);
    }

    async postRuntimeStart() {
        await this.limitRate('scratch_community_runtime_start', 60, 120);
        this.response.type = 'application/json';
        this.response.body = await scratch.startCommunityRuntime(this.actor, this.routeId('communityId'), this.request.body.requestId);
    }

    async postRuntimeHeartbeat() {
        await this.limitRate('scratch_community_runtime_heartbeat', 60, 120);
        const { sessionId, seq, seconds } = this.request.body;
        this.response.type = 'application/json';
        this.response.body = await scratch.heartbeatCommunityRuntime(this.actor, this.routeId('communityId'), sessionId, seq, seconds);
    }
}

export class ScratchCommunityStateHandler extends ScratchCommunityAccessHandler {
    async get() {
        this.response.type = 'application/json';
        this.response.body = await scratch.getCommunityState(this.actor, this.routeId('communityId'));
    }

    async postSync() {
        await this.limitRate('scratch_community_state', 60, 180);
        this.response.type = 'application/json';
        this.response.body = await scratch.syncCommunityState(this.actor, this.routeId('communityId'), this.request.body);
    }
}

export class ScratchCommunityAnalyticsHandler extends ScratchCommunityAccessHandler {
    async get() {
        const analytics = await scratch.getCommunityAnalytics(this.actor, this.routeId('communityId'));
        const names = await user.getListForRender(this.actor.domainId, analytics.participants.map((row) => row.uid), false);
        this.response.type = 'application/json';
        this.response.body = { ...analytics, participants: analytics.participants.map((row) => ({ ...row,
            name: names[row.uid]?.displayName || names[row.uid]?.uname || `课堂成员 ${row.uid}` })) };
    }

    async postAdjust() {
        await this.limitRate('scratch_community_adjust', 60, 120);
        const { requestId, likes, runtimeSeconds, favorites = 0 } = this.request.body;
        await scratch.adjustCommunityMetrics(this.actor, this.routeId('communityId'), requestId, likes, runtimeSeconds, favorites);
        await this.get();
    }
}

export class ScratchCommunityProjectHandler extends ScratchCommunityAccessHandler {
    thumbnail = false;

    private fileHeaders(file: scratch.ScratchFile) {
        this.response.type = this.thumbnail ? 'image/png' : 'application/octet-stream';
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        // Browsers may retain the immutable bytes, but every reuse must pass
        // classroom membership and publication checks before revalidation.
        this.response.addHeader('Cache-Control', 'private, no-cache');
        this.response.addHeader('Vary', 'Cookie, Authorization');
        this.response.addHeader('ETag', `"${file._id.toHexString()}"`);
        if (!this.thumbnail) this.response.addHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }

    private notModified(file: scratch.ScratchFile) {
        const etag = `"${file._id.toHexString()}"`;
        const condition = this.request.headers?.['if-none-match'];
        if (typeof condition !== 'string' || !condition.split(',').some((value) => {
            const tag = value.trim().replace(/^W\//, '');
            return tag === etag || tag === '*';
        })) return false;
        // Do not use response.etag: the generic response layer changes that
        // property to a public cache policy. This route always stays private.
        this.response.status = 304;
        this.response.body = '';
        this.context.status = 304;
        return true;
    }

    async get() {
        const file = await scratch.getCommunityFile(this.actor, this.routeId('communityId'), this.thumbnail);
        this.fileHeaders(file);
        if (this.notModified(file)) return;
        // Membership was checked by prepare(), and the publication and its
        // snapshot are still present. Reuse the same short-lived, signed media
        // delivery as private Scratch files; never create a public share token.
        const meta = await storage.getMeta(file.path);
        const source = scratch.fileAssetSource(file, meta?.remoteAsset);
        if (source && tryRedirectAsset(this, source)) return;
        this.response.addHeader('Content-Length', file.size.toString());
        if (this.thumbnail) {
            this.response.body = await storage.get(file.path, undefined, meta);
            if (source) setMediaCacheHeaders(this, source);
        }
        else this.response.attachment('project.sb3', await storage.get(file.path));
    }

    async head() {
        const file = await scratch.getCommunityFile(this.actor, this.routeId('communityId'), this.thumbnail);
        this.fileHeaders(file);
        if (this.notModified(file)) return;
        this.response.body = '';
        this.response.addHeader('Content-Length', file.size.toString());
        this.context.status = 200;
        this.context.type = this.response.type;
    }
}

export class ScratchCommunityThumbnailHandler extends ScratchCommunityProjectHandler {
    thumbnail = true;
}

export class ScratchShareCreateHandler extends ScratchHandler {
    async post() {
        if (this.request.body.operation) return;
        await this.limitRate('scratch_share', 60, 30);
        const share = await scratch.shareWork(this.actor, this.routeId('workId'));
        this.response.type = 'application/json';
        this.response.body = { ok: true, url: this.url('scratch_share', { token: share._id }), title: share.title, revision: share.revision };
    }

    async postRevoke() {
        await this.limitRate('scratch_share', 60, 30);
        await scratch.revokeWorkShares(this.actor, this.routeId('workId'));
        this.response.type = 'application/json';
        this.response.body = { ok: true, revoked: true };
    }
}

export class ScratchShareHandler extends Handler {
    noCheckPermView = true;
    shared: Awaited<ReturnType<typeof scratch.getPublicShare>>;

    publicHeaders() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        this.response.addHeader('Referrer-Policy', 'no-referrer');
        this.response.addHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }

    async prepare() {
        this.publicHeaders();
        if (!isScratchDomain(this.domain)) throw new NotFoundError('分享作品');
        this.shared = await scratch.getPublicShare(this.domain._id, this.request.params.token);
    }

    async get() {
        const { share } = this.shared;
        this.UiContext.scratchPlayer = {
            editorVersion: getScratchEditorVersion(),
            title: share.title, projectUrl: this.url('scratch_share_project', { token: share._id }), maxFileSize: SCRATCH_MAX_FILE_SIZE,
        };
        this.response.template = 'scratch_share.html';
        const publicMetadata = { title: share.title, revision: share.revision };
        // An explicit response type keeps the framework's X-Hydro-Inject and
        // noTemplate serialization paths away from private domain/user context.
        if (this.request.json || this.args.noTemplate) {
            this.response.type = 'application/json';
            this.response.body = publicMetadata;
        } else {
            this.response.type = 'text/html';
            this.response.body = await this.renderHTML('scratch_share.html', publicMetadata);
        }
    }

    async head() {
        this.response.type = 'text/html';
        this.response.body = '';
        // The framework intentionally ignores falsey bodies when committing a
        // response, so an empty HEAD must set Koa's status/type directly.
        this.context.status = 200;
        this.context.type = this.response.type;
    }

    async onerror(error: any) {
        this.publicHeaders();
        const code = error instanceof NotFoundError ? 404 : error?.code;
        this.response.status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
        this.response.type = 'application/json';
        this.response.template = null;
        this.response.redirect = null;
        const message = this.response.status === 404 ? '分享链接已失效或不存在。' : '暂时无法打开分享作品。';
        this.response.body = { error: { message } };
        if (!this.request.json && !this.args?.noTemplate && this.request.method !== 'head' && !this.request.path?.endsWith('/project')) {
            try {
                this.response.body = await this.renderHTML('scratch_share_error.html', { message });
                this.response.type = 'text/html';
            } catch {
                // Keep the safe JSON fallback if the standalone error template
                // is unavailable; never render the private site's error layout.
            }
        }
    }
}

export class ScratchShareProjectHandler extends ScratchShareHandler {
    async get() {
        this.response.type = 'application/octet-stream';
        this.response.addHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        const meta = await storage.getMeta(this.shared.file.path);
        const source = scratch.fileAssetSource(this.shared.file, meta?.remoteAsset);
        if (source && tryRedirectAsset(this, source)) return;
        this.response.attachment('project.sb3', await storage.get(this.shared.file.path));
    }

    async head() {
        await super.head();
        this.response.type = 'application/octet-stream';
        this.context.type = this.response.type;
        this.response.addHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        this.response.addHeader('Content-Length', this.shared.file.size.toString());
    }
}
export class ScratchFileHandler extends ScratchHandler {
    async get() {
        const file = await scratch.getFile(this.actor, this.routeId('fileId'));
        // getFile has already checked work ownership / material recipients.
        // The CDN object is private and this route only issues a short-lived URL.
        const meta = await storage.getMeta(file.path);
        const source = scratch.fileAssetSource(file, meta?.remoteAsset);
        if (source && tryRedirectAsset(this, source)) return;
        if (file.purpose === 'thumbnail') {
            this.response.body = await storage.get(file.path, undefined, meta);
            this.response.type = 'image/png';
            this.response.addHeader('X-Content-Type-Options', 'nosniff');
            if (source) setMediaCacheHeaders(this, source);
            return;
        }
        this.response.attachment(file.filename, await storage.get(file.path, undefined, meta));
        // Even a mislabeled user upload cannot become active same-origin content.
        this.response.type = 'application/octet-stream';
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        this.response.addHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        if (source) setMediaCacheHeaders(this, source);
    }
}

export async function apply(ctx: Context) {
    ctx.Route('scratch_problem_main', '/scratch/problems', ScratchProblemMainHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_review', '/scratch/problems/review', ScratchProblemReviewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_create', '/scratch/problem/create', ScratchProblemCreateHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_project_create', '/scratch/problem/create/project', ScratchProblemEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_assignment_project_preview', '/scratch/problem/:problemId/assignment-preview', ScratchAssignmentProjectPreviewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_paper_edit', '/scratch/problem/paper/:paperId/edit', ScratchProblemPaperEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_paper', '/scratch/problem/paper/:paperId', ScratchProblemPaperHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_edit', '/scratch/problem/:problemId/edit', ScratchProblemEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_problem_detail', '/scratch/problem/:problemId', ScratchProblemHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_main', '/scratch', ScratchMainHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_works', '/scratch/works', ScratchWorksHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_work', '/scratch/work/:workId', ScratchWorkHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_save', '/scratch/work/:workId/save', ScratchSaveHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_language', '/scratch/work/:workId/language', ScratchLanguageHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_assignments', '/scratch/assignments', ScratchAssignmentsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_assignment_create', '/scratch/assignment/create', ScratchAssignmentEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_assignment_edit', '/scratch/assignment/:assignmentId/edit', ScratchAssignmentEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_assignment', '/scratch/assignment/:assignmentId', ScratchAssignmentHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_objective_quiz', '/scratch/assignment/:assignmentId/quiz', ScratchObjectiveQuizHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_objective_file', '/scratch/assignment/:assignmentId/quiz/file/:filename', ScratchObjectiveFileHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_materials', '/scratch/materials', ScratchMaterialsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_material', '/scratch/material/:materialId', ScratchMaterialHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_submission', '/scratch/submission/:submissionId', ScratchSubmissionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_editor', '/scratch/editor', ScratchEditorHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_thumbnail', '/scratch/work/:workId/thumbnail', ScratchThumbnailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community', '/scratch/community', ScratchCommunityHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_publish', '/scratch/work/:workId/community', ScratchCommunityPublishHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_work', '/scratch/community/:communityId', ScratchCommunityWorkHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_metrics', '/scratch/community/:communityId/metrics', ScratchCommunityMetricsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_state', '/scratch/community/:communityId/state', ScratchCommunityStateHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_analytics', '/scratch/community/:communityId/analytics', ScratchCommunityAnalyticsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_project', '/scratch/community/:communityId/project', ScratchCommunityProjectHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_community_thumbnail', '/scratch/community/:communityId/thumbnail', ScratchCommunityThumbnailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_share_create', '/scratch/work/:workId/share', ScratchShareCreateHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('scratch_share', '/scratch/share/:token', ScratchShareHandler);
    ctx.Route('scratch_share_project', '/scratch/share/:token/project', ScratchShareProjectHandler);
    ctx.Route('scratch_file', '/scratch/file/:fileId', ScratchFileHandler, PRIV.PRIV_USER_PROFILE);
}
