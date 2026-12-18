import { exec } from 'child_process';
import path from 'path';
import { inspect } from 'util';
import * as yaml from 'js-yaml';
import { omit, pick } from 'lodash';
import { lookup } from 'mime-types';
import moment from 'moment-timezone';
import { ObjectId } from 'mongodb';
import Schema from 'schemastery';
import { randomstring, Time } from '@hydrooj/utils';
import {
    AccessDeniedError, CannotEditSuperAdminError, CsrfTokenError, NotLaunchedByPM2Error, PermissionError, UserAlreadyExistError, UserNotFoundError, ValidationError,
    VerifyPasswordError,
} from '../error';
import type { CppEditorMode } from '../interface';
import { tryRedirectAsset } from '../lib/asset_delivery';
import avatar from '../lib/avatar';
import { checkStudentUsernameRequest } from '../lib/classroom_student';
import { beijingDay, defaultPolicy, parsePolicy } from '../lib/daily_quiz';
import { withDomainMembershipRemoval } from '../lib/domain_membership';
import { isScratchDomain } from '../lib/domain_type';
import { isMediaCacheRequest, setMediaCacheHeaders } from '../lib/media_cache';
import { presentOpeningMessage, updateOpeningMessage } from '../lib/opening_message';
import {
    bindPointLotteryBadgePrizes, buildPointLotteryConfigFromForm, ensureGlobalPointLotteryState,
    getPointLotteryBadges, getPointLotteryBadgeUpgradeBadgeIdsFromForm,
    getPointLotteryConfig, getPointLotteryStoragePrefix,
    POINT_LOTTERY_BADGE_MAX_DURATION_HOURS, POINT_LOTTERY_CONFIG_KEY,
    POINT_LOTTERY_POINTS_FIELD, POINT_LOTTERY_TOTAL_POINTS_FIELD, pointLotteryUserColl, publicPointLotteryPrize,
} from '../lib/point_lottery';
import { normalizeStudentLevel, STUDENT_LEVELS } from '../lib/student_level';
import {
    defaultStudentSubmissionLanguagePolicy, listSubmissionLanguageOptions, parseStudentSubmissionLanguagePolicy,
} from '../lib/student_submission_language';
import { canManageAnyDomain } from '../lib/teacher_domains';
import { Logger } from '../logger';
import { BUILTIN_ROLES, PERM, PRIV, STATUS } from '../model/builtin';
import { classFlowDeliveryFields } from '../model/classflow_delivery';
import * as dailyQuiz from '../model/daily_quiz';
import * as document from '../model/document';
import domain from '../model/domain';
import * as oplog from '../model/oplog';
import record from '../model/record';
import * as setting from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import token from '../model/token';
import { loadTrainingDashboard, trainingDashboardScope } from '../model/training_dashboard';
import user, { handleMailLower, User as HydroUser } from '../model/user';
import workspace from '../model/workspace';
import {
    ConnectionHandler, Handler, param, requireSudo, Types,
} from '../service/server';
import { JudgeResultCallbackContext } from './judge';

const logger = new Logger('manage');
const LOTTERY_PRIZE_IMAGE_LIMIT = 4 * 1024 * 1024;
const LOTTERY_PRIZE_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
type LotteryPointRankType = 'total' | 'current';
const LOTTERY_POINT_RANK_TYPES: LotteryPointRankType[] = ['total', 'current'];

function set(key: string, value: any) {
    if (setting.SYSTEM_SETTINGS_BY_KEY[key]) {
        const s = setting.SYSTEM_SETTINGS_BY_KEY[key];
        if (s.flag & setting.FLAG_DISABLED) return undefined;
        if ((s.flag & setting.FLAG_SECRET) && !value) return undefined;
        if (s.type === 'boolean') {
            if (value === 'on') return true;
            return false;
        }
        if (s.type === 'number') {
            if (!Number.isSafeInteger(+value)) throw new ValidationError(key);
            return +value;
        }
        if (s.subType === 'yaml') {
            try {
                yaml.load(value);
            } catch (e) {
                throw new ValidationError(key);
            }
        }
        return value;
    }
    return undefined;
}

function getRequestFile(files: any, key: string) {
    const file = files?.[key];
    if (Array.isArray(file)) return file[0];
    return file;
}

async function applyLotteryPrizeImageUploads(handler: Handler, args: any) {
    const files = handler.request.files || {};
    const indexedKeys = Object.keys({ ...args, ...files })
        .map((key) => /^prize(\d+)(?:Name|ImageFile)$/.exec(key)?.[1])
        .filter((index): index is string => index !== undefined)
        .map((index) => +index);
    const count = Math.max(
        Math.floor(+args.prizeCount || 0),
        indexedKeys.length ? Math.max(...indexedKeys) + 1 : 0,
    );
    const version = Date.now();
    const uploads: Promise<void>[] = [];
    for (let i = 0; i < count; i++) {
        // Badge prizes use badge artwork instead of uploading a prize image.
        const kind = args[`prize${i}Kind`];
        if (kind === 'badge' || kind === 'badge_choice') continue;
        const file = getRequestFile(files, `prize${i}ImageFile`);
        if (!file || !file.size) continue;
        if (file.size > LOTTERY_PRIZE_IMAGE_LIMIT) throw new ValidationError(`prize${i}ImageFile`);
        const ext = path.extname(file.originalFilename || '').toLowerCase();
        if (!LOTTERY_PRIZE_IMAGE_EXTS.includes(ext)) throw new ValidationError(`prize${i}ImageFile`);
        const filename = `lottery-prize-${version}-${i}-${Math.random().toString(36).slice(2, 8)}${ext}`;
        const storagePath = `${getPointLotteryStoragePrefix(handler.domain)}/${filename}`;
        uploads.push(storage.put(storagePath, file.filepath, handler.user._id).then(() => {
            args[`prize${i}Image`] = handler.url('point_lottery_prize_image', { filename, query: { v: version } });
        }));
    }
    await Promise.all(uploads);
}

class SystemHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }
}

class SystemMainHandler extends SystemHandler {
    noCheckPermView = true;

    async prepare() {
        if (this.request.method.toLowerCase() === 'get' && await canManageAnyDomain(this)) return;
        await super.prepare();
    }

    async get() {
        this.response.redirect = this.url(this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ? 'manage_training_dashboard' : 'manage_domains');
    }
}

class SystemCheckConnHandler extends ConnectionHandler {
    id: string;

    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        await this.check();
    }

    async check() {
        const log = (payload: any) => this.send({ type: 'log', payload });
        const warn = (payload: any) => this.send({ type: 'warn', payload });
        const error = (payload: any) => this.send({ type: 'error', payload });
        await this.ctx.check.run(this, log, warn, error, (id) => { this.id = id; });
    }

    async cleanup() {
        this.ctx.check.cancel(this.id);
    }
}

class SystemDashboardHandler extends SystemMainHandler {
    async postRestart() {
        if (!process.env.pm_cwd) throw new NotLaunchedByPM2Error();
        exec(`pm2 reload "${process.env.name}"`);
        this.back();
    }
}

class SystemTrainingDashboardHandler extends Handler {
    private scopePromise?: ReturnType<typeof trainingDashboardScope>;

    private dashboardScope() {
        this.scopePromise ||= trainingDashboardScope(this);
        return this.scopePromise;
    }

    async prepare() {
        await this.dashboardScope();
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Vary', 'Cookie, Authorization');
    }

    async get() {
        const dashboard = await loadTrainingDashboard(this, new Date(), await this.dashboardScope());
        this.response.template = this.request.headers['x-training-dashboard'] === 'fragment'
            ? 'partials/training_dashboard_view.html' : 'manage_training_dashboard.html';
        this.response.body = { dashboard };
    }
}

class SystemScriptHandler extends SystemHandler {
    async get() {
        this.response.template = 'manage_script.html';
        this.response.body.scripts = global.Hydro.script;
    }

    @param('id', Types.Name)
    @param('args', Types.Content, true)
    async post(domainId: string, id: string, raw = '{}') {
        if (!global.Hydro.script[id]) throw new ValidationError('id');
        let args = JSON.parse(raw);
        if (typeof global.Hydro.script[id].validate === 'function') {
            args = global.Hydro.script[id].validate(args);
        }
        const rid = await record.add(domainId, -1, this.user._id, '-', id, false, { input: [raw], type: 'pretest' });
        const c = new JudgeResultCallbackContext(this.ctx, { type: 'judge', domainId, rid });
        c.next({ message: `Running script: ${id} `, status: STATUS.STATUS_JUDGING });
        const start = Date.now();
        // Maybe async?
        global.Hydro.script[id].run(args, (data) => c.next(data))
            .then((ret: any) => c.end({
                status: STATUS.STATUS_ACCEPTED,
                message: inspect(ret, false, 10, true),
                judger: 1,
                time: Date.now() - start,
                memory: 0,
            }))
            .catch((err: Error) => {
                logger.error(err);
                c.end({
                    status: STATUS.STATUS_SYSTEM_ERROR,
                    message: `${err.message} \n${(err as any).params || []} \n${err.stack} `,
                    judger: 1,
                    time: Date.now() - start,
                    memory: 0,
                });
            });
        this.response.body = { rid };
        this.response.redirect = this.url('record_detail', { rid });
    }
}

class SystemSettingHandler extends SystemHandler {
    @requireSudo
    async get() {
        this.response.template = 'manage_setting.html';
        this.response.body.current = {};
        this.response.body.settings = setting.SYSTEM_SETTINGS;
        for (const s of this.response.body.settings) {
            this.response.body.current[s.key] = system.get(s.key);
        }
    }

    @requireSudo
    async post(args: any) {
        const tasks = [];
        const booleanKeys = args.booleanKeys || {};
        delete args.booleanKeys;
        for (const key in args) {
            if (typeof args[key] === 'object') {
                for (const subkey in args[key]) {
                    const val = set(`${key}.${subkey}`, args[key][subkey]);
                    if (val !== undefined) {
                        tasks.push(system.set(`${key}.${subkey}`, val));
                    }
                }
            }
        }
        for (const key in booleanKeys) {
            if (typeof booleanKeys[key] === 'object') {
                for (const subkey in booleanKeys[key]) {
                    if (!args[key]?.[subkey]) tasks.push(system.set(`${key}.${subkey}`, false));
                }
            }
        }
        await Promise.all(tasks);
        this.ctx.broadcast('system/setting', args);
        this.back();
    }
}

class SystemConfigHandler extends SystemHandler {
    @requireSudo
    async get() {
        this.response.template = 'manage_config.html';
        let value = this.ctx.setting.configSource;

        const processNode = (node: any, schema: Schema<any, any>, parent?: any, accessKey?: string) => {
            if (!node) return;
            if (['union', 'intersect'].includes(schema.type)) {
                for (const item of schema.list) processNode(node, item, parent, accessKey);
            }
            if (parent && (schema.meta.secret === true || schema.meta.role === 'secret')) {
                if (schema.type === 'string') parent[accessKey] = '[hidden]';
                // TODO support more types
            }
            if (schema.type === 'object') {
                for (const key in schema.dict) processNode(node[key], schema.dict[key], node, key);
            }
        };

        try {
            const temp = yaml.load(this.ctx.setting.configSource);
            for (const schema of this.ctx.setting.settings) processNode(temp, schema);
            value = yaml.dump(temp);
        } catch (e) {
            logger.error('Failed to process config', e.message);
        }
        this.response.body = {
            schema: Schema.intersect(this.ctx.setting.settings).toJSON(),
            value,
        };
    }

    @requireSudo
    @param('value', Types.String)
    async post({ }, value: string) {
        const oldConfig = yaml.load(this.ctx.setting.configSource);
        let config;
        const processNode = (node: any, old: any, schema: Schema<any, any>, parent?: any, accessKey?: string) => {
            if (['union', 'intersect'].includes(schema.type)) {
                for (const item of schema.list) processNode(node, old, item, parent, accessKey);
            }
            if (parent && (schema.meta.secret === true || schema.meta.role === 'secret')) {
                if (node === '[hidden]') parent[accessKey] = old;
                // TODO support more types
            }
            if (schema.type === 'object') {
                for (const key in schema.dict) processNode(node[key] || {}, old[key] || {}, schema.dict[key], node, key);
            }
        };

        try {
            config = yaml.load(value);
            for (const schema of this.ctx.setting.settings) processNode(config, oldConfig, schema, null, '');
        } catch (e) {
            throw new ValidationError('value', '', e.message);
        }
        await this.ctx.setting.saveConfig(config);
    }
}

/* eslint-disable no-await-in-loop */
class SystemUserImportHandler extends SystemHandler {
    async get() {
        this.response.body.users = [];
        this.response.template = 'manage_user_import.html';
    }

    @param('users', Types.Content)
    @param('draft', Types.Boolean)
    async post(domainId: string, _users: string, draft: boolean) {
        const users = _users.split('\n');
        const udocs: { email: string, username: string, password: string, displayName?: string, [key: string]: any }[] = [];
        const messages = [];
        const mapping = Object.create(null);
        const groups: Record<string, string[]> = Object.create(null);
        for (const i in users) {
            const u = users[i];
            if (!u.trim()) continue;
            let [email, username, password, displayName, extra] = u.split('\t').map((t) => t.trim());
            if (!email || !username || !password) {
                const data = u.split(',').map((t) => t.trim());
                [email, username, password, displayName, extra] = data;
                if (data.length > 5) extra = data.slice(4).join(',');
            }
            if (email && username && password) {
                if (!Types.Email[1](email)) messages.push(`Line ${+i + 1}: Invalid email.`);
                else if (!Types.Username[1](username)) messages.push(`Line ${+i + 1}: Invalid username`);
                else if (!Types.Password[1](password)) messages.push(`Line ${+i + 1}: Invalid password`);
                else if (udocs.find((t) => t.email === email) || await user.getByEmail('system', email)) {
                    messages.push(`Line ${+i + 1}: Email ${email} already exists.`);
                } else if (udocs.find((t) => t.username === username) || await user.getByUname('system', username)) {
                    messages.push(`Line ${+i + 1}: Username ${username} already exists.`);
                } else {
                    const payload: any = {};
                    try {
                        const data = JSON.parse(extra);
                        if (data.group) {
                            groups[data.group] ||= [];
                            groups[data.group].push(email);
                        }
                        Object.assign(payload, data);
                    } catch (e) { }
                    Object.assign(payload, {
                        email, username, password, displayName,
                    });
                    await this.ctx.serial('user/import/parse', payload);
                    udocs.push(payload);
                }
            } else messages.push(`Line ${+i + 1}: Input invalid.`);
        }
        messages.push(`${udocs.length} users found.`);
        if (!draft) {
            for (const udoc of udocs) {
                try {
                    const uid = await user.create(udoc.email, udoc.username, udoc.password);
                    mapping[udoc.email] = uid;
                    if (udoc.displayName) await domain.setUserInDomain(domainId, uid, { displayName: udoc.displayName });
                    if (udoc.school) await user.setById(uid, { school: udoc.school });
                    if (udoc.studentId) await user.setById(uid, { studentId: udoc.studentId });
                    await this.ctx.serial('user/import/create', uid, udoc);
                } catch (e) {
                    messages.push(e.message);
                }
            }
            const existing = await user.listGroup(domainId);
            for (const name in groups) {
                const uids = groups[name].map((i) => mapping[i]).filter((i) => i);
                const current = existing.find((i) => i.name === name)?.uids || [];
                if (uids.length) await user.updateGroup(domainId, name, Array.from(new Set([...current, ...uids])));
            }
        }
        this.response.body.users = udocs;
        this.response.body.messages = messages;
    }
}
/* eslint-enable no-await-in-loop */

const Priv = omit(PRIV, ['PRIV_DEFAULT', 'PRIV_NEVER', 'PRIV_NONE', 'PRIV_ALL']);
const allPriv = Math.sum(Object.values(Priv));
const MANAGED_STUDENT_SORTS = ['submit', 'login', 'practice'];
const MANAGED_STUDENT_SORT_DIRECTIONS = ['desc', 'asc'];
const CPP_EDITOR_MODES: CppEditorMode[] = ['beginner', 'preset', 'proficient'];
type ManagedStudentSort = 'submit' | 'login' | 'practice';
type ManagedStudentSortDirection = 'desc' | 'asc';

async function getManageTargetUser(domainId: string, query: string) {
    const q = query.trim();
    if (!q) return null;
    const uid = /^\d+$/.test(q) ? +q : null;
    if (uid !== null) return user.getById(domainId, uid);
    return user.getByUname(domainId, q);
}

function isPasswordResetProtectedTarget(udoc: HydroUser) {
    return udoc._id <= 1 || udoc.priv === -1 || udoc.priv === allPriv;
}

function checkPasswordResetTarget(udoc: HydroUser) {
    if (isPasswordResetProtectedTarget(udoc)) throw new CannotEditSuperAdminError();
}

function isManagedStudent(udoc: Pick<HydroUser, '_id' | 'priv'>) {
    return udoc._id > 1
        && !!(udoc.priv & PRIV.PRIV_USER_PROFILE)
        && !(udoc.priv & PRIV.PRIV_EDIT_SYSTEM)
        && !(udoc.priv & PRIV.PRIV_JUDGE);
}

function normalizeManagedStudentText(value: string, key: string) {
    const result = value.trim();
    if (result.length > 255) throw new ValidationError(key);
    return result;
}

function resolveManagedStudentCppEditorMode(
    globalValue: unknown, legacyValue?: unknown, legacyCppStarterTemplate?: boolean,
): CppEditorMode {
    if (typeof globalValue === 'string' && CPP_EDITOR_MODES.includes(globalValue as CppEditorMode)) {
        return globalValue as CppEditorMode;
    }
    if (typeof legacyValue === 'string' && CPP_EDITOR_MODES.includes(legacyValue as CppEditorMode)) {
        return legacyValue as CppEditorMode;
    }
    return legacyCppStarterTemplate ? 'preset' : 'proficient';
}

async function getManagedStudents(
    allDomains: ManagedStudentDomain[], sort: ManagedStudentSort, direction: ManagedStudentSortDirection,
) {
    const domainIds = allDomains.map((item) => item.id);
    const joined = await domain.collUser.find({
        domainId: { $in: domainIds }, uid: { $gt: 1 }, join: true, blockedByStudentManagement: { $ne: true },
    })
        .project<{
            uid: number; domainId: string; displayName?: string; nSubmit?: number; nAccept?: number;
        }>({
            uid: 1, domainId: 1, displayName: 1, nSubmit: 1, nAccept: 1,
        })
        .toArray();
    const candidateUids = Array.from(new Set(joined.map((row) => row.uid)));
    if (!candidateUids.length) return [];
    const userPrivDocs = await user.getMulti({ _id: { $in: candidateUids } }, ['_id', 'priv']).toArray();
    const excludedLegacyUids = await workspace.getExcludedLegacyUids();
    const studentUidSet = new Set(userPrivDocs
        .filter((udoc) => isManagedStudent(udoc) && !excludedLegacyUids.has(udoc._id))
        .map((udoc) => udoc._id));
    const studentUids = candidateUids.filter((uid) => studentUidSet.has(uid));
    if (!studentUids.length) return [];
    const membershipsByUid = new Map<number, typeof joined>();
    for (const membership of joined) {
        membershipsByUid.set(membership.uid, [...(membershipsByUid.get(membership.uid) || []), membership]);
    }
    const domainNameById = new Map(allDomains.map((item) => [item.id.toLowerCase(), item.name]));
    const [udict, recentActivity, accounts] = await Promise.all([
        user.getListForRender('system', studentUids, true),
        record.coll.aggregate<{ _id: number, lastRecordId: ObjectId }>([
            {
                $match: {
                    domainId: { $in: domainIds },
                    uid: { $in: studentUids },
                    pid: { $gt: 0 },
                    contest: { $nin: [record.RECORD_PRETEST, record.RECORD_GENERATE] },
                },
            },
            { $group: { _id: '$uid', lastRecordId: { $max: '$_id' } } },
        ]).toArray(),
        // getListForRender overlays membership fields over user fields. Read
        // this account-wide preference directly so legacy membership data can
        // never shadow it in the student management editor.
        user.getMulti({ _id: { $in: studentUids } }, ['_id', 'cppEditorMode', 'studentLevel', 'accountDisabled']).toArray(),
    ]);
    const accountsByUid = new Map(accounts.map((account) => [account._id, account]));
    const lastSubmitAtByUid = new Map(recentActivity.map((row) => [row._id, row.lastRecordId.getTimestamp()]));
    const students = studentUids.map((uid) => {
        const udoc = udict[uid];
        const memberships = membershipsByUid.get(uid) || [];
        const defaultMembership = memberships.find(
            (membership) => membership.domainId.toLowerCase() === `${(udoc as any).defaultDomain || ''}`.toLowerCase(),
        );
        const displayName = defaultMembership?.displayName || memberships[0]?.displayName || udoc.displayName || udoc.uname;
        const loginAt = (udoc as unknown as Pick<HydroUser, 'loginat'>).loginat;
        return {
            ...udoc,
            uid,
            displayName,
            accountDisabled: accountsByUid.get(uid)?.accountDisabled === true,
            studentLevel: normalizeStudentLevel(accountsByUid.get(uid)?.studentLevel),
            cppEditorMode: resolveManagedStudentCppEditorMode(
                accountsByUid.get(uid)?.cppEditorMode, undefined, false,
            ),
            submitCount: memberships.reduce((sum, membership) => sum + (membership.nSubmit || 0), 0),
            acceptedCount: memberships.reduce((sum, membership) => sum + (membership.nAccept || 0), 0),
            loginAt,
            lastSubmitAt: lastSubmitAtByUid.get(uid) || null,
            domainNames: memberships.map((membership) => domainNameById.get(membership.domainId.toLowerCase()) || membership.domainId),
            domainIds: memberships.map((membership) => membership.domainId),
            searchText: [
                uid, displayName, udoc.uname, udoc.mail, udoc.school, udoc.studentId,
                ...memberships.map((membership) => domainNameById.get(membership.domainId.toLowerCase()) || membership.domainId),
            ]
                .filter(Boolean)
                .join(' ')
                .toLocaleLowerCase(),
        };
    });
    const getTime = (value: Date | null | undefined) => value?.getTime() || 0;
    return students.sort((a, b) => {
        let comparison = 0;
        if (sort === 'login') {
            comparison = getTime(b.loginAt) - getTime(a.loginAt)
                || b.submitCount - a.submitCount
                || a.uid - b.uid;
        } else if (sort === 'practice') {
            comparison = getTime(b.lastSubmitAt) - getTime(a.lastSubmitAt)
                || b.submitCount - a.submitCount
                || a.uid - b.uid;
        } else {
            comparison = b.submitCount - a.submitCount
                || getTime(b.lastSubmitAt) - getTime(a.lastSubmitAt)
                || a.uid - b.uid;
        }
        return direction === 'asc' ? -comparison : comparison;
    });
}

async function getManagedStudent(uid: number, allDomains: ManagedStudentDomain[]) {
    const [membership, target, excludedLegacyUids] = await Promise.all([
        domain.collUser.findOne({
            domainId: { $in: allDomains.map((item) => item.id) }, uid, join: true, blockedByStudentManagement: { $ne: true },
        }),
        user.getById('system', uid),
        workspace.getExcludedLegacyUids(),
    ]);
    return membership && target && isManagedStudent(target) && !excludedLegacyUids.has(uid) ? target : null;
}

interface ManagedStudentDomain {
    id: string;
    name: string;
}

async function getManagedDomains(): Promise<ManagedStudentDomain[]> {
    const ddocs = await workspace.getDomains(workspace.LEGACY_WORKSPACE_ID);
    return ddocs.map((ddoc) => ({ id: ddoc._id, name: ddoc.name || ddoc._id }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

async function getManagedStudentDomains(uid: number, allDomains: ManagedStudentDomain[]) {
    const [memberships, userDoc] = await Promise.all([
        domain.collUser.find({ uid, join: true, blockedByStudentManagement: { $ne: true } }).project<{ domainId: string }>({ domainId: 1 }).toArray(),
        user.coll.findOne({ _id: uid }, { projection: { defaultDomain: 1 } }),
    ]);
    const joinedDomainIds = new Set(memberships.map((membership) => membership.domainId));
    const domains = allDomains.filter((item) => joinedDomainIds.has(item.id));
    const joinedDomainCount = memberships.length
        ? await domain.coll.countDocuments({ _id: { $in: memberships.map((membership) => membership.domainId) } })
        : 0;
    const storedDefaultDomain = typeof userDoc?.defaultDomain === 'string'
        ? userDoc.defaultDomain.toLowerCase()
        : '';
    // Do not infer a default from the management page's current domain. An
    // inferred checked radio looked saved in the UI, while login correctly had
    // no persisted preference to follow.
    const selectedDefaultDomain = domains.find((item) => item.id.toLowerCase() === storedDefaultDomain)?.id || '';
    return {
        domains,
        selectedDefaultDomain,
        joinedDomainCount,
    };
}

/** A compact roster without submission aggregates or private account fields. */
async function getManagedDailyQuizRoster(allDomains: ManagedStudentDomain[], uid?: number) {
    const memberships = await domain.collUser.find({
        domainId: { $in: allDomains.map((item) => item.id) }, uid: uid || { $gt: 1 },
        join: true, blockedByStudentManagement: { $ne: true },
    }).project<{ uid: number, domainId: string, displayName?: string, role?: string }>({
        uid: 1, domainId: 1, displayName: 1, role: 1,
    }).toArray();
    const candidateUids = [...new Set(memberships.map((item) => item.uid))];
    if (!candidateUids.length) return [];
    const [accounts, excludedUids, domainDocs] = await Promise.all([
        user.getMulti({ _id: { $in: candidateUids } }, ['_id', 'priv', 'uname', 'displayName', 'avatar', 'defaultDomain']).toArray(),
        workspace.getExcludedLegacyUids(),
        domain.coll.find({ _id: { $in: allDomains.map((item) => item.id) } }).project({ roles: 1, domainType: 1 }).toArray(),
    ]);
    const membershipsByUid = new Map<number, typeof memberships>();
    for (const membership of memberships) {
        const joined = membershipsByUid.get(membership.uid) || [];
        joined.push(membership);
        membershipsByUid.set(membership.uid, joined);
    }
    const domainNames = new Map(allDomains.map((item) => [item.id, item.name]));
    const domainsById = new Map(domainDocs.map((item) => [item._id, item]));
    return accounts.filter((account) => isManagedStudent(account) && !excludedUids.has(account._id)).map((account) => {
        const joined = membershipsByUid.get(account._id) || [];
        const preferred = joined.find((item) => item.domainId.toLowerCase() === `${account.defaultDomain || ''}`.toLowerCase());
        return {
            uid: account._id, name: preferred?.displayName || joined[0]?.displayName || account.displayName || account.uname,
            uname: account.uname, avatar: avatar(account.avatar),
            domainIds: joined.map((item) => item.domainId),
            domainNames: joined.map((item) => domainNames.get(item.domainId) || item.domainId),
            eligibleDomainIds: joined.filter((item) => {
                const ddoc = domainsById.get(item.domainId);
                const role = account.priv & PRIV.PRIV_MANAGE_ALL_DOMAIN ? 'root' : item.role || 'default';
                const permission = ddoc?.roles?.[role] ? BigInt(ddoc.roles[role]) : BUILTIN_ROLES[role] || 0n;
                const required = PERM.PERM_VIEW | (isScratchDomain(ddoc) ? 0n : PERM.PERM_VIEW_PROBLEM);
                return !!ddoc && (permission & required) === required;
            }).map((item) => item.domainId),
        };
    }).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.uid - b.uid);
}

function validateDailyQuizDay(value: string, today = beijingDay()) {
    const day = value || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !moment(day, 'YYYY-MM-DD', true).isValid() || day > today) {
        throw new ValidationError('day', null, '请选择有效且不晚于今天的答题日期');
    }
    return day;
}

function selectDailyQuizClassroom(classroom: string, domains: ManagedStudentDomain[]) {
    if (!classroom || classroom === 'all') return '';
    const selected = domains.find((item) => item.id.toLowerCase() === classroom.toLowerCase());
    if (!selected) throw new ValidationError('classroom');
    return selected.id;
}

function rewriteManagedDailyQuizItems<T extends { id: number, day?: string, stem: string, options: string[], analysis: string }>(
    items: T[], uid: number, handler: Handler, day = '',
): T[] {
    return items.map((item) => {
        const rewrite = (value: string) => value.replace(/file:\/\/([^\s<>"')\]]+)/g, (_, reference: string) => {
            const filename = decodeURIComponent(reference.split(/[?#]/)[0]);
            return handler.url('manage_daily_quiz_file', { uid, day: item.day || day, questionId: item.id, filename });
        });
        return { ...item, stem: rewrite(item.stem), options: item.options.map(rewrite), analysis: rewrite(item.analysis) };
    });
}

function rewriteManagedDailyQuizReport<T extends Awaited<ReturnType<typeof dailyQuiz.getAdminDay>>>(report: T, uid: number, handler: Handler) {
    return { ...report, items: rewriteManagedDailyQuizItems(report.items, uid, handler, report.day) };
}

type ManagedDailyQuizRoster = Awaited<ReturnType<typeof getManagedDailyQuizRoster>>;
type ManagedDailyQuizBatch = Awaited<ReturnType<typeof dailyQuiz.getAdminLearningBatch>>;

async function getManagedDailyQuizBatch(students: ManagedDailyQuizRoster, domains: ManagedStudentDomain[], classroom = '') {
    return dailyQuiz.getAdminLearningBatch(students.map((student) => ({
        uid: student.uid, domainIds: student.eligibleDomainIds.filter((id) => !classroom || id === classroom),
    })), domains);
}

async function presentManagedDailyQuizLearning(state: dailyQuiz.AdminQuizLearningState, handler: Handler, classroom = '') {
    const learning = await dailyQuiz.getAdminLearningDetail(state);
    return {
        ...learning,
        upcomingUrl: handler.url('manage_daily_quiz_student', {
            uid: state.uid, query: { upcoming: '1', ...(classroom ? { classroom } : {}) },
        }),
        explanationUrl: handler.url('manage_daily_quiz_student', {
            uid: state.uid, query: classroom ? { classroom } : {},
        }),
        questions: rewriteManagedDailyQuizItems(learning.questions, state.uid, handler),
        sessions: learning.sessions.map((session) => ({
            ...session,
            detailUrl: handler.url('manage_daily_quiz_student', {
                uid: state.uid, query: { session: session.id, ...(classroom ? { classroom } : {}) },
            }),
        })),
    };
}

class SystemDailyQuizDashboardHandler extends SystemHandler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_ALL);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    @requireSudo
    @param('classroom', Types.String, true)
    async get(domainId: string, classroom = '') {
        const domains = await getManagedDomains();
        classroom = selectDailyQuizClassroom(classroom, domains);
        const students = (await getManagedDailyQuizRoster(domains)).filter((student) => !classroom || student.domainIds.includes(classroom));
        const learning = await getManagedDailyQuizBatch(students, domains, classroom);
        const rows = students.map((student) => {
            const state = learning.byUid.get(student.uid);
            return {
                uid: student.uid, name: student.name, uname: student.uname, avatar: student.avatar, domainNames: student.domainNames,
                enabled: state.enabled, tags: state.configuredTags, ...state.summary,
                detailUrl: this.url('manage_daily_quiz_student', { uid: student.uid, query: classroom ? { classroom } : {} }),
                settingsUrl: this.url('manage_user_management', { query: { uid: student.uid, tab: 'daily', quizView: 'settings' } }),
            };
        });
        const stats = {
            students: rows.length, participants: 0, total: 0, answered: 0, correctCount: 0, wrongCount: 0, unseenCount: 0,
            participationCount: 0, earnedPoints: 0, accuracy: null as number | null,
        };
        for (const row of rows) {
            stats.participants += Number(row.participationCount > 0);
            stats.total += row.total;
            stats.answered += row.answered;
            stats.correctCount += row.correctCount;
            stats.wrongCount += row.wrongCount;
            stats.unseenCount += row.unseenCount;
            stats.participationCount += row.participationCount;
            stats.earnedPoints += row.earnedPoints;
        }
        stats.accuracy = stats.answered ? stats.correctCount / stats.answered * 100 : null;
        const dashboard = { classroom, domains, stats, rows };
        this.response.template = 'manage_daily_quiz.html';
        this.response.body = { dashboard };
        this.UiContext.dailyQuizDashboard = dashboard;
    }
}

function rewriteManagedDailyQuizUpcoming(preview: dailyQuiz.AdminQuizUpcoming, uid: number, handler: Handler): dailyQuiz.AdminQuizUpcoming {
    return {
        ...preview,
        items: preview.items.map((item) => {
            const rewriteFile = (value: string) => value.replace(/file:\/\/([^\s<>"')\]]+)/g, (_, reference: string) => {
                const filename = decodeURIComponent(reference.split(/[?#]/)[0]);
                return handler.url('manage_daily_quiz_preview_file', {
                    uid, day: preview.day, sourceDomain: item.domainId, sourceId: item.sourceId, questionId: item.id, filename,
                });
            });
            return { ...item, stem: rewriteFile(item.stem), options: item.options.map(rewriteFile), analysis: rewriteFile(item.analysis) };
        }),
        ...(preview.next ? { next: rewriteManagedDailyQuizUpcoming(preview.next, uid, handler) } : {}),
    };
}

class SystemDailyQuizStudentHandler extends SystemHandler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_ALL);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('classroom', Types.String, true)
    @param('session', Types.String, true)
    @param('upcoming', Types.String, true)
    async get(domainId: string, uid: number, classroom = '', session = '', upcoming = '') {
        const domains = await getManagedDomains();
        classroom = selectDailyQuizClassroom(classroom, domains);
        const target = (await getManagedDailyQuizRoster(domains, uid))[0];
        if (!target || (classroom && !target.domainIds.includes(classroom))) throw new UserNotFoundError(uid);
        if (upcoming) {
            if (upcoming !== '1' || session) throw new ValidationError('upcoming');
            this.response.body = { upcoming: rewriteManagedDailyQuizUpcoming(await dailyQuiz.getAdminUpcoming(uid, classroom), uid, this) };
            return;
        }
        const batch = await getManagedDailyQuizBatch([target], domains, classroom);
        const state = batch.byUid.get(uid);
        if (session) {
            const report = await dailyQuiz.getAdminLearningSession(state, session);
            this.response.body = { report: rewriteManagedDailyQuizReport(report, uid, this) };
        } else {
            this.response.body = {
                student: { uid, name: target.name, uname: target.uname },
                learning: await presentManagedDailyQuizLearning(state, this, classroom),
            };
        }
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('classroom', Types.String, true)
    @param('day', Types.String)
    @param('questionId', Types.PositiveInt)
    @param('sourceDomain', Types.String)
    @param('sourceId', Types.PositiveInt)
    async postReplaceUpcoming(domainId: string, uid: number, classroom = '', day: string, questionId: number, sourceDomain: string, sourceId: number) {
        const domains = await getManagedDomains();
        classroom = selectDailyQuizClassroom(classroom, domains);
        const target = (await getManagedDailyQuizRoster(domains, uid))[0];
        if (!target || !target.eligibleDomainIds.includes(sourceDomain)
            || (classroom && (!target.domainIds.includes(classroom) || sourceDomain !== classroom))) throw new UserNotFoundError(uid);
        const upcoming = await dailyQuiz.replaceAdminUpcoming(uid, day, questionId, sourceDomain, sourceId, classroom);
        await oplog.log(this, 'manage.replaceDailyQuizQuestion', { uid, day, questionId, sourceDomain, sourceId });
        this.response.body = { upcoming: rewriteManagedDailyQuizUpcoming(upcoming, uid, this) };
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('classroom', Types.String, true)
    @param('sourceDomain', Types.String)
    @param('sourceId', Types.PositiveInt)
    @param('wrongCount', Types.PositiveInt)
    async postMarkExplained(domainId: string, uid: number, classroom = '', sourceDomain: string, sourceId: number, wrongCount: number) {
        const domains = await getManagedDomains();
        classroom = selectDailyQuizClassroom(classroom, domains);
        const target = (await getManagedDailyQuizRoster(domains, uid))[0];
        if (!target || !target.eligibleDomainIds.includes(sourceDomain)
            || (classroom && (!target.domainIds.includes(classroom) || sourceDomain !== classroom))) throw new UserNotFoundError(uid);
        const batch = await getManagedDailyQuizBatch([target], domains, classroom);
        const explanation = await dailyQuiz.markAdminQuestionExplained(batch.byUid.get(uid), sourceDomain, sourceId, wrongCount, this.user._id);
        await oplog.log(this, 'manage.explainDailyQuizQuestion', { uid, sourceDomain, sourceId, wrongCount, count: explanation.count });
        const updated = await getManagedDailyQuizBatch([target], domains, classroom);
        this.response.body = { saved: true, learning: await presentManagedDailyQuizLearning(updated.byUid.get(uid), this, classroom) };
    }
}

async function getManagedDailyQuiz(
    uid: number, joinedDomains: ManagedStudentDomain[], handler: Handler, quizDay?: string, existingBatch?: ManagedDailyQuizBatch,
) {
    const domainIds = joinedDomains.map((item) => item.id);
    const batch = existingBatch || await getManagedDailyQuizBatch(await getManagedDailyQuizRoster(joinedDomains, uid), joinedDomains);
    const state = batch.byUid.get(uid);
    if (!state) throw new UserNotFoundError(uid);
    const learning = await presentManagedDailyQuizLearning(state, handler);
    const storedPolicy = batch.configs[uid] || defaultPolicy();
    const questionTagsByDomain = new Map<string, string[][]>();
    for (const source of batch.catalogue) {
        const questionTags = questionTagsByDomain.get(source.domainId) || [];
        questionTags.push(source.tags);
        questionTagsByDomain.set(source.domainId, questionTags);
    }
    // Compatibility for consumers of the old shape; both values now use exactly the current authorized pool.
    const session = quizDay ? state.sessions.find((item) => item.day === quizDay) : state.sessions[0];
    const report = session ? await dailyQuiz.getAdminLearningSession(state, session.id) : {
        day: quizDay || beijingDay(), total: 0, answered: 0, correctCount: 0, wrongCount: 0,
        earnedPoints: 0, completed: false, items: [],
    };
    return {
        policy: { ...storedPolicy, domains: storedPolicy.domains.filter((item) => domainIds.includes(item.domainId)) },
        learning,
        summary: {
            ...learning.summary, answeredCount: learning.summary.answered, masteredCount: learning.summary.correctCount,
            completedDays: state.sessions.filter((item) => item.completed).length,
            recentSessions: learning.sessions.slice(0, 30), recentMistakes: learning.questions.filter((item) => item.correct === false).slice(0, 20),
        },
        report: rewriteManagedDailyQuizReport(report, uid, handler),
        domains: joinedDomains.map((item) => {
            const questionTags = questionTagsByDomain.get(item.id) || [];
            const counts = new Map<string, number>();
            for (const tags of questionTags) {
                for (const tag of new Set(tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
            }
            return {
                ...item,
                availableCount: questionTags.length,
                questionTags,
                tags: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
                createUrl: handler.url('problem_create_objective', { domainId: item.id }),
            };
        }),
    };
}

class SystemUserManagementHandler extends SystemHandler {
    private canManageAccount(uid: number) {
        if (!this.session._id || this.session.uid !== this.user._id || this.session.sudoUid
            || this.session.scope !== PERM.PERM_ALL.toString()) return false;
        return workspace.canManageLegacyStudentAccount(this.user._id, uid);
    }

    private async canRenameUsername(uid: number) {
        return await this.canManageAccount(uid)
            && (await workspace.renameableStudents(workspace.LEGACY_WORKSPACE_ID, [uid], undefined, true)).has(uid);
    }

    async prepare() {
        this.checkPriv(PRIV.PRIV_ALL);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    @requireSudo
    private verifiedStudentDetails() {
        return true;
    }

    @param('uid', Types.Int, true)
    @param('saved', Types.Int, true)
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    @param('quizDay', Types.String, true)
    @param('create', Types.Boolean, true)
    async get(
        domainId: string, uid = 0, saved = 0, sort: ManagedStudentSort = 'submit',
        order: ManagedStudentSortDirection = 'desc', quizDay = '', create = false,
    ) {
        // This roster contains the legacy workspace. Opening an individual learner's
        // private report still uses the same verification as the editing operations.
        const rosterAccess = !uid && !create && this.session._id && this.session.uid === this.user._id && !this.session.sudoUid
            && this.session.scope === PERM.PERM_ALL.toString()
            && (workspace.isPlatformAdmin(this.user._id) || (workspace.resolveDomainWorkspaceId(this.domain) === workspace.LEGACY_WORKSPACE_ID
                && !await workspace.isAssignedToOtherWorkspace(this.user._id, workspace.LEGACY_WORKSPACE_ID)));
        if (!rosterAccess && this.verifiedStudentDetails() !== true) {
            if (uid || create) this.session.sudoArgs.redirect = this.url('manage_user_management', {
                query: { ...(uid ? { uid } : {}), ...(create ? { create: 1 } : {}), sort, order,
                    ...(quizDay ? { quizDay } : {}), ...pick(this.request.query, ['tab', 'quizView']) },
            });
            return;
        }
        const verifyBeforeDetails = !this.session.sudo || Date.now() - this.session.sudo >= Time.hour;
        if (quizDay && (!/^\d{4}-\d{2}-\d{2}$/.test(quizDay) || !moment(quizDay, 'YYYY-MM-DD', true).isValid())) {
            throw new ValidationError('quizDay', null, '请选择有效的答题日期');
        }
        const allDomains = await getManagedDomains();
        const [students, quizStudents] = await Promise.all([
            getManagedStudents(allDomains, sort, order),
            getManagedDailyQuizRoster(allDomains),
        ]);
        const quizBatch = await getManagedDailyQuizBatch(quizStudents, allDomains);
        const quizStudentsByUid = new Map(quizStudents.map((student) => [student.uid, student]));
        const roster = students.map((student) => {
            const policy = quizBatch.configs[student.uid];
            const quizStudent = quizStudentsByUid.get(student.uid);
            const state = quizBatch.byUid.get(student.uid);
            const enabledDomains = policy?.domains.filter((item) => item.enabled && quizStudent?.eligibleDomainIds.includes(item.domainId)) || [];
            return {
                ...student,
                dailyQuizEnabled: !!state?.enabled,
                dailyQuizDomains: enabledDomains.length,
                dailyQuizLearning: state?.summary || null,
            };
        });
        const selectedStudent = uid ? roster.find((student) => student.uid === uid) : null;
        if (uid && !selectedStudent) throw new UserNotFoundError(uid);
        const selectedStudentDomainState = selectedStudent
            ? await getManagedStudentDomains(selectedStudent.uid, allDomains)
            : { domains: [], selectedDefaultDomain: '', joinedDomainCount: 0 };
        const selectedLanguageDoc = selectedStudent
            ? await user.coll.findOne({ _id: uid }, { projection: { submissionLanguagePolicy: 1 } }) : null;
        const canManageSelectedAccount = !!selectedStudent && await this.canManageAccount(uid);
        this.response.template = 'manage_user_management.html';
        this.response.body = {
            verifyBeforeDetails,
            openStudentCreate: create,
            students: verifyBeforeDetails ? roster.map((student) => ({
                ...pick(student, ['uid', 'displayName', 'uname', 'studentLevel', 'domainIds', 'domainNames',
                    'submitCount', 'acceptedCount', 'dailyQuizEnabled', 'accountDisabled']),
                avatarUrl: avatar(student.avatar),
                searchText: [student.uid, student.displayName, student.uname, ...student.domainNames].join(' ').toLocaleLowerCase(),
            })) : roster,
            studentLevels: STUDENT_LEVELS,
            selectedStudent,
            canManageSelectedAccount,
            canRenameSelectedUsername: canManageSelectedAccount
                && (await workspace.renameableStudents(workspace.LEGACY_WORKSPACE_ID, [uid], undefined, true)).has(uid),
            selectedStudentDomains: selectedStudentDomainState.domains,
            selectedStudentDefaultDomain: selectedStudentDomainState.selectedDefaultDomain,
            selectedStudentJoinedDomainCount: selectedStudentDomainState.joinedDomainCount,
            selectedSubmissionLanguagePolicy: selectedLanguageDoc?.submissionLanguagePolicy || defaultStudentSubmissionLanguagePolicy(),
            submissionLanguageOptions: listSubmissionLanguageOptions(setting.langs),
            selectedDailyQuiz: selectedStudent
                ? await getManagedDailyQuiz(uid, selectedStudentDomainState.domains, this, quizDay, quizBatch) : null,
            selectedOpeningMessage: selectedStudent ? await presentOpeningMessage(uid) : null,
            allDomains,
            saved,
            sort,
            order,
        };
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('status', Types.Range(['active', 'disabled']))
    async postSetAccountStatus(domainId: string, uid: number, status: 'active' | 'disabled') {
        const { origin, 'sec-fetch-site': site } = this.request.headers;
        if ((site && site !== 'same-origin') || (origin !== `https://${this.request.host}`
            && !(this.context.protocol === 'http' && origin === `http://${this.request.host}`))) throw new CsrfTokenError();
        await withDomainMembershipRemoval([uid], [], async () => {
            if (!await this.canManageAccount(uid)) throw new AccessDeniedError();
            const accountDisabled = await user.setAccountDisabled(uid, status === 'disabled');
            await oplog.log(this, 'manage.setAccountStatus', { uid, accountDisabled });
            this.response.body = { saved: true, uid, accountDisabled };
        }, 'uid');
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('title', Schema.string(), true)
    @param('content', Schema.string(), true)
    @param('revision', Types.String, true)
    async postSaveOpeningMessage(domainId: string, uid: number, title = '', content = '', revision = '') {
        await withDomainMembershipRemoval([uid], [], async () => {
            const target = await getManagedStudent(uid, await getManagedDomains());
            if (!target) throw new UserNotFoundError(uid);
            const selectedOpeningMessage = await updateOpeningMessage(
                uid, this.user._id, title, content, revision, this.args.enabled,
            );
            await oplog.log(this, 'manage.saveOpeningMessage', {
                uid, revision: selectedOpeningMessage.revision, enabled: selectedOpeningMessage.enabled,
            });
            this.response.body = { saved: true, selectedOpeningMessage };
        }, 'openingMessage');
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('policy', Types.Content)
    async postSaveDailyQuiz(domainId: string, uid: number, policy: string) {
        await withDomainMembershipRemoval([uid], [], async () => {
            const allDomains = await getManagedDomains();
            const target = await getManagedStudent(uid, allDomains);
            if (!target) throw new UserNotFoundError(uid);
            const joined = await getManagedStudentDomains(uid, allDomains);
            const normalized = parsePolicy(policy, joined.domains.map((item) => item.id));
            await dailyQuiz.savePolicy(uid, normalized, this.user._id);
            await oplog.log(this, 'manage.saveDailyQuiz', { uid, policy: normalized });
            this.response.body = { saved: true, selectedDailyQuiz: await getManagedDailyQuiz(uid, joined.domains, this) };
        }, 'policy');
    }

    @param('uname', Types.Username)
    @param('mail', Types.Email, true)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    @param('displayName', Types.String)
    @param('joinDomain', Types.String)
    @param('school', Types.String, true)
    @param('studentId', Types.String, true)
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    @param('studentLevel', Types.Range(STUDENT_LEVELS.map((level) => level.value)), true)
    async postAddStudent(
        domainId: string, uname: string, mail: string | undefined, password: string, verifyPassword: string,
        displayName: string, joinDomain: string, school = '', studentId = '', sort: ManagedStudentSort = 'submit',
        order: ManagedStudentSortDirection = 'desc', studentLevel = 1,
    ) {
        const json = this.request.json || `${this.request.headers.accept || ''}`.includes('application/json');
        // Only the GET challenge is resumable. Never store a new learner's password in sudoArgs.
        if (!this.session.sudo || Date.now() - this.session.sudo >= Time.hour) {
            if (json) this.response.body = { verifyBeforeCreate: true };
            else this.response.redirect = this.url('manage_user_management', { query: { create: 1, sort, order } });
            return;
        }
        if (password !== verifyPassword) throw new VerifyPasswordError();
        const normalizedDisplayName = normalizeManagedStudentText(displayName, 'displayName');
        if (!normalizedDisplayName) throw new ValidationError('displayName');
        const normalizedSchool = normalizeManagedStudentText(school, 'school');
        const normalizedStudentId = normalizeManagedStudentText(studentId, 'studentId');
        const managedDomains = await getManagedDomains();
        const managedDomain = managedDomains.find((item) => item.id.toLowerCase() === joinDomain.toLowerCase());
        const joinTarget = managedDomain ? await domain.get(managedDomain.id) : null;
        if (!joinTarget) throw new ValidationError('joinDomain');
        const accountMail = mail?.trim() || `${randomstring(12)}@invalid.local`;
        const uid = await user.createInDomain(joinTarget._id, accountMail, uname, password);
        await domain.setUserInDomain(joinTarget._id, uid, {
            join: true, role: 'default', displayName: normalizedDisplayName,
        });
        await user.setById(uid, {
            school: normalizedSchool, studentId: normalizedStudentId, defaultDomain: joinTarget._id,
            cppEditorMode: 'proficient', studentLevel, ...classFlowDeliveryFields(this),
        });
        const url = this.url('manage_user_management', { query: { uid, saved: 1, sort, order } });
        if (json) this.response.body = { saved: true, uid, url };
        else this.response.redirect = url;
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('domainCode', Types.DomainId)
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    async postAddStudentDomain(
        domainId: string, uid: number, domainCode: string,
        sort: ManagedStudentSort = 'submit', order: ManagedStudentSortDirection = 'desc',
    ) {
        const managedDomains = await getManagedDomains();
        const target = await getManagedStudent(uid, managedDomains);
        if (!target) throw new UserNotFoundError(uid);
        const targetDomain = managedDomains.find((item) => item.id.toLowerCase() === domainCode.toLowerCase());
        if (!targetDomain) throw new ValidationError('domainCode');

        await withDomainMembershipRemoval([uid], [], async () => {
            if (!await domain.coll.findOne({ _id: targetDomain.id }, { projection: { _id: 1 } })) {
                throw new ValidationError('domainCode');
            }
            const existing = await domain.collUser.findOne({ domainId: targetDomain.id, uid, join: true });
            if (existing) throw new ValidationError('domainCode', '', '学员已加入该域。');
            await domain.setUserInDomain(targetDomain.id, uid, {
                join: true,
                role: 'default',
                blockedByStudentManagement: false,
            });
            const account = await user.coll.findOne({ _id: uid }, { projection: { defaultDomain: 1 } });
            const hasValidDefault = account?.defaultDomain && await domain.collUser.findOne({
                domainId: account.defaultDomain, uid, join: true,
            });
            if (!hasValidDefault) await user.setById(uid, { defaultDomain: targetDomain.id });
        }, 'domainCode');
        await oplog.log(this, 'manage.addStudentDomain', { uid, domainId: targetDomain.id });
        this.response.body = { saved: true, uid };
        this.response.redirect = this.url('manage_user_management', { query: { uid, saved: 1, sort, order } });
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('domainCode', Types.DomainId)
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    async postRemoveStudentDomain(
        domainId: string, uid: number, domainCode: string,
        sort: ManagedStudentSort = 'submit', order: ManagedStudentSortDirection = 'desc',
    ) {
        const managedDomains = await getManagedDomains();
        const target = await getManagedStudent(uid, managedDomains);
        if (!target) throw new UserNotFoundError(uid);
        const targetDomain = managedDomains.find((item) => item.id.toLowerCase() === domainCode.toLowerCase());
        if (!targetDomain) throw new ValidationError('domainCode');
        const targetDoc = await domain.get(targetDomain.id);
        if (!targetDoc) throw new ValidationError('domainCode');
        if (targetDoc.owner === uid) throw new ValidationError('domainCode', '', '不能从所属域移除域负责人。');

        await withDomainMembershipRemoval([uid], [targetDomain.id], async () => {
            const existing = await domain.collUser.findOne({ domainId: targetDomain.id, uid, join: true });
            if (!existing) throw new ValidationError('domainCode', '', '学员未加入该域。');
            await domain.setUserInDomain(targetDomain.id, uid, {
                join: false,
                role: 'guest',
                blockedByStudentManagement: true,
            });
        }, 'domainCode');
        await oplog.log(this, 'manage.removeStudentDomain', { uid, domainId: targetDomain.id });
        const stillManaged = await getManagedStudent(uid, managedDomains);
        this.response.body = { saved: true, uid };
        this.response.redirect = this.url('manage_user_management', {
            query: { ...(stillManaged ? { uid } : {}), saved: 1, sort, order },
        });
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    async postResetPassword(
        domainId: string, uid: number, password: string, verifyPassword: string, sort: ManagedStudentSort = 'submit',
        order: ManagedStudentSortDirection = 'desc',
    ) {
        if (password !== verifyPassword) throw new VerifyPasswordError();
        const target = await getManagedStudent(uid, await getManagedDomains());
        if (!target) throw new UserNotFoundError(uid);
        checkPasswordResetTarget(target);
        await user.setPassword(uid, password);
        await token.delByUid(uid);
        this.response.body = { saved: true, uid };
        this.response.redirect = this.url('manage_user_management', { query: { uid, saved: 1, sort, order } });
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('uname', Types.Username)
    @param('mail', Types.Email, true)
    @param('displayName', Types.String)
    @param('school', Types.String, true)
    @param('studentId', Types.String, true)
    @param('defaultDomain', Types.String, true)
    @param('cppEditorMode', Types.Range(CPP_EDITOR_MODES))
    @param('sort', Types.Range(MANAGED_STUDENT_SORTS), true)
    @param('order', Types.Range(MANAGED_STUDENT_SORT_DIRECTIONS), true)
    @param('studentLevel', Types.Range(STUDENT_LEVELS.map((level) => level.value)), true)
    @param('submissionLanguagePolicy', Types.String, true)
    async postEditStudent(
        domainId: string, uid: number, uname: string, mail: string | undefined,
        displayName: string, school = '', studentId = '', defaultDomain = '', cppEditorMode: CppEditorMode = 'proficient',
        sort: ManagedStudentSort = 'submit', order: ManagedStudentSortDirection = 'desc', studentLevel?: number,
        submissionLanguagePolicy?: string,
    ) {
        const target = await getManagedStudent(uid, await getManagedDomains());
        if (!target) throw new UserNotFoundError(uid);
        const normalizedDisplayName = normalizeManagedStudentText(displayName, 'displayName');
        if (!normalizedDisplayName) throw new ValidationError('displayName');
        const normalizedSchool = normalizeManagedStudentText(school, 'school');
        const normalizedStudentId = normalizeManagedStudentText(studentId, 'studentId');
        const effectiveMail = mail?.trim() || target.mail;
        const requestedDefaultDomain = normalizeManagedStudentText(defaultDomain, 'defaultDomain');
        const renaming = uname !== target.uname;
        if (renaming) {
            checkStudentUsernameRequest(this);
            if (!await this.canRenameUsername(uid)) throw new AccessDeniedError();
        }
        // Validate before the membership lock or any account mutation. Recheck
        // membership under that lock in case a classroom was removed meanwhile.
        const languagePolicy = submissionLanguagePolicy === undefined ? undefined : parseStudentSubmissionLanguagePolicy(
            submissionLanguagePolicy, (await getManagedStudentDomains(uid, await getManagedDomains())).domains.map((item) => item.id), setting.langs,
        );
        const savedUsername = await withDomainMembershipRemoval([uid], [], async () => {
            const domainState = await getManagedStudentDomains(uid, await getManagedDomains());
            if (languagePolicy) parseStudentSubmissionLanguagePolicy(languagePolicy, domainState.domains.map((item) => item.id), setting.langs);
            let savedLanguagePolicy = languagePolicy;
            if (languagePolicy?.mode === 'per-domain') {
                // A learner may rejoin a classroom later. Keep its server-side
                // rule while replacing only the currently editable classrooms.
                const current = await user.coll.findOne({ _id: uid }, { projection: { submissionLanguagePolicy: 1 } });
                const previous = current?.submissionLanguagePolicy;
                const editableDomains = new Set(domainState.domains.map((item) => item.id));
                const retainedRules = previous?.version === 1 && previous.mode === 'per-domain' && Array.isArray(previous.domains)
                    ? previous.domains.filter((item) => item && typeof item.domainId === 'string' && !editableDomains.has(item.domainId)) : [];
                savedLanguagePolicy = { ...languagePolicy, domains: [...languagePolicy.domains, ...retainedRules] };
            }
            const selectedDefaultDomain = domainState.domains.find(
                (item) => item.id.toLowerCase() === (requestedDefaultDomain || domainState.selectedDefaultDomain).toLowerCase(),
            )?.id;
            if (!selectedDefaultDomain) throw new ValidationError('defaultDomain');
            const sameMailUser = effectiveMail === target.mail ? null : await user.getByEmail(domainId, effectiveMail);
            if (sameMailUser && sameMailUser._id !== uid) throw new UserAlreadyExistError(effectiveMail);
            const fields = {
                mail: effectiveMail,
                mailLower: handleMailLower(effectiveMail),
                school: normalizedSchool,
                studentId: normalizedStudentId,
                defaultDomain: selectedDefaultDomain,
                cppEditorMode,
                studentLevel: studentLevel ?? target.studentLevel,
                ...(savedLanguagePolicy ? { submissionLanguagePolicy: savedLanguagePolicy } : {}),
            };
            let updated;
            if (renaming) {
                if (!await this.canRenameUsername(uid)) throw new AccessDeniedError();
                const current = await user.coll.findOne({ _id: uid }, { projection: { uname: 1 } });
                if (!current) throw new UserNotFoundError(uid);
                updated = await user.renameStudent(uid, uname, fields);
                if (current.uname !== uname) await oplog.log(this, 'student.renameUsername', {
                    workspaceId: workspace.LEGACY_WORKSPACE_ID, uid, previousUname: current.uname, uname,
                });
            } else {
                updated = await user.setById(uid, fields);
                if (!updated) throw new UserNotFoundError(uid);
            }
            await domain.updateUserInDomain(selectedDefaultDomain, uid, {
                $set: { displayName: normalizedDisplayName },
            });
            return updated.uname;
        }, 'defaultDomain');
        this.response.body = { saved: true, uid, uname: savedUsername };
        this.response.redirect = this.url('manage_user_management', { query: { uid, saved: 1, sort, order } });
    }
}

class SystemDailyQuizPreviewFileHandler extends SystemHandler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_ALL);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    @requireSudo
    @param('uid', Types.PositiveInt)
    @param('day', Types.String)
    @param('sourceDomain', Types.String)
    @param('sourceId', Types.PositiveInt)
    @param('questionId', Types.PositiveInt)
    @param('filename', Types.Filename)
    async get(domainId: string, uid: number, day: string, sourceDomain: string, sourceId: number, questionId: number, filename: string) {
        const student = (await getManagedDailyQuizRoster(await getManagedDomains(), uid))[0];
        if (!student) throw new UserNotFoundError(uid);
        const target = await dailyQuiz.getAdminUpcomingFile(uid, day, sourceDomain, sourceId, questionId, filename);
        const meta = await storage.getMeta(target);
        const inline = /\.(?:png|jpe?g|gif|webp|avif)$/i.test(filename);
        const source = { path: target, meta,
            ...(inline ? {} : { contentDisposition: `attachment; filename="${encodeURIComponent(filename)}"` }) };
        if (meta && (inline || isMediaCacheRequest(this) || this.request.query?.__media_version)
            && tryRedirectAsset(this, source)) return;
        this.response.body = await storage.get(target, undefined, meta);
        this.response.type = lookup(filename) || 'application/octet-stream';
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        if (!inline) this.response.disposition = source.contentDisposition;
        if (meta) setMediaCacheHeaders(this, source);
    }
}

class SystemDailyQuizFileHandler extends SystemHandler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_ALL);
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('day', Types.String)
    @param('questionId', Types.PositiveInt)
    @param('filename', Types.Filename)
    async get(domainId: string, uid: number, day: string, questionId: number, filename: string) {
        day = validateDailyQuizDay(day);
        const student = (await getManagedDailyQuizRoster(await getManagedDomains(), uid))[0];
        if (!student) throw new UserNotFoundError(uid);
        const target = await dailyQuiz.getAdminLearningFile(uid, day, questionId, filename, student.eligibleDomainIds);
        const meta = await storage.getMeta(target);
        const inline = /\.(?:png|jpe?g|gif|webp|avif)$/i.test(filename);
        const source = { path: target, meta,
            ...(inline ? {} : { contentDisposition: `attachment; filename="${encodeURIComponent(filename)}"` }) };
        if (meta && (inline || isMediaCacheRequest(this) || this.request.query?.__media_version)
            && tryRedirectAsset(this, source)) return;
        this.response.body = await storage.get(target, undefined, meta);
        this.response.type = lookup(filename) || 'application/octet-stream';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        if (!inline) this.response.disposition = source.contentDisposition;
        if (meta) setMediaCacheHeaders(this, source);
    }
}

class SystemLotteryHandler extends Handler {
    private domainScoped = false;

    async prepare() {
        this.domainScoped = this.request.path.startsWith('/domain/lottery');
        if (this.domainScoped) {
            this.checkPerm(PERM.PERM_EDIT_DOMAIN);
            if (!this.domain.workspaceId || workspace.resolveDomainWorkspaceId(this.domain) === workspace.LEGACY_WORKSPACE_ID) {
                throw new ValidationError('domainId');
            }
            return;
        }
        const legacyWorkspace = await workspace.getLegacyWorkspace();
        if (legacyWorkspace.ownerUid !== this.user._id) throw new PermissionError(PRIV.PRIV_ALL);
    }

    private get routeName() {
        return this.domainScoped ? 'domain_lottery' : 'manage_lottery';
    }

    private redirect(query: Record<string, any>) {
        this.response.redirect = this.url(this.routeName, { query });
    }

    private async getScopeDomainIds() {
        if (this.domainScoped) return [this.domain._id];
        return (await workspace.getDomains(workspace.LEGACY_WORKSPACE_ID)).map((item) => item._id);
    }

    private async getScopeStudentUids() {
        const domainIds = await this.getScopeDomainIds();
        const uids = domainIds.length
            ? await domain.collUser.distinct('uid', { domainId: { $in: domainIds }, uid: { $gt: 1 }, join: true })
            : [];
        const excluded = this.domainScoped ? new Set<number>() : await workspace.getExcludedLegacyUids();
        const memberUids = this.domainScoped && this.domain.workspaceId
            ? new Set((await workspace.getMembers(this.domain.workspaceId)).map((item) => item.uid))
            : new Set<number>();
        if (!uids.length) return [];
        const accounts = await user.coll.find({ _id: { $in: uids } })
            .project<Pick<HydroUser, '_id' | 'priv'>>({ _id: 1, priv: 1 })
            .toArray();
        return accounts.filter((item) => isManagedStudent(item)
            && !excluded.has(item._id)
            && !memberUids.has(item._id)).map((item) => item._id);
    }

    private async getScopedTarget(domainId: string, q: string) {
        const target = await getManageTargetUser(domainId, q);
        if (!target) return null;
        const allowedUids = await this.getScopeStudentUids();
        return allowedUids.includes(target._id) ? target : null;
    }

    @requireSudo
    @param('q', Types.Content, true)
    @param('rankBy', Types.Range(LOTTERY_POINT_RANK_TYPES), true)
    @param('saved', Types.Int, true)
    @param('added', Types.Int, true)
    @param('adjusted', Types.Int, true)
    @param('edited', Types.Int, true)
    @param('deleted', Types.Int, true)
    @param('cleared', Types.Int, true)
    async get(
        domainId: string, q = '', rankBy: typeof LOTTERY_POINT_RANK_TYPES[number] = 'total',
        saved = 0, added = 0, adjusted = 0, edited = 0, deleted = 0, cleared = 0,
    ) {
        const config = getPointLotteryConfig(this.domainScoped ? this.domain : null);
        const target = q.trim() ? await this.getScopedTarget(domainId, q) : null;
        const targetPointState = target ? await ensureGlobalPointLotteryState(target._id) : null;
        const scopeStudentUids = await this.getScopeStudentUids();
        const pointRankField = rankBy === 'current' ? '$currentPoints' : '$totalPoints';
        const pointRankDocs = await pointLotteryUserColl.aggregate([
            {
                $match: {
                    _id: { $in: scopeStudentUids },
                    $or: [
                        { [POINT_LOTTERY_POINTS_FIELD]: { $gt: 0 } },
                        { [POINT_LOTTERY_TOTAL_POINTS_FIELD]: { $gt: 0 } },
                    ],
                },
            },
            {
                $project: {
                    uid: '$_id',
                    currentPoints: { $ifNull: [`$${POINT_LOTTERY_POINTS_FIELD}`, 0] },
                    totalPoints: {
                        $ifNull: [
                            `$${POINT_LOTTERY_TOTAL_POINTS_FIELD}`,
                            { $ifNull: [`$${POINT_LOTTERY_POINTS_FIELD}`, 0] },
                        ],
                    },
                },
            },
            { $addFields: { rankPoints: pointRankField } },
            { $match: { rankPoints: { $gt: 0 } } },
            { $sort: { rankPoints: -1, uid: 1 } },
            { $limit: 30 },
        ]).toArray();
        const pointRankUids = pointRankDocs.map((row: any) => row.uid);
        const pointRankUdict = pointRankUids.length ? await user.getListForRender(domainId, pointRankUids, false) : {};
        const pointRankRows = pointRankDocs.map((row: any, index: number) => ({
            rank: index + 1,
            uid: row.uid,
            udoc: pointRankUdict[row.uid] || { _id: row.uid, uname: `${row.uid}` },
            currentPoints: Math.max(0, Math.floor(+row.currentPoints || 0)),
            totalPoints: Math.max(0, Math.floor(+row.totalPoints || 0)),
            rankPoints: Math.max(0, Math.floor(+row.rankPoints || 0)),
        }));
        const scopeDomainIds = await this.getScopeDomainIds();
        const logs = await this.ctx.db.collection('lottery.draw')
            .find({ domainId: { $in: scopeDomainIds }, deleted: { $ne: true } })
            .sort({ createdAt: -1, _id: -1 })
            .limit(20)
            .toArray();
        const lotteryBadges = await getPointLotteryBadges(
            this.ctx,
            this.domainScoped ? this.domain : null,
        );
        const logUids = Array.from(new Set(logs.map((log) => log.uid).filter((uid) => typeof uid === 'number')));
        const logUdict = logUids.length ? await user.getListForRender(domainId, logUids, false) : {};
        const logRows = logs.map((log) => ({
            ...log,
            drawId: log._id?.toHexString?.() || `${log._id}`,
            udoc: logUdict[log.uid] || { _id: log.uid, uname: `${log.uid}` },
        }));
        this.response.template = 'manage_lottery.html';
        this.response.body = {
            config,
            configKey: POINT_LOTTERY_CONFIG_KEY,
            lotteryRoute: this.routeName,
            domainScoped: this.domainScoped,
            lotteryBaseTemplate: this.domainScoped ? 'domain_base.html' : 'manage_base.html',
            lotteryScopeTitle: this.domainScoped ? `${this.domain.name} · 域内学员` : '唐老师 · 所有域学员',
            lotteryScopeNote: this.domainScoped
                ? '奖品、中奖记录和学员积分操作仅作用于当前域。'
                : '这是唐老师专属的全域抽奖，可管理唐老师工作区内所有域的学员。',
            prizeSlots: (config.prizes.length ? config.prizes : [{
                name: '',
                image: '',
                probability: '',
                pointDelta: 0,
                repeatable: true,
                broadcast: true,
                kind: 'normal' as const,
            }]),
            lotteryBadges,
            lotteryBadgeDurationLimit: POINT_LOTTERY_BADGE_MAX_DURATION_HOURS,
            q,
            rankBy,
            target,
            canAddTarget: target ? !isPasswordResetProtectedTarget(target) : false,
            canEditDrawPrize: !this.domainScoped && config.prizes.some((prize) => prize.kind === 'normal'),
            targetPoints: Math.max(0, Math.floor(+targetPointState?.[POINT_LOTTERY_POINTS_FIELD] || 0)),
            targetTotalPoints: Math.max(0, Math.floor(+(
                targetPointState?.[POINT_LOTTERY_TOTAL_POINTS_FIELD] ?? targetPointState?.[POINT_LOTTERY_POINTS_FIELD]
            ) || 0)),
            saved,
            added,
            adjusted,
            edited,
            deleted,
            cleared,
            logRows,
            pointRankRows,
        };
    }

    @requireSudo
    async postSaveConfig() {
        const args = { ...this.args };
        for (const [key, value] of Object.entries(args)) {
            const index = /^prize(\d+)Kind$/.exec(key)?.[1];
            if (index === undefined) continue;
            if (value === 'badge_choice' && +args[`prize${index}Probability`] > 0) {
                const durationField = `prize${index}BadgeDurationHours`;
                const rawHours = args[durationField];
                const hours = Number(rawHours);
                if (`${rawHours ?? ''}`.trim() === '' || !Number.isSafeInteger(hours) || hours < 0 || hours > POINT_LOTTERY_BADGE_MAX_DURATION_HOURS) {
                    throw new ValidationError(durationField, null, '请输入范围内的整数小时，0 为永久。');
                }
                const exclusionsField = `prize${index}BadgeChoiceExcludedIds`;
                let exclusions: unknown = [];
                try {
                    if (args[exclusionsField]) exclusions = JSON.parse(args[exclusionsField]);
                } catch {
                    throw new ValidationError(exclusionsField);
                }
                if (!Array.isArray(exclusions) || exclusions.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
                    throw new ValidationError(exclusionsField);
                }
            }
            if (value !== 'badge') continue;
            const badgeId = Math.floor(+args[`prize${index}BadgeId`]);
            if (!Number.isSafeInteger(badgeId) || badgeId <= 0) {
                throw new ValidationError(`prize${index}BadgeId`);
            }
            if (args[`prize${index}BadgeRepeatEffect`] === 'upgrade') {
                const upgradeBadgeIds = getPointLotteryBadgeUpgradeBadgeIdsFromForm(args, +index)
                    .map((upgradeId) => `${upgradeId ?? ''}`.trim())
                    .filter(Boolean)
                    .map((upgradeId) => Math.floor(+upgradeId));
                if (!upgradeBadgeIds.length || upgradeBadgeIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
                    throw new ValidationError(`prize${index}BadgeUpgradeBadgeId`);
                }
            }
        }
        const scope = this.domainScoped ? this.domain : null;
        await applyLotteryPrizeImageUploads(this, args);
        const config = buildPointLotteryConfigFromForm(args);
        const choices = config.prizes.filter((prize) => prize.kind === 'badge_choice');
        const lotteryBadges = await getPointLotteryBadges(this.ctx, scope);
        const knownBadgeIds = new Set(lotteryBadges.map((badge) => badge._id));
        const selectableBadges = lotteryBadges.filter((badge) => !badge.automaticBadge);
        for (const prize of choices) {
            const excluded = new Set(prize.badgeChoiceExcludedIds);
            if ([...excluded].some((id) => !knownBadgeIds.has(id))) {
                throw new ValidationError('badgeChoiceExcludedIds', null, '请从当前管理范围内选择要排除的勋章。');
            }
            if (!selectableBadges.some((badge) => !excluded.has(badge._id))) {
                throw new ValidationError('badgeChoiceExcludedIds', null, '自选勋章奖品至少要保留一枚可选勋章。');
            }
        }
        if (!bindPointLotteryBadgePrizes(config, lotteryBadges)) throw new ValidationError('prizeBadgeId');
        if (this.domainScoped) await domain.edit(this.domain._id, { pointLottery: config });
        else await system.set(POINT_LOTTERY_CONFIG_KEY, config);
        this.redirect({ saved: 1 });
    }

    @requireSudo
    @param('q', Types.Content)
    @param('points', Types.Int)
    async postAddPoints(domainId: string, q: string, points: number) {
        if (points <= 0) throw new ValidationError('points');
        const target = await this.getScopedTarget(domainId, q);
        if (!target) throw new UserNotFoundError(q);
        if (isPasswordResetProtectedTarget(target)) throw new CannotEditSuperAdminError();
        const pointState = await ensureGlobalPointLotteryState(target._id);
        const initialTotalPoints = pointState && pointState[POINT_LOTTERY_TOTAL_POINTS_FIELD] === undefined
            ? Math.max(0, Math.floor(+pointState[POINT_LOTTERY_POINTS_FIELD] || 0))
            : null;
        const update: any = {
            $inc: { [POINT_LOTTERY_POINTS_FIELD]: points },
        };
        if (initialTotalPoints === null) update.$inc[POINT_LOTTERY_TOTAL_POINTS_FIELD] = points;
        else update.$set = { [POINT_LOTTERY_TOTAL_POINTS_FIELD]: initialTotalPoints + points };
        await pointLotteryUserColl.updateOne({ _id: target._id }, update);
        this.redirect({ q, added: points });
    }

    @requireSudo
    @param('q', Types.Content)
    @param('points', Types.Int)
    @param('scope', Types.Range(['current', 'total']))
    async postDeductPoints(domainId: string, q: string, points: number, scope: 'current' | 'total') {
        if (points <= 0) throw new ValidationError('points');
        const target = await this.getScopedTarget(domainId, q);
        if (!target) throw new UserNotFoundError(q);
        if (isPasswordResetProtectedTarget(target)) throw new CannotEditSuperAdminError();
        const field = scope === 'current' ? POINT_LOTTERY_POINTS_FIELD : POINT_LOTTERY_TOTAL_POINTS_FIELD;
        const pointState = await ensureGlobalPointLotteryState(target._id);
        const fallback = scope === 'total' ? pointState?.[POINT_LOTTERY_POINTS_FIELD] : 0;
        const current = Math.max(0, Math.floor(+(pointState?.[field] ?? fallback) || 0));
        await pointLotteryUserColl.updateOne({ _id: target._id }, {
            $set: { [field]: Math.max(0, current - points) },
        });
        this.redirect({ q, adjusted: points });
    }

    @requireSudo
    @param('drawId', Types.ObjectId)
    @param('prizeIndex', Types.UnsignedInt)
    async postEditDrawPrize(domainId: string, drawId: ObjectId, prizeIndex: number) {
        // Historical prize correction is deliberately reserved for Tang's shared
        // legacy workspace. Domain teachers can only manage records from their own
        // isolated lottery and cannot rewrite Tang's cross-domain announcements.
        if (this.domainScoped) throw new PermissionError(PRIV.PRIV_ALL);
        const config = getPointLotteryConfig(null);
        const prize = config.prizes[prizeIndex];
        if (!prize) throw new ValidationError('prizeIndex');
        // Editing a historical draw cannot safely manufacture or revoke a
        // badge entitlement, so those prizes are intentionally immutable.
        if (prize.kind !== 'normal') throw new ValidationError('prizeIndex');

        const scopeDomainIds = await this.getScopeDomainIds();
        const drawColl = this.ctx.db.collection<any>('lottery.draw');
        const draw: any = await drawColl.findOne({
            _id: drawId,
            domainId: { $in: scopeDomainIds },
            deleted: { $ne: true },
        });
        if (!draw) throw new ValidationError('drawId');
        if (draw.prize?.kind === 'badge' || draw.prize?.kind === 'badge_choice') throw new ValidationError('drawId');
        const scopeStudentUids = await this.getScopeStudentUids();
        if (!scopeStudentUids.includes(draw.uid)) throw new UserNotFoundError(draw.uid);

        const oldPointDelta = Math.max(0, Math.floor(+(draw.pointDelta ?? draw.prize?.pointDelta) || 0));
        const pointDifference = prize.pointDelta - oldPointDelta;
        const editedAt = new Date();

        if (pointDifference) {
            const pointState = await ensureGlobalPointLotteryState(draw.uid);
            const currentPoints = Math.max(0, Math.floor(+pointState?.[POINT_LOTTERY_POINTS_FIELD] || 0));
            const totalPoints = Math.max(0, Math.floor(+(
                pointState?.[POINT_LOTTERY_TOTAL_POINTS_FIELD] ?? currentPoints
            ) || 0));
            await pointLotteryUserColl.updateOne({ _id: draw.uid }, {
                $set: {
                    [POINT_LOTTERY_POINTS_FIELD]: Math.max(0, currentPoints + pointDifference),
                    [POINT_LOTTERY_TOTAL_POINTS_FIELD]: Math.max(0, totalPoints + pointDifference),
                },
            });

            // Draw rows store the balance immediately after each draw. Keep the
            // corrected row and every later snapshot for this student consistent.
            const affectedDraws = await drawColl.find({
                domainId: { $in: scopeDomainIds },
                uid: draw.uid,
                deleted: { $ne: true },
                $or: [
                    { createdAt: { $gt: draw.createdAt } },
                    { createdAt: draw.createdAt, _id: { $gte: draw._id } },
                ],
            }).project({ _id: 1, points: 1, totalPoints: 1 }).toArray();
            if (affectedDraws.length) {
                await drawColl.bulkWrite(affectedDraws.map((item: any) => ({
                    updateOne: {
                        filter: { _id: item._id },
                        update: {
                            $set: {
                                points: Math.max(0, Math.floor(+item.points || 0) + pointDifference),
                                totalPoints: Math.max(0, Math.floor(+item.totalPoints || 0) + pointDifference),
                            },
                        },
                    },
                })));
            }
        }

        await drawColl.updateOne({ _id: drawId, deleted: { $ne: true } }, {
            $set: {
                prize: publicPointLotteryPrize(prize),
                pointDelta: prize.pointDelta,
                editedAt,
                editedBy: this.user._id,
            },
            $push: {
                prizeEditHistory: {
                    $each: [{
                        prize: draw.prize,
                        pointDelta: oldPointDelta,
                        editedAt,
                        editedBy: this.user._id,
                    }],
                    $slice: -20,
                },
            },
        } as any);
        this.redirect({ edited: 1 });
    }

    @requireSudo
    @param('drawId', Types.ObjectId)
    async postDeleteDraw(domainId: string, drawId: ObjectId) {
        const scopeDomainIds = await this.getScopeDomainIds();
        const result = await this.ctx.db.collection('lottery.draw').updateOne(
            { _id: drawId, domainId: { $in: scopeDomainIds }, 'prize.kind': { $ne: 'badge_choice' } },
            { $set: { deleted: true, deletedAt: new Date(), deletedBy: this.user._id } },
        );
        if (!result.matchedCount) throw new ValidationError('drawId');
        this.redirect({ deleted: 1 });
    }

    @requireSudo
    async postClearDraws() {
        const scopeDomainIds = await this.getScopeDomainIds();
        await this.ctx.db.collection('lottery.draw').deleteMany({
            domainId: { $in: scopeDomainIds },
            'prize.kind': { $ne: 'badge_choice' },
        });
        this.redirect({ cleared: 1 });
    }
}

class SystemUserPrivHandler extends SystemHandler {
    @requireSudo
    @param('extraIgnore', Types.NumericArray, true)
    async get({ }, extraIgnore: number[] = []) {
        const defaultPriv = system.get('default.priv');
        const udocs = await user.getMulti({
            _id: { $gte: -1000, $ne: 1 }, priv: { $nin: [0, defaultPriv, ...extraIgnore] },
        }).limit(1000).sort({ _id: 1 }).toArray();
        const banudocs = await user.getMulti({ _id: { $gte: -1000, $ne: 1 }, priv: 0 }).limit(1000).sort({ _id: 1 }).toArray();
        this.response.body = {
            udocs: [...udocs, ...banudocs],
            defaultPriv,
            Priv,
        };
        this.response.pjax = 'partials/manage_user_priv.html';
        this.response.template = 'manage_user_priv.html';
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('priv', Types.UnsignedInt)
    @param('system', Types.Boolean)
    async post(domainId: string, uid: number, priv: number, editSystem: boolean) {
        if (!editSystem) {
            const udoc = await user.getById(domainId, uid);
            if (!udoc) throw new UserNotFoundError(uid);
            if (udoc.priv === -1 || priv === -1 || priv === allPriv) throw new CannotEditSuperAdminError();
            await user.setPriv(uid, priv);
        } else {
            const defaultPriv = system.get('default.priv');
            await user.coll.updateMany({ priv: defaultPriv }, { $set: { priv } });
            await system.set('default.priv', priv);
            this.ctx.broadcast('user/delcache', true);
        }
        this.back();
    }
}

export const inject = ['setting', 'check'];
export async function apply(ctx) {
    ctx.Route('manage', '/manage', SystemMainHandler);
    ctx.Route('manage_dashboard', '/manage/dashboard', SystemDashboardHandler);
    ctx.Route('manage_training_dashboard', '/manage/training-dashboard', SystemTrainingDashboardHandler);
    ctx.injectUI('ControlPanel', 'manage_training_dashboard', { before: 'manage_script' });
    ctx.injectUI('DomainManage', 'manage_training_dashboard', { family: 'Properties', icon: 'chart', before: 'domain_edit' },
        (handler) => !isScratchDomain(handler.domain) && handler.user.hasPerm(PERM.PERM_EDIT_DOMAIN));
    ctx.Route('manage_daily_quiz', '/manage/daily-quiz', SystemDailyQuizDashboardHandler);
    ctx.Route('manage_daily_quiz_student', '/manage/daily-quiz/student/:uid', SystemDailyQuizStudentHandler);
    ctx.Route('manage_daily_quiz_preview_file', '/manage/daily-quiz/student/:uid/upcoming/:day/:sourceDomain/:sourceId/file/:questionId/:filename', SystemDailyQuizPreviewFileHandler);
    ctx.injectUI('ControlPanel', 'manage_daily_quiz', { before: 'manage_script', icon: 'check' }, PRIV.PRIV_ALL);
    ctx.Route('manage_script', '/manage/script', SystemScriptHandler);
    ctx.Route('manage_setting', '/manage/setting', SystemSettingHandler);
    ctx.Route('manage_config', '/manage/config', SystemConfigHandler);
    ctx.Route('manage_user_management', '/manage/users', SystemUserManagementHandler);
    ctx.Route('manage_daily_quiz_file', '/manage/users/daily-quiz/:uid/:day/file/:questionId/:filename', SystemDailyQuizFileHandler);
    ctx.injectUI('ControlPanel', 'manage_user_management', { before: 'manage_user_priv', icon: 'user' }, PRIV.PRIV_ALL);
    ctx.Route('manage_user_import', '/manage/userimport', SystemUserImportHandler);
    ctx.Route('manage_user_priv', '/manage/userpriv', SystemUserPrivHandler);
    ctx.Route('manage_lottery', '/manage/lottery', SystemLotteryHandler);
    ctx.injectUI(
        'ControlPanel', 'manage_lottery', { icon: 'gift' }, PRIV.PRIV_ALL,
        (handler) => workspace.isLegacyOwner(handler.user._id),
    );
    ctx.Route('domain_lottery', '/domain/lottery', SystemLotteryHandler);
    ctx.injectUI(
        'DomainManage', 'domain_lottery',
        { family: 'Properties', icon: 'gift', before: 'domain_edit' },
        PERM.PERM_EDIT_DOMAIN,
        (handler) => !!handler.domain?.workspaceId
            && workspace.resolveDomainWorkspaceId(handler.domain) !== workspace.LEGACY_WORKSPACE_ID,
    );
    ctx.Connection('manage_check', '/manage/check-conn', SystemCheckConnHandler);
}
