import {
    omit, pick, throttle, uniqBy,
} from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import {
    ContestNotFoundError, HackRejudgeFailedError,
    PermissionError, PretestRejudgeFailedError, ProblemConfigError,
    ProblemNotFoundError, RecordNotFoundError, UserNotFoundError, ValidationError,
} from '../error';
import { RecordDoc, Tdoc } from '../interface';
import { getActiveBadgeAcTheme } from '../lib/badge_ac_theme';
import { canViewContest } from '../lib/contest_access';
import { getContestPracticeWindow } from '../lib/contest_practice';
import { authorizeHomeworkReview, isHomeworkReviewRecord } from '../lib/homework_review';
import { buildObjectiveInitialSubmission, loadObjectiveSubmissionConfig, loadOwnObjectiveRecordSubmission } from '../lib/objective_submission';
import { listProblemMergedSubmissions, listProblemSubmissionRecords, loadProblemRecordReplay } from '../lib/problem_record_replay';
import { canInspectContestPractice, canManageRecordList } from '../lib/record_list_scope';
import type { RecordTestcaseData } from '../lib/record_testcase_data';
import { loadRecordTestcaseData } from '../lib/record_testcase_data';
import {
    appendHiddenSuperAdminFilter, canViewRecordOwner, getHiddenSuperAdminUids,
} from '../lib/record_visibility';
import { PERM, PRIV, STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import problem, { ProblemDoc } from '../model/problem';
import record from '../model/record';
import { langs } from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import TaskModel from '../model/task';
import user from '../model/user';
import {
    ConnectionHandler, Handler, param, query, route, subscribe, Types,
} from '../service/server';
import { buildProjection, Time } from '../utils';
import { ContestDetailBaseHandler } from './contest';
import { postJudge } from './judge';

function canViewAllPretestRecords(udoc: { hasPriv(priv: number): boolean, hasPerm(perm: bigint): boolean }) {
    return udoc.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || udoc.hasPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN)
        || udoc.hasPriv(PRIV.PRIV_READ_RECORD_CODE)
        || udoc.hasPerm(PERM.PERM_READ_RECORD_CODE);
}

/** A practice receipt grants its author access to their own formerly timed task,
 * without making hidden problems or anyone else's submissions public. */
async function ownContestPractice(handler: Handler | ConnectionHandler, rdoc: RecordDoc) {
    if (rdoc.contest || !rdoc.practiceContest || rdoc.uid !== handler.user._id) return null;
    if (handler.args.tid && String(handler.args.tid) !== String(rdoc.practiceContest)) throw new RecordNotFoundError(rdoc._id);
    const tdoc = await contest.get(rdoc.domainId, rdoc.practiceContest);
    if (!tdoc || !tdoc.pids.includes(rdoc.pid) || !canViewContest(handler.user, tdoc)) throw new RecordNotFoundError(rdoc._id);
    const status = await contest.getStatus(rdoc.domainId, rdoc.practiceContest, handler.user._id);
    if (!status?.attend || !status.startAt) throw new RecordNotFoundError(rdoc._id);
    if (tdoc.assign?.length && !handler.user.own(tdoc) && !handler.user.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST)) {
        const groups = await user.listGroup(rdoc.domainId, handler.user._id);
        if (!tdoc.assign.some((group) => groups.some((entry) => entry.name === group))) throw new RecordNotFoundError(rdoc._id);
    }
    return tdoc;
}

function formalRecordFilter(includePretest: boolean, canViewAllPretest: boolean, uid: number) {
    if (includePretest && canViewAllPretest) {
        return { contest: { $ne: record.RECORD_GENERATE } } as Filter<RecordDoc>;
    }
    if (includePretest) {
        return {
            $or: [
                { contest: { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] } },
                { contest: record.RECORD_PRETEST, uid },
            ],
        } as Filter<RecordDoc>;
    }
    return { contest: { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] } } as Filter<RecordDoc>;
}

function recordListFilter(tid: ObjectId, includePretest: boolean, canViewAllPretest: boolean, uid: number) {
    if (!tid) return formalRecordFilter(includePretest, canViewAllPretest, uid);
    if (includePretest && !canViewAllPretest) {
        return {
            $or: [{ contest: tid }, { contest: record.RECORD_PRETEST, uid }],
        } as Filter<RecordDoc>;
    }
    return includePretest
        ? { contest: { $in: [tid, record.RECORD_PRETEST] } } as Filter<RecordDoc>
        : { contest: tid } as Filter<RecordDoc>;
}

function homeworkRecordKey(domainId: string, tid: ObjectId) {
    return `${domainId}/${tid.toHexString()}`;
}

async function getHomeworkTdocsForRecords(rdocs: RecordDoc[]): Promise<Record<string, Tdoc>> {
    const tidsByDomain = new Map<string, ObjectId[]>();
    for (const rdoc of rdocs) {
        if (!rdoc.contest || [record.RECORD_PRETEST, record.RECORD_GENERATE]
            .some((reservedId) => reservedId.equals(rdoc.contest))) continue;
        const tids = tidsByDomain.get(rdoc.domainId) || [];
        tids.push(rdoc.contest);
        tidsByDomain.set(rdoc.domainId, tids);
    }
    const results = await Promise.all([...tidsByDomain.entries()].map(async ([domainId, tids]) => (
        await contest.getMulti(domainId, {
            docId: { $in: tids },
            rule: 'homework',
        }).toArray()
    )));
    return Object.fromEntries(results.flat().map((tdoc) => [homeworkRecordKey(tdoc.domainId, tdoc.docId), tdoc]));
}

async function hasAcceptedFormalRecordBefore(rdoc: RecordDoc) {
    return await record.getMulti(rdoc.domainId, {
        uid: rdoc.uid,
        pid: rdoc.pid,
        status: STATUS.STATUS_ACCEPTED,
        input: { $exists: false },
        contest: { $ne: record.RECORD_GENERATE },
        _id: { $ne: rdoc._id },
    }).limit(1).hasNext();
}

export class RecordListHandler extends ContestDetailBaseHandler {
    @param('page', Types.PositiveInt, true)
    @param('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId, true)
    @param('uidOrName', Types.UidOrName, true)
    @param('lang', Types.String, true)
    @param('status', Types.Int, true)
    @param('fullStatus', Types.Boolean)
    @param('includePretest', Types.Boolean)
    @param('all', Types.Boolean)
    @param('allDomain', Types.Boolean)
    @param('stat', Types.Boolean)
    async get(
        domainId: string, page = 1, pid?: string | number, tid?: ObjectId,
        uidOrName?: string, lang?: string, status?: number, full = false,
        includePretest = false, all = false, allDomain = false, stat = false,
    ) {
        const notification = [];
        let tdoc = null;
        let invalid = false;
        this.response.template = 'record_main.html';
        const canManageRecords = canManageRecordList(this.user);
        const canViewAllPretest = canViewAllPretestRecords(this.user);
        const hasExplicitPretestFilter = Object.hasOwn(this.request.query, 'includePretest');
        if (!hasExplicitPretestFilter && canViewAllPretest) includePretest = true;
        const q: Filter<RecordDoc> = recordListFilter(tid, includePretest, canViewAllPretest, this.user._id);
        if (full || !canManageRecords) {
            uidOrName = this.user._id.toString();
            q.uid = this.user._id;
        } else if (uidOrName) {
            const udoc = await user.getById(domainId, +uidOrName)
                || await user.getByUname(domainId, uidOrName)
                || await user.getByEmail(domainId, uidOrName);
            if (udoc) q.uid = udoc._id;
            else invalid = true;
        }
        if (q.uid !== this.user._id) this.checkPerm(PERM.PERM_VIEW_RECORD);
        if (tid) {
            tdoc = await contest.get(domainId, tid);
            this.tdoc = tdoc;
            if (!tdoc) throw new ContestNotFoundError(domainId, pid);
            const participation = await contest.getStatus(domainId, tid, this.user._id);
            const ownPractice = q.uid === this.user._id && getContestPracticeWindow(tdoc, participation)?.active;
            if (q.uid !== this.user._id && !contest.canShowScoreboard.call(this, tdoc, true)) {
                throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            }
            const canViewFormal = contest[q.uid === this.user._id ? 'canShowSelfRecord' : 'canShowRecord'].call(this, tdoc, true);
            if (!canViewFormal && !ownPractice) {
                throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            }
            if (ownPractice) {
                const formalFilter = { ...q };
                delete q.contest;
                delete q.$or;
                q.$and ||= [];
                q.$and.push({ $or: [
                    { practiceContest: tid, contest: { $exists: false }, uid: this.user._id },
                    ...(canViewFormal ? [formalFilter] : []),
                    ...(!canViewFormal && includePretest ? [{ contest: record.RECORD_PRETEST, uid: this.user._id }] : []),
                ] });
            }
            if (!participation?.attend) {
                const name = tdoc.rule === 'homework'
                    ? "You haven't claimed this homework yet."
                    : "You haven't attended this contest yet.";
                notification.push({ name, args: { type: 'note' }, checker: () => true });
            }
        }
        if (pid) {
            if (typeof pid === 'string' && tdoc && /^[A-Z]$/.test(pid)) {
                pid = tdoc.pids[Number.parseInt(pid, 36) - 10];
            }
            const pdoc = await problem.get(domainId, pid);
            if (pdoc) q.pid = pdoc.docId;
            else invalid = true;
        } else if (includePretest && tid && tdoc?.pids?.length) {
            q.pid = { $in: tdoc.pids } as any;
        }
        if (lang) q.lang = lang;
        if (typeof status === 'number') q.status = status;
        if (all) {
            this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            this.checkPerm(PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
            delete q.contest;
            delete q.$or;
        }
        if (allDomain) {
            this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
            delete q.contest;
            delete q.$or;
            q._id = { $gt: Time.getObjectID(new Date(Date.now() - 10 * Time.week)) };
        }
        if ((all || allDomain) && !canViewAllPretest) {
            if (includePretest) {
                q.$or = [
                    { contest: { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] } },
                    { contest: record.RECORD_PRETEST, uid: this.user._id },
                ];
            } else q.contest = { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] } as any;
        } else if (all || allDomain) {
            q.contest = includePretest
                ? { $ne: record.RECORD_GENERATE } as any
                : { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] } as any;
        }
        appendHiddenSuperAdminFilter(q, await getHiddenSuperAdminUids(this.user));
        if (q.uid !== this.user._id && !canInspectContestPractice(this.user)) {
            q.$and ||= [];
            q.$and.push({ $or: [{ practiceContest: { $exists: false } }, { uid: this.user._id }] });
        }
        if (!this.user.hasPerm(PERM.PERM_CREATE_PROBLEM) || !this.user.hasPerm(PERM.PERM_VIEW_PROBLEM)) {
            const sources = await problem.getMulti(allDomain ? '' : domainId,
                { objectiveKind: { $exists: true }, ...allDomain ? { domainId: { $exists: true } } : {} }, ['domainId', 'docId'], true).toArray();
            if (sources.length) {
                q.$and ||= [];
                q.$and.push(allDomain
                    ? { $nor: sources.map((pdoc) => ({ domainId: pdoc.domainId, pid: pdoc.docId })) }
                    : { pid: { $nin: sources.map((pdoc) => pdoc.docId) } });
            }
        }
        let cursor = record.getMulti(allDomain ? '' : domainId, q).sort('_id', -1);
        if (!full) cursor = cursor.project(buildProjection(record.PROJECTION_LIST));
        const limit = full ? 10 : system.get('pagination.record');
        let rdocs = invalid
            ? [] as RecordDoc[]
            : await cursor.skip((page - 1) * limit).limit(limit).toArray();
        const canViewHiddenProblem = this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN) || this.user._id;
        const [udict, pdict, homeworkTdocs] = full ? [{}, {}, {}]
            : await Promise.all([
                user.getList(domainId, rdocs.map((rdoc) => rdoc.uid)),
                tid
                    ? problem.getList(domainId, rdocs.map((rdoc) => rdoc.pid), true, false, problem.PROJECTION_CONTEST_LIST)
                    : this.user.hasPerm(PERM.PERM_VIEW_PROBLEM)
                        ? problem.getList(domainId, rdocs.map((rdoc) => rdoc.pid), canViewHiddenProblem, false,
                            problem.PROJECTION_LIST.concat('config'))
                        : Object.fromEntries(uniqBy(rdocs, 'pid').map((rdoc) => [rdoc.pid, { ...problem.default, pid: rdoc.pid }])),
                tid ? {} : getHomeworkTdocsForRecords(rdocs),
            ]);
        if (this.tdoc && !this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            rdocs = rdocs.map((i) => i.practiceContest && !i.contest && i.uid === this.user._id
                ? i : contest.applyProjection(tdoc, i, this.user));
        }
        this.response.body = {
            page,
            rdocs,
            tdoc,
            homeworkTdocs,
            pdict,
            udict,
            all,
            allDomain,
            filterPid: pid,
            filterTid: tid,
            filterUidOrName: uidOrName,
            filterLang: lang,
            filterStatus: status,
            filterIncludePretest: includePretest,
            canManageRecords,
            recordListSelfOnly: !canManageRecords,
            recordListPageSize: limit,
            notification,
        };
        if (this.user.hasPriv(PRIV.PRIV_VIEW_JUDGE_STATISTICS) && stat) {
            this.response.body.statistics = await record.stat(allDomain ? undefined : domainId);
        }
    }
}

export class RecordDetailHandler extends ContestDetailBaseHandler {
    rdoc: RecordDoc;

    @param('rid', Types.ObjectId)
    async prepare(domainId: string, rid: ObjectId) {
        this.rdoc = await record.get(domainId, rid);
        if (!this.rdoc) throw new RecordNotFoundError(rid);
        if (this.rdoc.practiceContest && !this.rdoc.contest) {
            if (this.args.tid && String(this.args.tid) !== String(this.rdoc.practiceContest)) throw new RecordNotFoundError(rid);
            if (this.rdoc.uid !== this.user._id && !canInspectContestPractice(this.user)) throw new RecordNotFoundError(rid);
            this.tdoc = await contest.get(domainId, this.rdoc.practiceContest);
            this.args.tid = this.rdoc.practiceContest;
        }
        if (!(await canViewRecordOwner(this.user, this.rdoc.uid))) throw new RecordNotFoundError(rid);
        const pdoc = await problem.get(domainId, this.rdoc.pid);
        if (problem.isObjectiveSource(pdoc) && !problem.canViewBy(pdoc, this.user)) throw new RecordNotFoundError(rid);
        if (this.rdoc.uid !== this.user._id) this.checkPerm(PERM.PERM_VIEW_RECORD);
    }

    async download() {
        for (const file of ['code', 'hack']) {
            if (!this.rdoc.files?.[file]) continue;
            const [id, filename] = this.rdoc.files?.[file]?.split('#') || [];
            // eslint-disable-next-line no-await-in-loop
            this.response.redirect = await storage.signDownloadLink(`submission/${id}`, filename || file, true, 'user');
            return;
        }
        const lang = langs[this.rdoc.lang]?.pretest || this.rdoc.lang;
        this.response.body = this.rdoc.code;
        this.response.type = 'text/plain';
        this.response.disposition = `attachment; filename="${langs[lang]?.code_file || `foo.${this.rdoc.lang}`}"`;
    }

    @param('rid', Types.ObjectId)
    @param('download', Types.Boolean)
    @param('rev', Types.ObjectId, true)
    // eslint-disable-next-line consistent-return
    async get(domainId: string, rid: ObjectId, download = false, rev?: ObjectId) {
        let rdoc = this.rdoc;
        const practice = await ownContestPractice(this, rdoc);
        if (practice) {
            this.tdoc = practice;
            this.UiContext.contestPractice = true;
            this.UiContext.contestPracticeRecordId = String(rdoc._id);
            const age = Date.now() - rdoc._id.getTimestamp().getTime();
            this.UiContext.contestPracticeLive = this.request.query.practiceResult === '1' && !rev && !this.session.sudoUid
                && age >= 0 && age < 30 * 60_000;
        }
        const isPretestRecord = rdoc.contest?.toHexString() === record.RECORD_PRETEST.toHexString();
        const allRev = await record.collHistory.find({ rid }).project({ _id: 1, judgeAt: 1 }).sort({ _id: -1 }).toArray();
        const allRevs: Record<string, Date> = Object.fromEntries(allRev.map((i) => [i._id.toString(), i.judgeAt]));
        if (rev && allRevs[rev.toString()]) {
            rdoc = { ...rdoc, ...omit(await record.collHistory.findOne({ _id: rev }), ['_id']), progress: null };
        }
        let canViewDetail = true;
        if (rdoc.contest?.toString().startsWith('0'.repeat(23))) {
            let canViewGeneratedRecord = rdoc.uid === this.user._id;
            canViewGeneratedRecord ||= isPretestRecord && canViewAllPretestRecords(this.user);
            canViewGeneratedRecord ||= this.user.hasPriv(PRIV.PRIV_READ_RECORD_CODE);
            canViewGeneratedRecord ||= this.user.hasPerm(PERM.PERM_READ_RECORD_CODE);
            if (!canViewGeneratedRecord) throw new PermissionError(PERM.PERM_READ_RECORD_CODE);
        } else if (rdoc.contest) {
            this.tdoc = await contest.get(domainId, rdoc.contest);
            if (!canViewContest(this.user, this.tdoc)) throw new RecordNotFoundError(domainId, rid);
            let canView = this.user.own(this.tdoc);
            canView ||= contest.canShowRecord.call(this, this.tdoc);
            canView ||= contest.canShowSelfRecord.call(this, this.tdoc, true) && rdoc.uid === this.user._id;
            if (!canView && rdoc.uid !== this.user._id) throw new PermissionError(rid);
            canViewDetail = canView;
            this.args.tid = this.tdoc.docId;
            if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
                this.rdoc = contest.applyProjection(this.tdoc, this.rdoc, this.user);
            }
        }

        // eslint-disable-next-line prefer-const
        let [pdoc, self, udoc] = await Promise.all([
            problem.get(rdoc.domainId, rdoc.pid, problem.PROJECTION_LIST.concat('config')),
            problem.getStatus(domainId, rdoc.pid, this.user._id),
            user.getById(domainId, rdoc.uid),
        ]);

        let canViewCode = rdoc.uid === this.user._id;
        canViewCode ||= isPretestRecord && canViewAllPretestRecords(this.user);
        canViewCode ||= this.user.hasPriv(PRIV.PRIV_READ_RECORD_CODE);
        canViewCode ||= this.user.hasPerm(PERM.PERM_READ_RECORD_CODE);
        canViewCode ||= this.user.hasPerm(PERM.PERM_READ_RECORD_CODE_ACCEPT) && self?.status === STATUS.STATUS_ACCEPTED;
        if (this.tdoc) {
            this.tsdoc = await contest.getStatus(domainId, this.tdoc.docId, this.user._id);
            canViewCode ||= this.user.own(this.tdoc);
            if (this.tdoc.allowViewCode && contest.isDone(this.tdoc)) {
                canViewCode ||= this.tsdoc?.attend;
            }
            if (!this.tsdoc?.attend && pdoc && !problem.canViewBy(pdoc, this.user)) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_HIDDEN);
        } else if (pdoc && !problem.canViewBy(pdoc, this.user)) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_HIDDEN);
        if (!canViewCode) {
            rdoc.code = '';
            rdoc.files = {};
            rdoc.compilerTexts = [];
            rdoc.input = [];
        } else if (download) return await this.download();
        if (isPretestRecord && typeof rdoc.input === 'string') rdoc.input = [rdoc.input];
        const testcaseData = await loadRecordTestcaseData(
            this.user, rdoc.domainId, rdoc.pid, rdoc.testCases,
        );
        if (testcaseData !== null) this.response.addHeader('Cache-Control', 'private, no-store');
        // A saved submission-result URL still carries badgeAcEffect=1. Do
        // not celebrate historical results, self-tests or generated cases.
        const resultAge = Date.now() - rid.getTimestamp().getTime();
        const badgeAcFirstEligible = rdoc.uid === this.user._id && !rev && !isPretestRecord
            && !rdoc.contest?.equals(record.RECORD_GENERATE) && resultAge >= 0 && resultAge < 30 * 60_000
            && !(await hasAcceptedFormalRecordBefore(rdoc));
        this.response.template = 'record_detail.html';
        this.response.body = {
            udoc,
            rdoc: canViewDetail ? rdoc : pick(rdoc, ['_id', 'lang', 'code']),
            pdoc,
            tdoc: this.tdoc,
            rev,
            allRevs,
            isPretestRecord,
            canViewTestcaseData: testcaseData !== null,
            testcaseData: testcaseData || {},
            badgeAcTheme: rdoc.uid === this.user._id
                ? await getActiveBadgeAcTheme(this.ctx, this.user, this.url.bind(this), this.domain)
                : null,
            badgeAcFirstEligible,
        };
    }

    @param('rid', Types.ObjectId)
    async post() {
        this.checkPerm(PERM.PERM_REJUDGE);
        if (this.rdoc.files?.hack) throw new HackRejudgeFailedError();
        if (this.rdoc.contest?.toString().startsWith('0'.repeat(23))) throw new PretestRejudgeFailedError();
    }

    @param('rid', Types.ObjectId)
    async postRejudge(domainId: string, rid: ObjectId) {
        const pdoc = await problem.get(domainId, this.rdoc.pid);
        if (!pdoc?.config || typeof pdoc.config === 'string') throw new ProblemConfigError();
        const priority = await record.submissionPriority(this.user._id, -20);
        const rdoc = await record.reset(domainId, rid, true);
        this.ctx.broadcast('record/change', rdoc);
        await record.judge(domainId, rid, priority, this.rdoc.contest ? { detail: false } : {});
        this.back();
    }

    @param('rid', Types.ObjectId)
    async postCancel(domainId: string, rid: ObjectId) {
        const $set = {
            status: STATUS.STATUS_CANCELED,
            score: 0,
            time: 0,
            memory: 0,
            testCases: [{
                id: 0, subtaskId: 0, status: 9, score: 0, time: 0, memory: 0, message: 'score canceled',
            }],
            subtasks: {},
        };
        const [latest] = await Promise.all([
            record.update(domainId, rid, $set),
            TaskModel.deleteMany({ rid: this.rdoc._id }),
        ]);
        if (latest) {
            this.ctx.broadcast('record/change', latest);
            await postJudge(latest);
        }
        this.back();
    }
}

export class RecordMainConnectionHandler extends ConnectionHandler {
    all = false;
    allDomain = false;
    tid: string;
    uid: number;
    pid: number;
    status: number;
    pretest = false;
    includePretest = false;
    tdoc: Tdoc;
    applyProjection = false;
    noTemplate = false;
    recordListSelfOnly = true;
    ownPractice = false;
    hiddenSuperAdminUids: number[] = [];
    queue: Map<string, () => Promise<any>> = new Map();
    throttleQueueClear: () => void;

    @param('tid', Types.ObjectId, true)
    @param('pid', Types.ProblemId, true)
    @param('uidOrName', Types.UidOrName, true)
    @param('status', Types.Int, true)
    @param('pretest', Types.Boolean)
    @param('includePretest', Types.Boolean)
    @param('all', Types.Boolean)
    @param('allDomain', Types.Boolean)
    @param('noTemplate', Types.Boolean, true)
    async prepare(
        domainId: string, tid?: ObjectId, pid?: string | number, uidOrName?: string,
        status?: number, pretest = false, includePretest = false, all = false, allDomain = false, noTemplate = false,
    ) {
        this.recordListSelfOnly = !canManageRecordList(this.user);
        if (tid) {
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc || !canViewContest(this.user, this.tdoc)) throw new ContestNotFoundError(domainId, tid);
            this.ownPractice = !!getContestPracticeWindow(this.tdoc, await contest.getStatus(domainId, tid, this.user._id))?.active;
            if (pretest || (this.recordListSelfOnly && contest.canShowSelfRecord.call(this, this.tdoc, true))
                || this.ownPractice || contest.canShowScoreboard.call(this, this.tdoc, true)) this.tid = tid.toHexString();
            else throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
                this.applyProjection = true;
            }
        }
        if (pretest) {
            this.pretest = true;
            this.uid = this.user._id;
        } else {
            if (includePretest) this.includePretest = true;
            if (this.recordListSelfOnly) {
                this.uid = this.user._id;
            } else if (uidOrName) {
                let udoc = await user.getById(domainId, +uidOrName);
                if (udoc) this.uid = udoc._id;
                else {
                    udoc = await user.getByUname(domainId, uidOrName);
                    if (udoc) this.uid = udoc._id;
                    else throw new UserNotFoundError(uidOrName);
                }
            }
        }
        if (this.uid !== this.user._id) this.checkPerm(PERM.PERM_VIEW_RECORD);
        if (pid) {
            const pdoc = await problem.get(domainId, pid);
            if (pdoc) this.pid = pdoc.docId;
            else throw new ProblemNotFoundError(domainId, pid);
        }
        if (status) this.status = status;
        if (all) {
            this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            this.checkPerm(PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
            this.all = true;
        }
        if (allDomain) {
            this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
            this.allDomain = true;
        }
        this.hiddenSuperAdminUids = await getHiddenSuperAdminUids(this.user);
        this.noTemplate = noTemplate;
        this.throttleQueueClear = throttle(this.queueClear, 100, { trailing: true });
    }

    async message(msg: { rids: string[] }) {
        if (!(msg.rids instanceof Array)) return;
        const rids = msg.rids.map((id) => new ObjectId(id));
        const filter: Filter<RecordDoc> = { _id: { $in: rids } };
        if (this.recordListSelfOnly) filter.uid = this.user._id;
        else if (typeof this.uid === 'number') filter.uid = this.uid;
        const rdocs = await record.getMulti(this.allDomain ? '' : this.args.domainId, filter)
            .project<RecordDoc>(buildProjection(record.PROJECTION_LIST)).toArray();
        for (const rdoc of rdocs) this.onRecordChange(rdoc);
    }

    @subscribe('record/change')
    async onRecordChange(rdoc: RecordDoc) {
        if (this.recordListSelfOnly && rdoc.uid !== this.user._id) return;
        if (rdoc.practiceContest && !rdoc.contest && rdoc.uid !== this.user._id && !canInspectContestPractice(this.user)) return;
        if (this.hiddenSuperAdminUids.includes(rdoc.uid)) return;
        const isPretestRecord = rdoc.contest?.toHexString() === record.RECORD_PRETEST.toHexString();
        const isGeneratedRecord = rdoc.contest?.toHexString() === record.RECORD_GENERATE.toHexString();
        if (!this.pretest && typeof rdoc.input === 'string') return;
        if (!this.pretest && isGeneratedRecord) return;
        if (!this.pretest && isPretestRecord && !this.includePretest) return;
        if (!this.pretest && isPretestRecord && rdoc.uid !== this.user._id && !canViewAllPretestRecords(this.user)) return;
        if (!this.allDomain) {
            if (rdoc.domainId !== this.args.domainId) return;
            if (this.includePretest && this.tid && isPretestRecord && this.tdoc?.pids?.length && !this.tdoc.pids.includes(rdoc.pid)) return;
            if (!this.all && this.tid) {
                const ownPractice = this.ownPractice && !rdoc.contest && rdoc.practiceContest?.toString() === this.tid && rdoc.uid === this.user._id;
                if (!rdoc.contest && !ownPractice) return;
                const allowedContests = [this.tid];
                if (this.includePretest || this.pretest) allowedContests.push(record.RECORD_PRETEST.toHexString());
                if (rdoc.contest && !allowedContests.includes(rdoc.contest.toString())) return;
                if (!isPretestRecord && !ownPractice) {
                    if (rdoc.uid !== this.user._id && !contest.canShowRecord.call(this, this.tdoc, true)) return;
                    if (rdoc.uid === this.user._id && !contest.canShowSelfRecord.call(this, this.tdoc, true)) return;
                }
            }
        }
        if (typeof this.pid === 'number' && rdoc.pid !== this.pid) return;
        if (typeof this.uid === 'number' && rdoc.uid !== this.uid) return;

        let [udoc, pdoc] = await Promise.all([
            user.getById(this.args.domainId, rdoc.uid),
            problem.get(rdoc.domainId, rdoc.pid),
        ]);
        if (problem.isObjectiveSource(pdoc) && !problem.canViewBy(pdoc, this.user)) return;
        const tdoc = this.tid ? this.tdoc : null;
        const homeworkTdocs = tdoc ? {} : await getHomeworkTdocsForRecords([rdoc]);
        if (pdoc && !rdoc.contest) {
            if (!problem.canViewBy(pdoc, this.user)) pdoc = null;
            if (!this.user.hasPerm(PERM.PERM_VIEW_PROBLEM)) pdoc = null;
        }
        if (this.applyProjection && rdoc.contest && rdoc.contest.toString() !== '0'.repeat(24)) rdoc = contest.applyProjection(tdoc, rdoc, this.user);
        if (this.pretest) {
            this.queueSend(rdoc._id.toHexString(), async () => ({ rdoc: omit(rdoc, ['code', 'input']) }));
        } else if (this.noTemplate) {
            this.queueSend(rdoc._id.toHexString(), async () => ({ rdoc }));
        } else {
            this.queueSend(rdoc._id.toHexString(), async () => ({
                html: await this.renderHTML('record_main_tr.html', {
                    rdoc, udoc, pdoc, tdoc, homeworkTdocs, allDomain: this.allDomain,
                }),
            }));
        }
    }

    queueSend(rid: string, fn: () => Promise<any>) {
        this.queue.set(rid, fn);
        this.throttleQueueClear();
    }

    async queueClear() {
        await Promise.all([...this.queue.values()].map(async (fn) => this.send(await fn())));
        this.queue.clear();
    }
}

export class RecordDetailConnectionHandler extends ConnectionHandler {
    pdoc: ProblemDoc;
    tdoc?: Tdoc;
    rid: string = '';
    disconnectTimeout: NodeJS.Timeout;
    throttleSend: any;
    applyProjection = false;
    noTemplate = false;
    canViewCode = false;
    canViewTestcaseData = false;
    testcaseData: RecordTestcaseData = {};

    @param('rid', Types.ObjectId)
    @param('noTemplate', Types.Boolean, true)
    async prepare(domainId: string, rid: ObjectId, noTemplate = false) {
        const rdoc = await record.get(domainId, rid);
        if (!rdoc) return;
        if (!(await canViewRecordOwner(this.user, rdoc.uid))) throw new RecordNotFoundError(rid);
        if (rdoc.practiceContest && !rdoc.contest && rdoc.uid !== this.user._id && !canInspectContestPractice(this.user)) {
            throw new RecordNotFoundError(rid);
        }
        const practice = await ownContestPractice(this, rdoc);
        if (rdoc.contest && ![record.RECORD_GENERATE, record.RECORD_PRETEST].some((i) => i.toHexString() === rdoc.contest.toHexString())) {
            this.tdoc = await contest.get(domainId, rdoc.contest);
            if (!canViewContest(this.user, this.tdoc)) throw new RecordNotFoundError(domainId, rid);
            let canView = this.user.own(this.tdoc);
            canView ||= contest.canShowRecord.call(this, this.tdoc);
            canView ||= this.user._id === rdoc.uid && contest.canShowSelfRecord.call(this, this.tdoc);
            if (!canView) throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
                this.applyProjection = true;
            }
        }
        const [pdoc, self] = await Promise.all([
            problem.get(rdoc.domainId, rdoc.pid),
            problem.getStatus(domainId, rdoc.pid, this.user._id),
        ]);
        if (problem.isObjectiveSource(pdoc) && !problem.canViewBy(pdoc, this.user)) throw new RecordNotFoundError(rid);

        this.canViewCode = rdoc.uid === this.user._id;
        this.canViewCode ||= rdoc.contest?.toHexString() === record.RECORD_PRETEST.toHexString()
            && canViewAllPretestRecords(this.user);
        this.canViewCode ||= this.user.hasPriv(PRIV.PRIV_READ_RECORD_CODE);
        this.canViewCode ||= this.user.hasPerm(PERM.PERM_READ_RECORD_CODE);
        this.canViewCode ||= this.user.hasPerm(PERM.PERM_READ_RECORD_CODE_ACCEPT) && self?.status === STATUS.STATUS_ACCEPTED;

        if ((!rdoc.contest || this.user._id !== rdoc.uid) && !practice) {
            if (!problem.canViewBy(pdoc, this.user)) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_HIDDEN);
        }

        // A live record can have only some results when the connection opens.
        // Prepare the bounded configured preview so later results also have data.
        const testcaseData = await loadRecordTestcaseData(this.user, rdoc.domainId, rdoc.pid);
        this.canViewTestcaseData = testcaseData !== null;
        this.testcaseData = testcaseData || {};

        this.pdoc = pdoc;
        this.noTemplate = noTemplate;
        this.throttleSend = throttle(this.sendUpdate, 1000, { trailing: true });
        this.rid = rid.toString();
        this.onRecordChange(rdoc);
    }

    async sendUpdate(rdoc: RecordDoc) {
        if (this.noTemplate) {
            this.send({ rdoc });
        } else {
            this.send({
                status: rdoc.status,
                practiceContest: rdoc.practiceContest,
                status_html: await this.renderHTML('record_detail_status.html', {
                    rdoc,
                    pdoc: this.pdoc,
                    canViewTestcaseData: this.canViewTestcaseData,
                    testcaseData: this.testcaseData,
                }),
                summary_html: await this.renderHTML('record_detail_summary.html', { rdoc, pdoc: this.pdoc }),
            });
        }
    }

    @subscribe('record/change')
    // eslint-disable-next-line
    async onRecordChange(rdoc: RecordDoc, $set?: any, $push?: any) {
        if (rdoc._id.toString() !== this.rid) return;
        if (this.disconnectTimeout) {
            clearTimeout(this.disconnectTimeout);
            this.disconnectTimeout = null;
        }
        if (this.applyProjection) rdoc = contest.applyProjection(this.tdoc, rdoc, this.user);
        // TODO: frontend doesn't support incremental update
        // if ($set) this.send({ $set, $push });
        if (!this.canViewCode) {
            rdoc = {
                ...rdoc,
                code: '',
                compilerTexts: [],
                input: [],
            };
        }
        if (![STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED].includes(rdoc.status)) {
            this.disconnectTimeout = setTimeout(() => this.close(4001, 'Ended'), 30000);
        }
        this.throttleSend(rdoc);
    }
}

/**
 * Exposes the outcome of a user's own current contest submission without
 * exposing source code, testcase details, or the regular hidden record view.
 */
export class ContestSubmitFeedbackConnectionHandler extends ConnectionHandler {
    rid = '';
    disconnectTimeout?: NodeJS.Timeout;

    @param('rid', Types.ObjectId)
    async prepare(domainId: string, rid: ObjectId) {
        const rdoc = await record.get(domainId, rid);
        if (!rdoc || rdoc.uid !== this.user._id || (!rdoc.contest && !rdoc.practiceContest)
            || [record.RECORD_GENERATE, record.RECORD_PRETEST].some((i) => i.equals(rdoc.contest))) {
            throw new RecordNotFoundError(domainId, rid);
        }
        const tdoc = rdoc.practiceContest && !rdoc.contest ? await ownContestPractice(this, rdoc) : await contest.get(domainId, rdoc.contest);
        if (!tdoc || !canViewContest(this.user, tdoc)) throw new RecordNotFoundError(domainId, rid);
        const pdoc = await problem.get(domainId, rdoc.pid);
        if (problem.isObjectiveSource(pdoc) && !problem.canViewBy(pdoc, this.user)) throw new RecordNotFoundError(rid);
        this.rid = rid.toString();
        await this.onRecordChange(rdoc);
    }

    @subscribe('record/change')
    async onRecordChange(rdoc: RecordDoc) {
        if (rdoc._id.toString() !== this.rid) return;
        if (this.disconnectTimeout) clearTimeout(this.disconnectTimeout);
        this.disconnectTimeout = undefined;
        this.send({
            rdoc: {
                _id: rdoc._id.toString(),
                uid: rdoc.uid,
                practiceContest: rdoc.practiceContest,
                memory: rdoc.memory,
                pid: rdoc.pid,
                score: rdoc.score,
                scorePointAward: rdoc.scorePointAward,
                status: rdoc.status,
                time: rdoc.time,
            },
        });
        if (![STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED].includes(rdoc.status)) {
            this.disconnectTimeout = setTimeout(() => this.close(4001, 'Ended'), 30000);
        }
    }
}

/**
 * Returns the outcome of one of the current user's contest submissions.
 * This deliberately omits source code, testcase details, and other users' data
 * so it can be polled by the scratchpad even when contest record pages are hidden.
 */
export class ContestSubmitFeedbackHandler extends Handler {
    @param('rid', Types.ObjectId)
    async get(domainId: string, rid: ObjectId) {
        const rdoc = await record.get(domainId, rid);
        if (!rdoc || rdoc.uid !== this.user._id || (!rdoc.contest && !rdoc.practiceContest)
            || [record.RECORD_GENERATE, record.RECORD_PRETEST].some((i) => i.equals(rdoc.contest))) {
            throw new RecordNotFoundError(domainId, rid);
        }
        const tdoc = rdoc.practiceContest && !rdoc.contest ? await ownContestPractice(this, rdoc) : await contest.get(domainId, rdoc.contest);
        if (!tdoc || !canViewContest(this.user, tdoc)) throw new RecordNotFoundError(domainId, rid);
        const pdoc = await problem.get(domainId, rdoc.pid);
        if (problem.isObjectiveSource(pdoc) && !problem.canViewBy(pdoc, this.user)) throw new RecordNotFoundError(rid);

        this.response.body = {
            rdoc: {
                _id: rdoc._id.toString(),
                uid: rdoc.uid,
                practiceContest: rdoc.practiceContest,
                memory: rdoc.memory,
                pid: rdoc.pid,
                score: rdoc.score,
                scorePointAward: rdoc.scorePointAward,
                status: rdoc.status,
                time: rdoc.time,
            },
        };
    }
}

/** Own results, or an explicitly authorized homework review of one student. */
export class ProblemSubmissionRecordsHandler extends Handler {
    @route('pid', Types.ProblemId)
    @query('accepted', Types.Boolean)
    @query('cursor', Types.ObjectId, true)
    @query('mode', Types.String, true)
    async get(domainId: string, pid: number | string, accepted = false, cursor?: ObjectId, mode?: string) {
        const pdoc = await problem.get(domainId, pid);
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        if (mode !== undefined && mode !== 'merged') throw new ValidationError('mode');
        if (mode === 'merged') {
            if (accepted) throw new ValidationError('accepted');
            this.response.body = await listProblemMergedSubmissions(this, domainId, pdoc, cursor);
            return;
        }
        this.response.body = await listProblemSubmissionRecords(this, domainId, pdoc, accepted, cursor);
    }
}

export class ObjectiveSubmitFeedbackHandler extends Handler {
    @param('rid', Types.ObjectId)
    @param('tid', Types.ObjectId, true)
    @param('reviewUid', Types.Int, true)
    @param('answerSheet', Types.Boolean)
    @param('fromRecord', Types.ObjectId, true)
    @param('pid', Types.ProblemId, true)
    async get(
        domainId: string, rid: ObjectId, tid?: ObjectId, reviewUid?: number,
        answerSheet = false, fromRecord?: ObjectId, pid?: number | string,
    ) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (answerSheet) {
            if (tid !== undefined || reviewUid !== undefined || !fromRecord?.equals(rid) || pid === undefined) {
                throw new ValidationError('answerSheet');
            }
        } else if (fromRecord !== undefined || pid !== undefined) throw new ValidationError('answerSheet');
        const rdoc = await record.get(domainId, rid);
        if (!rdoc) throw new RecordNotFoundError(domainId, rid);
        if (answerSheet) {
            const pdoc = await problem.get(domainId, pid);
            if (!pdoc || pdoc.docId !== rdoc.pid) throw new RecordNotFoundError(domainId, rid);
            const replay = await loadProblemRecordReplay(this, domainId, pdoc, rid);
            if (!replay.objective) throw new ProblemConfigError();
            this.response.body = { objective: replay.objective.feedback };
            return;
        }
        if (reviewUid !== undefined) {
            const homework = tid ? await contest.get(domainId, tid) : null;
            if (!homework) throw new RecordNotFoundError(domainId, rid);
            await authorizeHomeworkReview(this.user, this.domain, homework, rdoc.pid, reviewUid);
            if (!isHomeworkReviewRecord(rdoc, domainId, rdoc.pid, reviewUid, tid)) throw new RecordNotFoundError(domainId, rid);
            const { config } = await loadObjectiveSubmissionConfig(domainId, rdoc.pid);
            this.response.body = { objective: buildObjectiveInitialSubmission(rdoc, config).feedback };
            return;
        }
        const submission = await loadOwnObjectiveRecordSubmission(this, domainId, rdoc);
        this.response.body = { objective: submission.feedback };
    }
}

export async function apply(ctx) {
    ctx.Route('record_main', '/record', RecordListHandler);
    ctx.Route('record_detail', '/record/:rid', RecordDetailHandler);
    ctx.Route('problem_submission_records', '/p/:pid/submission-records', ProblemSubmissionRecordsHandler);
    ctx.Route('contest_submit_feedback', '/contest-submit-feedback', ContestSubmitFeedbackHandler);
    ctx.Route('objective_submit_feedback', '/objective-submit-feedback', ObjectiveSubmitFeedbackHandler);
    ctx.Connection('record_conn', '/record-conn', RecordMainConnectionHandler);
    ctx.Connection('record_detail_conn', '/record-detail-conn', RecordDetailConnectionHandler);
    ctx.Connection('contest_submit_feedback_conn', '/contest-submit-feedback-conn', ContestSubmitFeedbackConnectionHandler);
}
