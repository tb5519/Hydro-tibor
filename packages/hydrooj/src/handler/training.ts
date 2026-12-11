import assert from 'assert';
import { escapeRegExp, pick } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { sortFiles } from '@hydrooj/utils/lib/utils';
import {
    FileLimitExceededError, FileUploadError, PermissionError, ProblemNotFoundError, TrainingAlreadyEnrollError,
    TrainingNotFoundError, TrainingSelfEnrollDisabledError, ValidationError,
} from '../error';
import { Tdoc, TrainingDoc } from '../interface';
import { tryRedirectAsset } from '../lib/asset_delivery';
import { isMediaCacheRequest } from '../lib/media_cache';
import { canManageTrainingPlans } from '../lib/training_access';
import { PERM, PRIV, STATUS } from '../model/builtin';
import domain from '../model/domain';
import * as oplog from '../model/oplog';
import problem from '../model/problem';
import storage from '../model/storage';
import system from '../model/system';
import * as training from '../model/training';
import user from '../model/user';
import {
    Handler, param, post, Types,
} from '../service/server';

async function checkTrainingViewAccess(handler: Handler, domainId: string, tdoc: TrainingDoc) {
    const canManageTraining = canManageTrainingPlans(handler.user);
    if (!canManageTraining && !training.canSelfEnroll(tdoc) && tdoc.owner !== handler.user._id) {
        const ownStatus = await training.getStatus(domainId, tdoc.docId, handler.user._id);
        if (ownStatus?.enroll !== 1) throw new TrainingNotFoundError(domainId, tdoc.docId);
    }
    return canManageTraining;
}

async function _parseDagJson(domainId: string, _dag: string): Promise<Tdoc['dag']> {
    const parsed = [];
    try {
        const dag = JSON.parse(_dag);
        assert(dag instanceof Array, 'dag must be an array');
        const ids = new Set(dag.map((s) => s._id));
        assert(dag.length, 'must have at least one node');
        assert(dag.length === ids.size, '_id must be unique');
        for (const node of dag) {
            assert(node._id, 'each node should have a _id');
            assert(node.title, 'each node shoule have a title');
            assert(node.requireNids instanceof Array);
            assert(node.pids instanceof Array);
            assert(node.pids.length, 'each node must contain at lease one problem');
            for (const nid of node.requireNids) {
                assert(ids.has(nid), `required nid ${nid} not found`);
            }
            const tasks = [];
            for (const i in node.pids) {
                tasks.push(problem.get(domainId, node.pids[i]).then((pdoc) => {
                    if (!pdoc || problem.isObjectiveSource(pdoc)) throw new ProblemNotFoundError(domainId, node.pids[i]);
                    node.pids[i] = pdoc.docId;
                }));
            }
            // eslint-disable-next-line no-await-in-loop
            await Promise.all(tasks);
            const newNode = {
                _id: +node._id,
                title: node.title,
                requireNids: Array.from(new Set(node.requireNids)),
                pids: Array.from(new Set(node.pids)),
            };
            parsed.push(newNode);
        }
    } catch (e) {
        throw new ValidationError('dag', null, e instanceof ProblemNotFoundError ? e : e.message);
    }
    return parsed;
}

class TrainingMainHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    async get(domainId: string, page = 1, q = '') {
        const query: Filter<TrainingDoc> = {};
        if (q) query.title = { $regex: new RegExp(escapeRegExp(q), 'i') };
        await this.ctx.parallel('training/list', query, this);

        const hasUserProfile = this.user.hasPriv(PRIV.PRIV_USER_PROFILE);
        const canViewAllTraining = canManageTrainingPlans(this.user);
        const enrolledTsdocs = hasUserProfile
            ? await training.getMultiStatus(domainId, { uid: this.user._id, enroll: 1 }).toArray()
            : [];
        const enrolledTids = enrolledTsdocs.map((tsdoc) => tsdoc.docId);
        if (!canViewAllTraining) {
            const visibleTraining: Filter<TrainingDoc>[] = [
                { allowSelfEnroll: { $ne: false } },
                { owner: this.user._id },
            ];
            if (enrolledTids.length) visibleTraining.push({ docId: { $in: enrolledTids } });
            const visibilityQuery: Filter<TrainingDoc> = { $or: visibleTraining };
            query.$and = [...(query.$and || []), visibilityQuery];
        }

        const [tdocs, tpcount] = await this.paginate(
            training.getMulti(domainId, query),
            page,
            'training',
        );
        const tsdict = {};
        let tdict = {};
        if (hasUserProfile) {
            for (const tsdoc of enrolledTsdocs) {
                tsdict[tsdoc.docId] = tsdoc;
            }
            if (enrolledTids.length) tdict = await training.getList(domainId, enrolledTids);
        }
        for (const tdoc of tdocs) tdict[tdoc.docId.toHexString()] = tdoc;
        this.response.template = 'training_main.html';
        this.response.body = {
            tdocs, page, tpcount, tsdict, tdict, q, canCreateTraining: canViewAllTraining,
        };
    }
}

class TrainingDetailHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('uid', Types.PositiveInt, true)
    async get(domainId: string, tid: ObjectId, uid = this.user._id) {
        const tdoc = await training.get(domainId, tid);
        const canManageTraining = await checkTrainingViewAccess(this, domainId, tdoc);
        await this.ctx.parallel('training/get', tdoc, this);
        const canEditTraining = canManageTraining;
        let enrollUsers: number[] = [];
        let shouldCompare = false;
        const pids = training.getPids(tdoc.dag);
        if (canManageTraining) {
            enrollUsers = (await training.getMultiStatus(domainId, { docId: tid, uid: { $gt: 1 }, enroll: 1 })
                .project({ uid: 1 }).limit(500).toArray()).map((x) => +x.uid);
            if (uid !== this.user._id && !enrollUsers.includes(uid)) uid = this.user._id;
            shouldCompare = uid !== this.user._id;
        } else uid = this.user._id;
        const canViewHidden = this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN) || this.user._id;
        const [udoc, udict, pdict] = await Promise.all([
            user.getById(domainId, tdoc.owner),
            user.getListForRender(domainId, enrollUsers, this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO)),
            problem.getList(domainId, pids, canViewHidden, false),
        ]);
        const missing = pids.filter((pid) => !pdict[pid]?.docId);
        const exist = pids.filter((pid) => pdict[pid]?.docId);
        const sequential = tdoc.requireSequentialChapters === true;
        const [problemStatuses, selfPsdict] = await Promise.all([
            problem.getListStatus(domainId, uid, sequential ? pids : exist),
            shouldCompare ? problem.getListStatus(domainId, this.user._id, exist) : {},
        ]);
        const psdict = sequential ? pick(problemStatuses, exist) : problemStatuses;
        const donePids = new Set<number>();
        const progPids = new Set<number>();
        for (const pid in problemStatuses) {
            if (!+pid) continue;
            const psdoc = problemStatuses[pid];
            if (psdoc.status) {
                if (psdoc.status === STATUS.STATUS_ACCEPTED) donePids.add(+pid);
                else progPids.add(+pid);
            }
        }
        const progress = training.getChapterProgress(tdoc, donePids, progPids);
        const ndict = Object.fromEntries(progress.dag.map((node) => [node._id, node]));
        const tsdoc = await training.setStatus(domainId, tdoc.docId, uid, {
            doneNids: Array.from(progress.doneNids),
            donePids: Array.from(donePids),
            done: progress.done,
        });
        const groups = canManageTraining && this.user.hasPerm(PERM.PERM_EDIT_DOMAIN)
            ? await user.listGroup(domainId) : [];
        const trainingDirectProblemLinks = canEditTraining;
        const firstNid = progress.dag[0]?._id;
        this.response.body = {
            tdoc, tsdoc, pids, pdict, psdict, ndict, nsdict: progress.nsdict, udoc, udict, selfPsdict, groups, missing,
            effectiveDag: progress.dag,
            trainingNextNid: sequential && !progress.done ? progress.nextNid : firstNid,
            trainingVisibleDoneCount: tsdoc?.enroll ? (sequential ? progress.visibleDonePids.size : donePids.size) : 0,
            trainingDirectProblemLinks, canManageTraining, canEditTraining,
            viewingUid: uid, isComparingUser: shouldCompare,
        };
        this.response.body.tdoc.description = (this.response.body.tdoc.description || '')
            .replace(/\(file:\/\//g, `(./${tdoc.docId}/file/`)
            .replace(/="file:\/\//g, `="./${tdoc.docId}/file/`);
        this.response.pjax = 'partials/training_detail.html';
        this.response.template = 'training_detail.html';
    }

    @param('tid', Types.ObjectId)
    async postEnroll(domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const tdoc = await training.get(domainId, tid);
        if (!training.canSelfEnroll(tdoc)) throw new TrainingSelfEnrollDisabledError(tid);
        await training.enroll(domainId, tdoc.docId, this.user._id);
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('uids', Types.NumericArray)
    async postAddUser(domainId: string, tid: ObjectId, uids: number[]) {
        if (!canManageTrainingPlans(this.user)) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        await training.get(domainId, tid);

        const uniqueUids = Array.from(new Set(uids.filter((uid) => uid > 1)));
        if (!uniqueUids.length) throw new ValidationError('uids');
        const domainUsers = await domain.getMultiUserInDomain(domainId, {
            uid: { $in: uniqueUids },
            join: true,
        }).project({ uid: 1 }).toArray();
        if (domainUsers.length !== uniqueUids.length) throw new ValidationError('uids');

        await Promise.all(uniqueUids.map(async (uid) => {
            try {
                await training.enroll(domainId, tid, uid);
            } catch (e) {
                if (!(e instanceof TrainingAlreadyEnrollError)) throw e;
            }
        }));
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('uids', Types.NumericArray)
    async postRemoveUser(domainId: string, tid: ObjectId, uids: number[]) {
        if (!canManageTrainingPlans(this.user)) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        await training.get(domainId, tid);
        if (!Array.isArray(uids) || !uids.length || uids.length > 500
            || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 1)) throw new ValidationError('uids');

        const removed = await Promise.all(Array.from(new Set(uids)).map((uid) => training.unenroll(domainId, tid, uid)));
        this.back({
            removedCount: removed.filter(Boolean).length,
            displayAttend: training.getDisplayAttend(await training.get(domainId, tid)),
        });
    }

    @param('tid', Types.ObjectId)
    async postDelete(domainId: string, tid: ObjectId) {
        if (!canManageTrainingPlans(this.user)) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        const tdoc = await training.get(domainId, tid);
        await Promise.all([
            training.del(domainId, tid),
            storage.del(tdoc.files?.map((i) => `training/${domainId}/${tid}/${i.name}`) || [], this.user._id),
        ]);
        this.response.redirect = this.url('training_main');
    }
}

class TrainingEditHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId, true)
    async prepare(domainId: string, tid: ObjectId) {
        if (!canManageTrainingPlans(this.user)) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        if (tid) this.tdoc = await training.get(domainId, tid);
    }

    async get() {
        this.response.template = 'training_edit.html';
        this.response.body = {
            page_name: this.tdoc ? 'training_edit' : 'training_create',
            initialAttendCount: this.tdoc?.initialAttendCount ?? this.tdoc?.attend ?? 0,
            canEditTraining: canManageTrainingPlans(this.user),
        };
        if (this.tdoc) {
            this.response.body.tdoc = this.tdoc;
            this.response.body.dag = JSON.stringify(this.tdoc.dag, null, 2);
        }
    }

    @param('tid', Types.ObjectId, true)
    @param('title', Types.Title)
    @param('content', Types.Content)
    @param('dag', Types.Content)
    @param('pin', Types.UnsignedInt)
    @param('description', Types.Content)
    @param('allowSelfEnroll', Types.Boolean)
    @param('initialAttendCount', Types.UnsignedInt)
    @param('requireSequentialChapters', Types.Boolean)
    async post(
        domainId: string, tid: ObjectId,
        title: string, content: string,
        _dag: string, pin = 0, description: string,
        allowSelfEnroll = false, initialAttendCount = 0, requireSequentialChapters = false,
    ) {
        if ((!!this.tdoc?.pin) !== (!!pin)) this.checkPerm(PERM.PERM_PIN_TRAINING);
        if (initialAttendCount > 1000000) throw new ValidationError('initialAttendCount');
        const dag = await _parseDagJson(domainId, _dag);
        if (requireSequentialChapters) {
            const ids = dag.map((chapter) => chapter._id);
            if (ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
                throw new ValidationError('dag', null, 'Chapter IDs must be unique positive integers');
            }
        }
        const pids = training.getPids(dag);
        assert(pids.length, new ValidationError('dag', null, 'Please specify at least one problem'));
        if (!tid) {
            tid = await training.add(
                domainId, title, content, this.user._id, dag, description, pin,
                allowSelfEnroll, initialAttendCount, requireSequentialChapters,
            );
        } else {
            const initialAttendChanged = this.tdoc.initialAttendCount === undefined
                || this.tdoc.initialAttendCount !== initialAttendCount;
            await training.edit(domainId, tid, {
                title, content, dag, description, pin, allowSelfEnroll, initialAttendCount, requireSequentialChapters,
                ...(initialAttendChanged ? { initialAttendActualCount: this.tdoc.attend || 0 } : {}),
            });
        }
        this.response.body = { tid };
        this.response.redirect = this.url('training_detail', { tid });
    }
}

export class TrainingFilesHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId)
    async prepare(domainId: string, tid: ObjectId) {
        if (!canManageTrainingPlans(this.user)) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        this.tdoc = await training.get(domainId, tid);
    }

    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        this.response.body = {
            tdoc: this.tdoc,
            canEditTraining: canManageTrainingPlans(this.user),
            tsdoc: await training.getStatus(domainId, this.tdoc.docId, this.user._id),
            udoc: await user.getById(domainId, this.tdoc.owner),
            files: sortFiles(this.tdoc.files || []),
            urlForFile: (filename: string) => this.url('training_file_download', { tid, filename }),
        };
        this.response.pjax = 'partials/files.html';
        this.response.template = 'training_files.html';
    }

    @param('tid', Types.ObjectId)
    @post('filename', Types.Filename, true)
    async postUploadFile(domainId: string, tid: ObjectId, filename: string) {
        if ((this.tdoc.files?.length || 0) >= system.get('limit.contest_files')) {
            throw new FileLimitExceededError('count');
        }
        const file = this.request.files?.file;
        if (!file) throw new ValidationError('file');
        const size = Math.sum((this.tdoc.files || []).map((i) => i.size)) + file.size;
        if (size >= system.get('limit.contest_files_size')) {
            throw new FileLimitExceededError('size');
        }
        await storage.put(`training/${domainId}/${tid}/${filename}`, file.filepath, this.user._id);
        const meta = await storage.getMeta(`training/${domainId}/${tid}/${filename}`);
        const payload = { _id: filename, name: filename, ...pick(meta, ['size', 'lastModified', 'etag']) };
        if (!meta) throw new FileUploadError();
        await training.edit(domainId, tid, { files: [...(this.tdoc.files || []), payload] });
        this.back();
    }

    @param('tid', Types.ObjectId)
    @post('files', Types.ArrayOf(Types.Filename))
    async postDeleteFiles(domainId: string, tid: ObjectId, files: string[]) {
        await Promise.all([
            storage.del(files.map((t) => `training/${domainId}/${tid}/${t}`), this.user._id),
            training.edit(domainId, tid, { files: this.tdoc.files.filter((i) => !files.includes(i.name)) }),
        ]);
        this.back();
    }
}
export class TrainingFileDownloadHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean)
    async get(domainId: string, tid: ObjectId, filename: string, noDisposition = false) {
        this.response.addHeader('Cache-Control', 'private, no-store');
        const tdoc = await training.get(domainId, tid);
        await checkTrainingViewAccess(this, domainId, tdoc);
        const target = `training/${domainId}/${tid}/${filename}`;
        const file = await storage.getMeta(target);
        await oplog.log(this, 'download.file.training', {
            target,
            size: file?.size || 0,
        });
        if (file && noDisposition && (isMediaCacheRequest(this) || this.request.query?.__media_version)
            && tryRedirectAsset(this, { path: target, meta: file })) return;
        this.response.redirect = await storage.signDownloadLink(
            target, noDisposition ? undefined : filename, false, 'user', file || undefined,
        );
    }
}

export async function apply(ctx) {
    ctx.Route('training_main', '/training', TrainingMainHandler, PERM.PERM_VIEW_TRAINING);
    ctx.Route('training_create', '/training/create', TrainingEditHandler);
    ctx.Route('training_detail', '/training/:tid', TrainingDetailHandler, PERM.PERM_VIEW_TRAINING);
    ctx.Route('training_edit', '/training/:tid/edit', TrainingEditHandler);
    ctx.Route('training_files', '/training/:tid/file', TrainingFilesHandler, PERM.PERM_VIEW_TRAINING);
    ctx.Route('training_file_download', '/training/:tid/file/:filename', TrainingFileDownloadHandler, PERM.PERM_VIEW_TRAINING);
}
