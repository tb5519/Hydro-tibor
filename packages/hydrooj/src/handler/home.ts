import { readFile } from 'fs/promises';
import path from 'path';
import { generateRegistrationOptions, verifyRegistrationResponse } from '@simplewebauthn/server';
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';
import yaml from 'js-yaml';
import { pick } from 'lodash';
import { lookup } from 'mime-types';
import { Binary, ObjectId } from 'mongodb';
import { UAParser } from 'ua-parser-js';
import { Time } from '@hydrooj/utils';
import { Context } from '../context';
import {
    AuthOperationError, BadRequestError, BlacklistedError, DomainAlreadyExistsError, InvalidTokenError,
    NotFoundError, PermissionError, UserAlreadyExistError,
    UserNotFoundError, ValidationError, VerifyPasswordError,
} from '../error';
import { CppEditorMode, DomainDoc, Setting } from '../interface';
import { tryRedirectAsset } from '../lib/asset_delivery';
import { teacherManagedDomains } from '../lib/teacher_domains';
import { setMediaCacheHeaders } from '../lib/media_cache';
import avatar, { validate } from '../lib/avatar';
import { isBackgroundVideoPath, redirectBackgroundVideo } from '../lib/background_video';
import { getBadgeHonorWall } from '../lib/badge_honor_wall';
import { isPublicHomePosterPath } from '../lib/decorative_image_access';
import { DOMAIN_AVATAR_MAX_SIZE, normalizeDomainAvatar } from '../lib/domain_avatar';
import { withDomainMembershipRemoval } from '../lib/domain_membership';
import { getDomainRankingMode } from '../lib/domain_ranking';
import { DOMAIN_TYPES, DomainType, isScratchDomain } from '../lib/domain_type';
import { getHomePosterConfig } from '../lib/home_poster';
import { getImageWarmupPage } from '../lib/image_prewarm';
import { getBackgroundVideoWarmup } from '../lib/background_video_prewarm';
import * as mail from '../lib/mail';
import { getPersonalAcGrowth, invalidatePersonalAcGrowth } from '../lib/personal_ac_growth';
import { getPersonalTrainingGrowth } from '../lib/personal_training_growth';
import { getProfileAcDifficulty } from '../lib/profile_ac_difficulty';
import { getProfileStatistics } from '../lib/profile_statistics';
import { getLatestVisiblePinnedContest } from '../lib/pinned_contest';
import {
    canReceivePointLotteryBadge, claimPointLotteryBadgeChoice,
    ensureGlobalPointLotteryState, expireDuePointLotteryBadgeGrants, expirePointLotteryBadgeGrant,
    getPendingPointLotteryBadgeChoices, getPointLotteryBadgeChoiceOptions, getPointLotteryPrizePool,
    getPointLotteryBadgeScopeQuery, getPointLotteryBadgeStyles, getPointLotteryBadgeValidities,
    getPointLotteryConfig, getPointLotteryPrizesAfterWin, getPointLotteryRecentBadgeValidities,
    getPointLotteryScopeDomainIds, getPointLotteryStoragePrefix,
    grantPointLotteryBadge, pickPointLotteryPrize, POINT_LOTTERY_BADGE_EXPIRY_SWEEP_TASK,
    POINT_LOTTERY_BADGE_EXPIRY_TASK, POINT_LOTTERY_POINTS_FIELD, POINT_LOTTERY_TOTAL_POINTS_FIELD,
    pointLotteryPrizeKey, pointLotteryUserColl, publicPointLotteryBadgeAwardPrize,
    publicPointLotteryPrize, publicPointLotteryPrizes,
} from '../lib/point_lottery';
import { getSharedRankingSnapshot, SharedRankingRow } from '../lib/shared_ranking';
import { verifyTFA } from '../lib/verifyTFA';
import BlackListModel from '../model/blacklist';
import { PERM, PRIV, STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import * as discussion from '../model/discussion';
import * as document from '../model/document';
import domain from '../model/domain';
import message from '../model/message';
import ProblemModel from '../model/problem';
import ScheduleModel from '../model/schedule';
import * as setting from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import token from '../model/token';
import * as training from '../model/training';
import user from '../model/user';
import workspace from '../model/workspace';
import { getBadgeIconUrl } from '../lib/badge_image';
import {
    Handler, param, query, requireSudo, Types,
} from '../service/server';
import { camelCase, md5 } from '../utils';

function homeworkVisibilityQuery(uid: number, groups: string[]) {
    return {
        $or: [
            { maintainer: uid },
            { owner: uid },
            { assignedUsers: uid },
            { assign: { $in: groups } },
            {
                $and: [
                    { $or: [{ assign: { $exists: false } }, { assign: { $size: 0 } }] },
                    { $or: [{ assignedUsers: { $exists: false } }, { assignedUsers: { $size: 0 } }] },
                ],
            },
        ],
    };
}

function normalizeBadgeColor(color: string, fallback: string) {
    const value = `${color || fallback}`;
    return value.startsWith('#') ? value : `#${value}`;
}

async function attachOwnedBadges(ctx: Context, udocs: any[], currentDomainId: string, badgeDomainId?: string) {
    const uids = Array.from(new Set(udocs.filter(Boolean).map((udoc) => udoc._id).filter((uid) => typeof uid === 'number')));
    for (const udoc of udocs) {
        if (udoc) udoc.ownedBadges = [];
    }
    if (!uids.length) return;
    const selectedScopes = await ctx.db.collection('user').find({ _id: { $in: uids } })
        .project({ _id: 1, badgeDomainId: 1 }).toArray();
    const selectedScopeMap = new Map(selectedScopes.map((item: any) => [item._id, item.badgeDomainId]));
    for (const udoc of udocs) {
        const selectedScope = selectedScopeMap.get(udoc?._id);
        if (udoc && (badgeDomainId ? selectedScope !== badgeDomainId : !!selectedScope)) {
            delete udoc.badge;
            delete udoc.badgeId;
        }
    }
    const badgeScope = badgeDomainId ? { domainId: badgeDomainId } : { domainId: { $exists: false } };
    const userBadges = await ctx.db.collection('userBadge').find({ owner: { $in: uids }, ...badgeScope })
        .sort({ badgeId: 1 }).toArray();
    const badgeIds = Array.from(new Set(userBadges.map((doc: any) => doc.badgeId).filter((badgeId) => typeof badgeId === 'number')));
    if (!badgeIds.length) return;
    const badges = await ctx.db.collection('badge').find({ _id: { $in: badgeIds }, ...badgeScope }).toArray();
    const badgeMap = new Map(badges.map((badge: any) => [badge._id, badge]));
    const ownedBadges: Record<number, any[]> = {};
    for (const doc of userBadges as any[]) {
        const badge = badgeMap.get(doc.badgeId) as any;
        if (!badge) continue;
        ownedBadges[doc.owner] ||= [];
        ownedBadges[doc.owner].push({
            id: badge._id,
            iconUrl: getBadgeIconUrl(currentDomainId, badge),
            displayName: badge.short || `${badge._id}`,
            backgroundColor: normalizeBadgeColor(badge.backgroundColor, 'e5edf5'),
            fontColor: normalizeBadgeColor(badge.fontColor, '1f2937'),
            tooltip: badge.title || badge.short || `${badge._id}`,
            href: `/d/${encodeURIComponent(currentDomainId)}/badge/${badge._id}`,
        });
    }
    for (const udoc of udocs) {
        if (udoc) udoc.ownedBadges = ownedBadges[udoc._id] || [];
    }
}

function isVisiblePointLotteryWin(prize: any) {
    const name = `${prize?.name || ''}`.trim();
    return !!name && !['未中奖', '谢谢参与', '再接再厉', '空奖'].includes(name);
}

export class BadgeHonorWallHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.body = await getBadgeHonorWall(this.ctx, this.domain);
    }
}

export class HomeHandler extends Handler {
    uids = new Set<number>();
    rankingRows = new Map<number, SharedRankingRow>();

    collectUser(uids: number[]) {
        for (const uid of uids) this.uids.add(uid);
    }

    async getHomework(domainId: string, limit = 5) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_HOMEWORK)) return [[], {}];
        const groups = (await user.listGroup(domainId, this.user.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK) ? undefined : this.user._id))
            .map((i) => i.name);
        const tdocs = await contest.getMulti(domainId, {
            rule: 'homework',
            ...this.user.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK)
                ? {}
                : homeworkVisibilityQuery(this.user._id, groups),
        }).sort({
            penaltySince: -1, endAt: -1, beginAt: -1, _id: -1,
        }).limit(limit).toArray();
        const tsdict = await contest.getListStatus(
            domainId, this.user._id, tdocs.map((tdoc) => tdoc.docId),
        );
        return [tdocs, tsdict];
    }

    async getAssignedHomeworkProgress(domainId: string, limit = 4) {
        if (!this.user.hasPriv(PRIV.PRIV_USER_PROFILE) || !this.user.hasPerm(PERM.PERM_VIEW_HOMEWORK)) {
            return { items: [], completedItems: [], total: 0 };
        }
        const homeworkQuery = {
            rule: 'homework',
            homeworkNoDeadline: true,
            assignedUsers: this.user._id,
        };
        // Keep a compact summary of completed homework on the homepage while
        // reserving the full progress cards for work that still needs attention.
        // A bounded lookback avoids turning the homepage into an unbounded
        // per-user status query for long-running classes.
        const fetchLimit = Math.max(limit, 100);
        const [tdocs, total] = await Promise.all([
            contest.getMulti(domainId, homeworkQuery).sort({ beginAt: -1, _id: -1 }).limit(fetchLimit).toArray(),
            contest.count(domainId, homeworkQuery),
        ]);
        const tsdict = await contest.getListStatus(domainId, this.user._id, tdocs.map((tdoc) => tdoc.docId));
        const items = tdocs.map((tdoc) => {
            const tsdoc = tsdict[tdoc.docId.toHexString()];
            const totalProblems = tdoc.pids.length;
            const doneProblems = tdoc.pids.filter((pid) => tsdoc?.detail?.[pid]?.status === STATUS.STATUS_ACCEPTED).length;
            const percent = totalProblems ? Math.round(100 * doneProblems / totalProblems) : 0;
            return {
                id: tdoc.docId,
                title: tdoc.title,
                doneProblems,
                totalProblems,
                percent,
                done: totalProblems > 0 && doneProblems === totalProblems,
            };
        });
        const activeItems = items.filter((item) => !item.done).slice(0, limit);
        const completedItems = items.filter((item) => item.done);
        return { items: activeItems, completedItems, total };
    }

    async getContest(domainId: string, limit = 10) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_CONTEST)) return [[], {}];
        const rules = Object.keys(contest.RULES).filter((i) => !contest.RULES[i].hidden);
        const groups = (await user.listGroup(domainId, this.user.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST) ? undefined : this.user._id))
            .map((i) => i.name);
        const q = {
            rule: { $in: rules },
            ...this.user.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST)
                ? {}
                : {
                    $or: [
                        { allDomains: true },
                        { maintainer: this.user._id },
                        { owner: this.user._id },
                        { assign: { $in: groups } },
                        { assign: { $size: 0 } },
                    ],
                },
        };
        const tdocs = await (await contest.getMultiVisibleInDomain(domainId, q, this.user)).sort({
            pinned: -1, endAt: -1, beginAt: -1, _id: -1,
        })
            .limit(limit).toArray();
        const tsdict = await contest.getListStatusAcrossDomains(this.user._id, tdocs.map((tdoc) => tdoc.docId));
        return [tdocs, tsdict];
    }

    async getTraining(domainId: string, limit = 10) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_TRAINING)) return [[], {}];
        const enrolledStatuses = this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
            ? await training.getMultiStatus(domainId, { uid: this.user._id, enroll: 1 }).toArray()
            : [];
        const enrolledTids = enrolledStatuses.map((status) => status.docId);
        const canViewAllTraining = this.user.hasPerm(PERM.PERM_EDIT_DOMAIN)
            || this.user.hasPerm(PERM.PERM_EDIT_TRAINING);
        const trainingQuery = canViewAllTraining ? {} : {
            $or: [
                { allowSelfEnroll: { $ne: false } },
                { owner: this.user._id },
                ...(enrolledTids.length ? [{ docId: { $in: enrolledTids } }] : []),
            ],
        };
        const tdocs = await training.getMulti(domainId, trainingQuery)
            .sort({ pin: -1, _id: 1 }).limit(limit).toArray();
        const tsdict = await training.getListStatus(
            domainId, this.user._id, tdocs.map((tdoc) => tdoc.docId),
        );
        return [tdocs, tsdict];
    }

    async getEnrolledTrainingProgress(domainId: string, limit = 4) {
        if (!this.user.hasPriv(PRIV.PRIV_USER_PROFILE) || !this.user.hasPerm(PERM.PERM_VIEW_TRAINING)) {
            return { items: [], total: 0 };
        }
        const statusDocs = await training.getMultiStatus(domainId, {
            uid: this.user._id,
            // Training enrollment is persisted as 1 by training.enroll().
            enroll: 1,
        }).toArray();
        if (!statusDocs.length) return { items: [], total: 0 };

        const tdict = await training.getList(
            domainId,
            statusDocs.map((status: any) => status.docId),
        );
        const sequentialPids = statusDocs.flatMap((status: any) => {
            const plan = tdict[status.docId];
            return plan?.requireSequentialChapters === true ? training.getPids(plan.dag).map(Number) : [];
        });
        const liveStatus = sequentialPids.length ? await ProblemModel.getListStatus(domainId, this.user._id, sequentialPids) : {};
        const liveAccepted = new Set(Object.entries(liveStatus)
            .filter(([, status]) => status.status === STATUS.STATUS_ACCEPTED).map(([pid]) => +pid));
        const plans = statusDocs.map((status: any) => {
            const tdoc = tdict[status.docId];
            if (!tdoc) return null;
            const dag = tdoc.dag || [];
            const totalProblems = training.getPids(dag).length;
            const donePids = new Set<number>((status.donePids || []) as number[]);
            const doneNids = new Set<number>();
            const sequential = tdoc.requireSequentialChapters === true ? training.getChapterProgress(tdoc, liveAccepted) : null;
            const chapters = dag.map((chapter, index) => {
                const chapterStatus = sequential?.nsdict[chapter._id];
                const unlocked = chapterStatus ? !chapterStatus.isInvalid : doneNids.isSupersetOf(new Set(chapter.requireNids));
                const doneChapter = chapterStatus?.isDone ?? training.isDone(chapter, doneNids, donePids);
                if (doneChapter) doneNids.add(chapter._id);
                const chapterPids = Array.from(new Set<number>((chapter.pids || []) as number[]));
                const acceptedProblems = chapterStatus?.doneCount ?? chapterPids.filter((pid) => donePids.has(pid)).length;
                // A later chapter stays locked until every prerequisite chapter
                // is complete. Its earlier AC records become visible only then.
                const doneChapterProblems = unlocked ? acceptedProblems : 0;
                return {
                    index: index + 1,
                    title: chapter.title,
                    done: doneChapter,
                    doneProblems: doneChapterProblems,
                    totalProblems: chapterPids.length,
                    percent: chapterPids.length ? Math.round(100 * doneChapterProblems / chapterPids.length) : 0,
                    progress: unlocked && !doneChapter && doneChapterProblems > 0,
                };
            });
            // Keep the overall plan progress consistent with the locked chapter
            // segments: accepted problems in a locked later chapter do not count yet.
            const doneProblems = sequential?.visibleDonePids.size ?? chapters.reduce((sum, chapter) => sum + chapter.doneProblems, 0);
            const doneChapters = chapters.filter((chapter) => chapter.done).length;
            const done = sequential?.done ?? (!!status.done || (totalProblems > 0 && doneProblems >= totalProblems));
            const percent = totalProblems
                ? Math.max(0, Math.min(100, Math.round(100 * doneProblems / totalProblems)))
                : done ? 100 : 0;
            return {
                id: tdoc.docId,
                title: tdoc.title,
                pin: +tdoc.pin || 0,
                totalProblems,
                doneProblems,
                totalChapters: chapters.length,
                doneChapters,
                visibleChapters: chapters,
                chapterNodeCount: chapters.length,
                done,
                percent,
            };
        }).filter(Boolean) as any[];

        plans.sort((a, b) => Number(a.done) - Number(b.done)
            || b.pin - a.pin
            || `${b.id}`.localeCompare(`${a.id}`));
        return { items: plans.slice(0, limit), total: plans.length };
    }

    async getDiscussion(domainId: string, limit = 20) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_DISCUSSION)) return [[], {}];
        const ddocs = await discussion.getMulti(domainId).limit(limit).toArray();
        const vndict = await discussion.getListVnodes(domainId, ddocs, this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN), this.user.group, this.user);
        this.collectUser(ddocs.map((ddoc) => ddoc.owner));
        return [ddocs.filter((ddoc) => (ddoc.parentType !== document.TYPE_CONTEST && ddoc.parentType !== document.TYPE_PROBLEM)
            || vndict[ddoc.parentType]?.[ddoc.parentId.toString()]), vndict];
    }

    async getRanking(domainId: string, limit = 50) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_RANKING)) return [];
        if (getDomainRankingMode(this.domain) === 'all') {
            const rows = (await getSharedRankingSnapshot()).slice(0, limit);
            const uids = rows.map((row) => row.uid);
            this.rankingRows = new Map(rows.map((row) => [row.uid, row]));
            this.collectUser(uids);
            return uids;
        }
        const dudocs = await domain.getMultiUserInDomain(domainId, { uid: { $gt: 1 }, rp: { $gt: 0 } })
            .sort({ rp: -1 }).project({ uid: 1 }).limit(limit).toArray();
        const uids = dudocs.map((dudoc) => dudoc.uid);
        this.collectUser(uids);
        return uids;
    }

    async getStarredProblems(domainId: string, limit = 50) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_PROBLEM)) return [[], {}];
        const psdocs = await ProblemModel.getMultiStatus(domainId, { uid: this.user._id, star: true })
            .sort('_id', 1).limit(limit).toArray();
        const pdict = await ProblemModel.getList(
            domainId, psdocs.map((pdoc) => pdoc.docId),
            this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN) || this.user._id, false,
        );
        const pdocs = Object.keys(pdict).filter((i) => +i).map((i) => pdict[i]);
        return [pdocs];
    }

    async getRecentProblems(domainId: string, limit = 10) {
        if (!this.user.hasPerm(PERM.PERM_VIEW_PROBLEM)) return [[], {}];
        const pdocs = await ProblemModel.getMulti(domainId, { hidden: false })
            .sort({ _id: -1 }).limit(limit).toArray();
        const psdict = this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
            ? await ProblemModel.getListStatus(domainId, this.user._id, pdocs.map((pdoc) => pdoc.docId))
            : {};
        return [pdocs, psdict];
    }

    getDiscussionNodes(domainId: string) {
        return discussion.getNodes(domainId);
    }

    async getPersonalStats(_domainId: string) {
        if (!this.user.hasPriv(PRIV.PRIV_USER_PROFILE) || this.user._id <= 1) return null;
        const uid = this.user._id;
        const now = new Date();
        this.collectUser([uid]);

        const [
            profile,
            acGrowth,
            trainingTime,
        ] = await Promise.all([
            getProfileStatistics(this.domain, this.user, this.user),
            getPersonalAcGrowth(this.ctx, this.domain, uid, 'Asia/Shanghai', now),
            getPersonalTrainingGrowth(this.ctx, this.domain, uid, now),
        ]);

        return {
            uid,
            rp: Math.floor(profile.stats.rp || 0),
            rank: profile.stats.rank,
            ...acGrowth,
            trainingTime,
            rankingMode: profile.rankingMode,
            acDifficulty: getProfileAcDifficulty(profile.acceptedProblems),
        };
    }

    async get({ domainId }) {
        if (isScratchDomain(this.domain)) {
            this.response.redirect = this.url('scratch_main');
            return;
        }
        const homepageConfig = this.ctx.setting.get('hydrooj.homepage');
        const info = yaml.load(homepageConfig) as any;
        const hiddenHomepageSections = new Set([
            'recent_problems', 'discussion_nodes', 'suggestion', 'discussion', 'hitokoto', 'homework',
        ]);
        const pinnedContestPromise = getLatestVisiblePinnedContest(domainId, this.user);
        const assignedHomeworkProgressPromise = this.getAssignedHomeworkProgress(domainId);
        const enrolledTrainingProgressPromise = this.getEnrolledTrainingProgress(domainId);
        const contents = [];
        let personalStatsInserted = false;
        let personalStatsLoaded = false;
        let personalStats: any = null;
        const loadPersonalStats = async () => {
            if (personalStatsLoaded) return personalStats;
            personalStatsLoaded = true;
            personalStats = await this.getPersonalStats(domainId);
            return personalStats;
        };
        for (const column of info) {
            const tasks = [];
            for (const name in column) {
                if (name === 'width' || hiddenHomepageSections.has(name)) continue;
                const func = `get${camelCase(name).replace(/^[a-z]/, (i) => i.toUpperCase())}`;
                if (!this[func]) tasks.push([name, column[name]]);
                else {
                    tasks.push(
                        this[func](domainId, column[name])
                            .then((res) => [name, res])
                            .catch((err) => ['error', err.message]),
                    );
                }
            }
            // eslint-disable-next-line no-await-in-loop
            const sections = await Promise.all(tasks);
            if (!personalStatsInserted && (+column.width || 0) < 7) {
                // eslint-disable-next-line no-await-in-loop
                const stats = await loadPersonalStats();
                if (stats) {
                    sections.push(['personal_stats', stats]);
                    personalStatsInserted = true;
                }
            }
            if (!sections.length) continue;
            contents.push({
                width: column.width,
                sections,
            });
        }
        if (!personalStatsInserted) {
            const stats = await loadPersonalStats();
            if (stats) contents.push({ width: 3, sections: [['personal_stats', stats]] });
        }
        if (contents.length) {
            const totalWidth = contents.reduce((sum, column) => sum + (+column.width || 0), 0);
            if (totalWidth && totalWidth !== 12) {
                let assignedWidth = 0;
                for (let i = 0; i < contents.length; i++) {
                    const width = i === contents.length - 1
                        ? 12 - assignedWidth
                        : Math.max(1, Math.min(
                            12,
                            Math.round((+contents[i].width || 0) * 12 / totalWidth),
                        ));
                    contents[i].width = width;
                    assignedWidth += width;
                }
            }
        }
        const udict = await user.getList(domainId, Array.from(this.uids));
        for (const [uid, row] of this.rankingRows) {
            if (!udict[uid]) continue;
            udict[uid] = Object.assign(Object.create(Object.getPrototypeOf(udict[uid])), udict[uid]);
            udict[uid].rp = row.totalRp;
            udict[uid].nAccept = row.totalAccept;
            udict[uid].nSubmit = row.totalSubmit;
            udict[uid].rank = row.rank;
            udict[uid].level = row.level;
            udict[uid].rpInfo = row.rpInfo;
        }
        const badgeDomainId = workspace.resolveDomainWorkspaceId(this.domain) === workspace.LEGACY_WORKSPACE_ID
            ? undefined
            : domainId;
        await attachOwnedBadges(this.ctx, Object.values(udict), domainId, badgeDomainId);
        const pointLotteryConfig = getPointLotteryConfig(this.domain);
        // This only loads the small configured badge catalog and produces lazy
        // image URLs. Starting it here keeps it parallel with the existing
        // lottery history reads and never waits for thumbnail generation.
        const pointLotteryBadgeStylesPromise = getPointLotteryBadgeStyles(
            this.ctx, pointLotteryConfig.prizes, this.domain,
        ).catch((error) => {
            this.ctx.logger.warn('Unable to load point lottery badge artwork: %o', error);
            return {};
        });
        const pointLotteryScopeDomainIds = await getPointLotteryScopeDomainIds(this.domain);
        const canDrawPointLottery = this.user.hasPriv(PRIV.PRIV_USER_PROFILE);
        const pendingPointLotteryBadgeChoices = canDrawPointLottery
            ? getPendingPointLotteryBadgeChoices(this.ctx, this.user._id, this.domain).catch((error) => {
                this.ctx.logger.warn('Unable to load pending point lottery badge choices: %o', error);
                return [];
            })
            : [];
        const pointLotteryUser = canDrawPointLottery
            ? await ensureGlobalPointLotteryState(this.user._id)
            : null;
        const pointLotteryPool = canDrawPointLottery
            ? await getPointLotteryPrizePool(this.ctx, this.user._id, pointLotteryConfig, this.domain)
            : { availablePrizes: pointLotteryConfig.prizes, badgeChoiceRestrictions: undefined };
        const pointLotteryPoints = Math.max(0, Math.floor(+pointLotteryUser?.[POINT_LOTTERY_POINTS_FIELD] || 0));
        const pointLotteryTotalPoints = pointLotteryUser?.[POINT_LOTTERY_TOTAL_POINTS_FIELD] === undefined
            ? pointLotteryPoints
            : Math.max(0, Math.floor(+pointLotteryUser?.[POINT_LOTTERY_TOTAL_POINTS_FIELD] || 0));
        const pointLotteryWins = canDrawPointLottery
            ? await this.ctx.db.collection('lottery.draw')
                .find({
                    domainId: { $in: pointLotteryScopeDomainIds },
                    uid: this.user._id,
                    deleted: { $ne: true },
                })
                .sort({ createdAt: -1, _id: -1 })
                .limit(24)
                .toArray().then((logs) => logs.map((log) => (
                    log.badgeChoice?.prize ? { ...log, prize: log.badgeChoice.prize } : log
                )))
            : [];
        const pointLotteryServerNow = new Date();
        const pointLotteryBadgeValidities = await getPointLotteryBadgeValidities(
            this.ctx, this.user._id, pointLotteryWins.map((log: any) => log.prize), this.domain, pointLotteryServerNow,
        ).catch((error) => {
            this.ctx.logger.warn('Unable to load current point lottery badge validity: %o', error);
            return {};
        });
        const noBroadcastPointLotteryPrizeKeys = new Set(pointLotteryConfig.prizes
            .filter((prize) => !prize.broadcast)
            .map(pointLotteryPrizeKey));
        const pointLotteryAnnouncementLogs = pointLotteryConfig.enabled
            ? await this.ctx.db.collection('lottery.draw')
                .find({
                    domainId: { $in: pointLotteryScopeDomainIds },
                    deleted: { $ne: true },
                    'prize.broadcast': { $ne: false },
                })
                .sort({ createdAt: -1, _id: -1 })
                .limit(100)
                .toArray()
            : [];
        const pointLotteryAnnouncementUids = Array.from(new Set(pointLotteryAnnouncementLogs
            .map((log: any) => log.uid)
            .filter((uid) => typeof uid === 'number')));
        const pointLotteryAnnouncementUdict = pointLotteryAnnouncementUids.length
            ? await user.getListForRender(domainId, pointLotteryAnnouncementUids, false)
            : {};
        const pointLotteryAnnouncements = pointLotteryAnnouncementLogs
            .filter((log: any) => log.prize?.broadcast !== false
                && log.prize?.broadcast !== 'false'
                && log.prize?.broadcast !== '0'
                && !noBroadcastPointLotteryPrizeKeys.has(pointLotteryPrizeKey(log.prize || {
                    name: '', image: '',
                }))
                && isVisiblePointLotteryWin(log.prize))
            .slice(0, 10)
            .map((log: any) => ({
                winner: pointLotteryAnnouncementUdict[log.uid]?.displayName
                    || pointLotteryAnnouncementUdict[log.uid]?.uname
                    || '一位同学',
                prize: `${log.prize?.name || ''}`,
            }));
        const homePoster = getHomePosterConfig(this.domain);
        if (homePoster.storagePath) {
            homePoster.image = this.url('home_poster_image', {
                query: { v: homePoster.updatedAt || '' },
            });
        }
        if (homePoster.videoPath) homePoster.video = this.url('home_background_video', { query: { v: homePoster.videoUpdatedAt || '' } });
        if (homePoster.videoPosterPath) {
            homePoster.videoPoster = this.url('home_background_video_poster', { query: { v: homePoster.videoUpdatedAt || '' } });
        }
        const pointLotteryBadgeStyles = await pointLotteryBadgeStylesPromise;
        this.response.template = 'main.html';
        this.response.body = {
            contents,
            udict,
            domain: this.domain,
            homePoster,
            pinnedContest: await pinnedContestPromise,
            assignedHomeworkProgress: await assignedHomeworkProgressPromise,
            enrolledTrainingProgress: await enrolledTrainingProgressPromise,
            pointLottery: {
                enabled: pointLotteryConfig.enabled,
                serverNow: pointLotteryServerNow.toISOString(),
                cost: pointLotteryConfig.cost,
                points: pointLotteryPoints,
                totalPoints: pointLotteryTotalPoints,
                canDraw: canDrawPointLottery,
                badgeChoiceUrl: this.url('point_lottery_badge_choice'),
                pendingBadgeChoices: await pendingPointLotteryBadgeChoices,
                prizes: publicPointLotteryPrizes(
                    pointLotteryConfig.prizes, pointLotteryPool.availablePrizes,
                    pointLotteryBadgeStyles, pointLotteryPool.badgeChoiceRestrictions,
                ),
                badgeStyles: pointLotteryBadgeStyles,
                announcements: pointLotteryAnnouncements,
                recentWins: pointLotteryWins.map((log: any) => ({
                    name: `${log.prize?.name || ''}`,
                    image: `${log.prize?.image || ''}`,
                    pointDelta: Math.max(0, Math.floor(+log.prize?.pointDelta || +log.pointDelta || 0)),
                    ...(log.prize?.kind === 'badge_choice' ? {
                        kind: 'badge_choice', choiceId: log._id.toString(), badgeDurationHours: log.badgeChoice?.durationHours,
                    } : {}),
                    ...(log.prize?.kind === 'badge' ? {
                        kind: 'badge',
                        ...(log.badgeChoice?.prize ? { choiceId: log._id.toString() } : {}),
                        ...(['granted', 'extended', 'upgraded'].includes(log.prize.badgeAwardAction)
                            ? { badgeAwardAction: log.prize.badgeAwardAction } : {}),
                        ...(typeof log.prize.badgeDurationAddedHours === 'number'
                            && Number.isFinite(log.prize.badgeDurationAddedHours) && log.prize.badgeDurationAddedHours >= 0
                            ? { badgeDurationAddedHours: log.prize.badgeDurationAddedHours } : {}),
                        badgeValidity: pointLotteryBadgeValidities[log.prize.awardedBadgeId || log.prize.badgeId]
                            || { status: 'unknown' },
                        resultImage: `${log.prize?.resultImage || ''}`,
                        ...(Number.isSafeInteger(log.prize.badgeId) ? { badgeId: log.prize.badgeId } : {}),
                        ...(Number.isSafeInteger(log.prize.sourceBadgeId)
                            ? { sourceBadgeId: log.prize.sourceBadgeId } : {}),
                        ...(Number.isSafeInteger(log.prize.awardedBadgeId)
                            ? { awardedBadgeId: log.prize.awardedBadgeId } : {}),
                        ...(Number.isSafeInteger(log.prize.badgeLevel)
                            ? { badgeLevel: log.prize.badgeLevel } : {}),
                        ...(log.prize.badgeStyle && typeof log.prize.badgeStyle === 'object'
                            ? { badgeStyle: log.prize.badgeStyle } : {}),
                        ...(typeof log.prize.badgeDurationHours === 'number'
                            && Number.isFinite(log.prize.badgeDurationHours)
                            && log.prize.badgeDurationHours >= 0
                            ? { badgeDurationHours: log.prize.badgeDurationHours } : {}),
                        ...(log.prize.badgeRepeatEffect === 'duration' || log.prize.badgeRepeatEffect === 'upgrade'
                            ? { badgeRepeatEffect: log.prize.badgeRepeatEffect } : {}),
                    } : {}),
                    createdAt: log.createdAt,
                })).filter(isVisiblePointLotteryWin).slice(0, 6),
            },
        };
    }
}

class BackgroundVideoWarmupHandler extends Handler {
    async get() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.checkPerm(PERM.PERM_VIEW);
        this.response.type = 'application/json';
        // User and domain are selected by the authenticated request context,
        // never by client-supplied UID/domain query parameters.
        this.response.body = await getBackgroundVideoWarmup(this.ctx, this.domain, this.user, this.url.bind(this));
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Vary', 'Cookie, Authorization');
    }
}

class ImageWarmupHandler extends Handler {
    noCheckPermView = true;

    @param('after', Types.PositiveInt, true)
    async get({ }, after = 0) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.type = 'application/json';
        this.response.body = await getImageWarmupPage(this.ctx, this.domain, this.user._id, after);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }
}

class HomePosterImageHandler extends Handler {
    noCheckPermView = true;

    protected getStoragePath() { return getHomePosterConfig(this.domain).storagePath; }

    async get() {
        const storagePath = this.getStoragePath();
        if (!isPublicHomePosterPath(this.domain._id, storagePath)) throw new NotFoundError('home-poster');
        const meta = await storage.getMeta(storagePath);
        if (!meta || meta.size > 8 * 1024 * 1024
            || !/^image\/(png|jpeg|gif|webp|avif)$/.test(`${meta['Content-Type'] || ''}`)) throw new NotFoundError('home-poster');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        this.response.addHeader('Referrer-Policy', 'no-referrer');
        // Skip framework context injection even when Accept: application/json requests a redirect.
        this.response.type = 'application/json';
        if (await tryRedirectAsset(this, { path: storagePath, meta, decoration: 'home-poster' })) return;
        this.response.type = meta['Content-Type'];
        this.response.addHeader('Cache-Control', 'public, max-age=300');
        if (this.request.method.toLowerCase() === 'head') {
            this.response.body = '';
            this.response.status = 200;
            this.context.status = 200;
            this.context.type = this.response.type;
            this.context.body = '';
        } else {
            this.response.body = await storage.get(storagePath, undefined, meta);
        }
        this.response.addHeader('Content-Length', `${meta.size}`);
        setMediaCacheHeaders(this, { path: storagePath, meta, decoration: 'home-poster' });
    }

    async head() { await this.get(); }

    async onerror() {
        // Public errors must never render the domain layout or inject its metadata.
        this.response.type = 'text/plain';
        this.response.status = 404;
        this.response.body = 'Image not available';
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
    }
}

class HomeBackgroundVideoHandler extends Handler {
    noCheckPermView = true;

    async get() {
        const config = getHomePosterConfig(this.domain);
        if (!isBackgroundVideoPath(`domain/${this.domain._id}/home-video`, config.videoPath)) throw new NotFoundError('home-video');
        await redirectBackgroundVideo(this, config.videoPath, config.videoUpdatedAt || '', true);
    }

    async head() { await this.get(); }

    async onerror() {
        this.response.type = 'text/plain';
        this.response.status = 404;
        this.response.body = 'Video not available';
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
    }
}

class HomeBackgroundVideoPosterHandler extends HomeBackgroundVideoHandler {
    async get() {
        const config = getHomePosterConfig(this.domain);
        if (!isBackgroundVideoPath(`domain/${this.domain._id}/home-video`, config.videoPosterPath, true)) {
            throw new NotFoundError('home-video-poster');
        }
        await redirectBackgroundVideo(this, config.videoPosterPath, config.videoUpdatedAt || '', true);
    }
}

class ServiceWorkerConfigHandler extends Handler {
    noCheckPermView = true;

    async post() {
        // The service worker keeps this configuration in the browser. Before
        // it takes control of a newly opened guest page, the initial request
        // reaches Hydro directly and must still succeed without a login.
        this.response.status = 204;
    }
}

class PointLotteryPrizeImageHandler extends Handler {
    noCheckPermView = true;

    @param('filename', Types.Filename)
    async get({ }, filename: string) {
        const target = `${getPointLotteryStoragePrefix(this.domain)}/${filename}`;
        const meta = await storage.getMeta(target);
        if (!meta) throw new NotFoundError(filename);
        if (await tryRedirectAsset(this, { path: target, meta })) return;
        this.response.body = await storage.get(target, undefined, meta);
        this.response.type = meta['Content-Type'] || lookup(target) || 'application/octet-stream';
        this.response.addHeader('Cache-Control', 'public, max-age=604800, immutable');
        setMediaCacheHeaders(this, { path: target, meta });
    }
}

class PointLotteryDrawHandler extends Handler {
    async post({ domainId }) {
        const fail = (errorMessage: string) => {
            this.response.body = { ok: false, error: { message: errorMessage } };
        };
        const config = getPointLotteryConfig(this.domain);
        if (!config.enabled) {
            fail('积分抽奖未开启。');
            return;
        }
        const { availablePrizes, badgeChoiceRestrictions } = await getPointLotteryPrizePool(this.ctx, this.user._id, config, this.domain);
        const prize = pickPointLotteryPrize({ ...config, prizes: availablePrizes });
        if (!prize) {
            fail(availablePrizes.length ? '抽奖奖品未配置。' : '可抽奖品已全部抽完。');
            return;
        }
        const isBadgeChoice = prize.kind === 'badge_choice';
        const canReceiveLotteryBadge = (prize.kind !== 'badge' && !isBadgeChoice)
            || await canReceivePointLotteryBadge(this.ctx, this.user._id, this.domain);
        if (!canReceiveLotteryBadge) {
            fail('勋章奖品仅可分配给当前管理范围内的学员。');
            return;
        }
        let lotteryBadge: any = null;
        if (prize.kind === 'badge') {
            const usedUpgradeBadgeIds = new Set<number>();
            const durationBadgeIds = new Set(config.prizes
                .filter((item) => item.kind === 'badge' && item.badgeRepeatEffect !== 'upgrade')
                .map((item) => item.badgeId!));
            const invalidUpgradeChain = config.prizes.some((item) => {
                if (item.kind !== 'badge' || item.badgeRepeatEffect !== 'upgrade') return false;
                const itemBadgeIds = [item.badgeId!, ...(item.badgeUpgradeBadgeIds || [])];
                if (!item.badgeUpgradeBadgeIds?.length
                    || new Set(itemBadgeIds).size !== itemBadgeIds.length
                    || itemBadgeIds.some((badgeId) => durationBadgeIds.has(badgeId))
                    || itemBadgeIds.some((badgeId) => usedUpgradeBadgeIds.has(badgeId))) {
                    return true;
                }
                for (const badgeId of itemBadgeIds) usedUpgradeBadgeIds.add(badgeId);
                return false;
            });
            const badgeIds = [prize.badgeId!, ...(prize.badgeRepeatEffect === 'upgrade'
                ? prize.badgeUpgradeBadgeIds || [] : [])];
            if (new Set(badgeIds).size !== badgeIds.length || invalidUpgradeChain) {
                fail('勋章升级链配置有重复，请联系老师更新抽奖配置。');
                return;
            }
            const lotteryBadges = await this.ctx.db.collection('badge').find({
                _id: { $in: badgeIds },
                ...getPointLotteryBadgeScopeQuery(this.domain),
            }).toArray();
            if (lotteryBadges.length !== badgeIds.length) {
                fail('该勋章奖品或升级状态已失效，请联系老师更新抽奖配置。');
                return;
            }
            lotteryBadge = lotteryBadges.find((badge) => badge._id === prize.badgeId);
        }
        // Resolve display metadata before charging points. This is a bounded
        // config lookup and prevents a catalog read failure after an award.
        const badgeStyles = await getPointLotteryBadgeStyles(this.ctx, config.prizes, this.domain).catch((error) => {
            this.ctx.logger.warn('Unable to load point lottery badge artwork for draw: %o', error);
            return {};
        });
        const prizeIndex = config.prizes.indexOf(prize);
        const existingPointState = await ensureGlobalPointLotteryState(this.user._id);
        const initialTotalPoints = existingPointState && existingPointState[POINT_LOTTERY_TOTAL_POINTS_FIELD] === undefined
            ? Math.max(0, Math.floor(+existingPointState[POINT_LOTTERY_POINTS_FIELD] || 0))
            : null;

        const userQuery: any = { _id: this.user._id };
        if (config.cost > 0) userQuery[POINT_LOTTERY_POINTS_FIELD] = { $gte: config.cost };
        const pointDelta = prize.pointDelta - config.cost;
        const update: any = {
            $inc: {
                [POINT_LOTTERY_POINTS_FIELD]: pointDelta,
            },
        };
        if (initialTotalPoints === null) update.$inc[POINT_LOTTERY_TOTAL_POINTS_FIELD] = prize.pointDelta;
        else update.$set = { [POINT_LOTTERY_TOTAL_POINTS_FIELD]: initialTotalPoints + prize.pointDelta };
        const result = await pointLotteryUserColl.findOneAndUpdate(
            userQuery,
            update,
            {
                upsert: config.cost === 0,
                returnDocument: 'after',
                includeResultMetadata: true,
            },
        );
        const dudoc = result.value;
        if (!dudoc) {
            fail('积分不足，无法抽奖。');
            return;
        }
        const points = Math.max(0, Math.floor(+dudoc[POINT_LOTTERY_POINTS_FIELD] || 0));
        const totalPoints = Math.max(0, Math.floor(+dudoc[POINT_LOTTERY_TOTAL_POINTS_FIELD] || 0));
        const drawId = new ObjectId();
        const refund = () => pointLotteryUserColl.updateOne({ _id: this.user._id }, {
            $inc: {
                [POINT_LOTTERY_POINTS_FIELD]: -pointDelta,
                [POINT_LOTTERY_TOTAL_POINTS_FIELD]: -prize.pointDelta,
            },
        });
        let badgeAward = null;
        try {
            badgeAward = prize.kind === 'badge'
                ? await grantPointLotteryBadge(this.ctx, this.user._id, prize, this.domain, drawId, lotteryBadge)
                : null;
        } catch (error) {
            await refund();
            this.ctx.logger.warn('Unable to grant point lottery prize to uid %s: %o', this.user._id, error);
            fail('奖品发放失败，本次积分已退回，请稍后重试。');
            return;
        }
        const awardedPrize = badgeAward
            ? publicPointLotteryBadgeAwardPrize(prize, badgeAward)
            : publicPointLotteryPrize(prize);
        const responseBadgeStyles = badgeAward
            ? { ...badgeStyles, [badgeAward.awardedBadgeId]: badgeAward.badgeStyle }
            : badgeStyles;
        const draws = this.ctx.db.collection('lottery.draw');
        const drawLog = {
            _id: drawId,
            domainId,
            uid: this.user._id,
            cost: config.cost,
            prize: awardedPrize,
            pointDelta: prize.pointDelta,
            points,
            totalPoints,
            ...(badgeAward?.expiresAt ? { badgeExpiresAt: badgeAward.expiresAt } : {}),
            ...(isBadgeChoice ? {
                badgeChoice: { durationHours: prize.badgeDurationHours, excludedIds: prize.badgeChoiceExcludedIds || [] },
            } : {}),
            createdAt: new Date(),
        };
        try {
            await draws.insertOne(drawLog);
        } catch (error) {
            if (!isBadgeChoice) throw error;
            // If the write succeeded but its acknowledgement was lost, the
            // saved entitlement remains valid and the draw must stay charged.
            if (!await draws.findOne({ _id: drawId }, { projection: { _id: 1 } })) {
                await refund();
                this.ctx.logger.warn('Unable to save point lottery badge choice for uid %s: %o', this.user._id, error);
                fail('奖品发放失败，本次积分已退回，请稍后重试。');
                return;
            }
        }
        const serverNow = new Date();
        // A display-only refresh must not turn an already-paid successful draw
        // into a failure. The new award itself still has its authoritative validity.
        const badgeValidities = badgeAward
            ? await getPointLotteryRecentBadgeValidities(this.ctx, this.user._id, [
                ...config.prizes, awardedPrize,
            ], this.domain, serverNow).catch((error) => {
                this.ctx.logger.warn('Unable to refresh current point lottery badge validity: %o', error);
                return { [badgeAward.awardedBadgeId]: badgeAward.badgeValidity };
            }) : {};
        this.response.body = {
            ok: true,
            serverNow: serverNow.toISOString(),
            badgeValidities,
            prize: isBadgeChoice ? { ...awardedPrize, choiceId: drawId.toString() } : awardedPrize,
            prizeIndex,
            prizes: publicPointLotteryPrizes(
                config.prizes,
                getPointLotteryPrizesAfterWin(availablePrizes, prize),
                responseBadgeStyles,
                badgeChoiceRestrictions,
            ),
            badgeStyles: responseBadgeStyles,
            cost: config.cost,
            points,
            totalPoints,
            ...(badgeAward ? {
                awardedBadgeId: badgeAward.awardedBadgeId,
                badgeLevel: badgeAward.badgeLevel,
            } : {}),
        };
    }
}

class PointLotteryBadgeChoiceHandler extends Handler {
    async prepare() {
        this.response.addHeader('Cache-Control', 'private, no-store');
    }

    @query('choiceId', Types.ObjectId)
    async get({ }, choiceId: ObjectId) {
        if (await canReceivePointLotteryBadge(this.ctx, this.user._id, this.domain)) {
            const options = await getPointLotteryBadgeChoiceOptions(this.ctx, this.user._id, this.domain, choiceId);
            if (options) {
                this.response.body = { ok: true, ...options };
                return;
            }
        }
        this.response.body = { ok: false, error: { message: '这份自选勋章奖品当前无法领取。' } };
    }

    @param('choiceId', Types.ObjectId)
    @param('badgeId', Types.PositiveInt)
    async post({ }, choiceId: ObjectId, badgeId: number) {
        const award = await canReceivePointLotteryBadge(this.ctx, this.user._id, this.domain)
            ? await claimPointLotteryBadgeChoice(this.ctx, this.user._id, this.domain, choiceId, badgeId)
            : null;
        if (!award) {
            this.response.body = { ok: false, error: { message: '这枚勋章当前无法领取，请刷新后查看剩余选项。' } };
            return;
        }
        const pendingBadgeChoices = await getPendingPointLotteryBadgeChoices(this.ctx, this.user._id, this.domain).catch((error) => {
            this.ctx.logger.warn('Unable to refresh pending point lottery badge choices: %o', error);
            return null;
        });
        this.response.body = {
            ok: true,
            serverNow: new Date().toISOString(),
            prize: award.prize,
            badgeValidities: { [award.awardedBadgeId]: award.badgeValidity },
            awardedBadgeId: award.awardedBadgeId,
            ...(pendingBadgeChoices ? { pendingBadgeChoices } : {}),
        };
    }
}

async function changeHomePassword(handler: Handler, domainId: string, current: string, password: string, verify: string) {
    if (password !== verify) throw new VerifyPasswordError();
    if (handler.session.sudoUid) {
        const udoc = await user.getById(domainId, handler.session.sudoUid);
        if (!udoc) throw new UserNotFoundError(handler.session.sudoUid);
        await udoc.checkPassword(current);
    } else await handler.user.checkPassword(current);
    await user.setPassword(handler.user._id, password);
    await token.delByUid(handler.user._id);
}

class HomeSecurityHandler extends Handler {
    @requireSudo
    async get() {
        // TODO(iceboy): pagination? or limit session count for uid?
        const sessions = await token.getSessionListByUid(this.user._id);
        for (const session of sessions) {
            session.isCurrent = session._id === this.session._id;
            session._id = md5(session._id);
            const ua = session.updateUa || session.createUa;
            if (ua) session.updateUaInfo = UAParser(ua);
            session.updateGeoip = this.ctx.geoip?.lookup?.(
                session.updateIp || session.createIp,
                this.translate('geoip_locale'),
            );
        }
        const relations = await this.ctx.oauth.list(this.user._id);
        this.response.template = 'home_security.html';
        this.response.body = {
            sudoUid: this.session.sudoUid || null,
            sessions,
            authenticators: this.user._authenticators.map((c) => pick(c, [
                'credentialID', 'name', 'credentialType', 'credentialDeviceType',
                'authenticatorAttachment', 'regat', 'fmt',
            ])),
            geoipProvider: this.ctx.geoip?.provider,
            relations,
        };
    }

    @requireSudo
    @param('current', Types.String)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    async postChangePassword(domainId: string, current: string, password: string, verify: string) {
        await changeHomePassword(this, domainId, current, password, verify);
        this.response.redirect = this.url('user_login');
    }

    @requireSudo
    @param('password', Types.Password)
    @param('mail', Types.Email)
    async postChangeMail(domainId: string, current: string, email: string) {
        const mailDomain = email.split('@')[1];
        if (await BlackListModel.get(`mail::${mailDomain}`)) throw new BlacklistedError(mailDomain);
        if (this.session.sudoUid) {
            const udoc = await user.getById(domainId, this.session.sudoUid);
            if (!udoc) throw new UserNotFoundError(this.session.sudoUid);
            await udoc.checkPassword(current);
        } else await this.user.checkPassword(current);
        const udoc = await user.getByEmail(domainId, email);
        if (udoc) throw new UserAlreadyExistError(email);
        await this.limitRate('send_mail', 3600, 30);
        const [code] = await token.add(
            token.TYPE_CHANGEMAIL,
            system.get('session.unsaved_expire_seconds'),
            { uid: this.user._id, email },
        );
        const prefix = (this.domain.host || [])[0] || system.get('server.url');
        const m = await this.renderHTML('user_changemail_mail.html', {
            path: `/home/changeMail/${code}`,
            uname: this.user.uname,
            url_prefix: prefix.endsWith('/') ? prefix.slice(0, -1) : prefix,
        });
        await mail.sendMail(email, 'Change Email', 'user_changemail_mail', m.toString());
        this.response.template = 'user_changemail_mail_sent.html';
    }

    @param('platform', Types.String)
    async postLinkAccount({ }, platform: string) {
        if (!this.ctx.oauth.providers[platform]) throw new ValidationError('platform');
        this.session.oauthBind = platform;
        await this.ctx.oauth.providers[platform].get.call(this);
    }

    @param('platform', Types.String)
    async postUnlinkAccount({ }, platform: string) {
        if (!this.ctx.oauth.providers[platform]) throw new ValidationError('platform');
        await this.ctx.oauth.unbind(platform, this.user._id);
        this.back();
    }

    @param('tokenDigest', Types.String)
    async postDeleteToken({ }, tokenDigest: string) {
        const sessions = await token.getSessionListByUid(this.user._id);
        for (const session of sessions) {
            if (tokenDigest === md5(session._id)) {
                // eslint-disable-next-line no-await-in-loop
                await token.del(session._id, token.TYPE_SESSION);
                return this.back();
            }
        }
        throw new InvalidTokenError(token.TYPE_TEXTS[token.TYPE_SESSION], tokenDigest);
    }

    async postDeleteAllTokens() {
        await token.delByUid(this.user._id);
        this.response.redirect = this.url('user_login');
    }

    @requireSudo
    @param('code', Types.String)
    @param('secret', Types.String)
    async postEnableTfa({ }, code: string, secret: string) {
        if (this.user._tfa) throw new AuthOperationError('2FA', 'enabled');
        if (!verifyTFA(secret, code)) throw new InvalidTokenError('2FA');
        await user.setById(this.user._id, { tfa: secret });
        this.back();
    }

    getAuthnHost() {
        return system.get('authn.host') && this.request.hostname.includes(system.get('authn.host'))
            ? system.get('authn.host') : this.request.hostname;
    }

    @requireSudo
    @param('type', Types.Range(['cross-platform', 'platform']))
    async postRegister({ }, type: 'cross-platform' | 'platform') {
        const options = await generateRegistrationOptions({
            rpName: system.get('server.name'),
            rpID: this.getAuthnHost(),
            userID: isoUint8Array.fromUTF8String(this.user._id.toString()),
            userDisplayName: this.user.uname,
            userName: `${this.user.uname}(${this.user.mail})`,
            attestationType: 'direct',
            excludeCredentials: this.user._authenticators.map((c) => ({
                id: isoBase64URL.fromBuffer(new Uint8Array(c.credentialID.buffer)),
                type: 'public-key',
            })),
            authenticatorSelection: {
                residentKey: 'required',
                userVerification: 'preferred',
                authenticatorAttachment: type,
            },
        });
        this.session.webauthnVerify = options.challenge;
        this.response.body.authOptions = options;
    }

    @requireSudo
    @param('name', Types.String)
    async postEnableAuthn({ }, name: string) {
        if (!this.session.webauthnVerify) throw new InvalidTokenError(token.TYPE_TEXTS[token.TYPE_WEBAUTHN]);
        const verification = await verifyRegistrationResponse({
            response: this.args.result,
            expectedChallenge: this.session.webauthnVerify,
            expectedOrigin: this.request.headers.origin,
            expectedRPID: this.getAuthnHost(),
        }).catch(() => { throw new ValidationError('verify'); });
        if (!verification.verified) throw new ValidationError('verify');
        const info = verification.registrationInfo;
        const id = isoBase64URL.toBuffer(info.credential.id);
        if (this.user._authenticators.find((c) => c.credentialID.buffer.toString() === id.toString())) throw new ValidationError('authenticator');
        this.user._authenticators.push({
            ...info,
            counter: info.credential.counter,
            credentialID: new Binary(id),
            credentialPublicKey: new Binary(Buffer.from(info.credential.publicKey)),
            attestationObject: new Binary(Buffer.from(info.attestationObject)),
            name,
            regat: Date.now(),
            authenticatorAttachment: this.args.result.authenticatorAttachment || 'cross-platform',
        });
        await user.setById(this.user._id, { authenticators: this.user._authenticators });
        this.back();
    }

    @requireSudo
    @param('id', Types.String)
    async postDisableAuthn({ }, id: string) {
        const authenticators = this.user._authenticators?.filter((c) => Buffer.from(c.credentialID.buffer).toString('base64') !== id);
        if (this.user._authenticators?.length === authenticators?.length) throw new ValidationError('authenticator');
        await user.setById(this.user._id, { authenticators });
        this.back();
    }

    @requireSudo
    async postDisableTfa() {
        if (!this.user._tfa) throw new AuthOperationError('2FA', 'disabled');
        await user.setById(this.user._id, undefined, { tfa: '' });
        this.back();
    }
}

function set(s: Setting, key: string, value: any) {
    if (!s) return undefined;
    if (s.family === 'setting_storage') return undefined;
    if (s.flag & setting.FLAG_DISABLED) return undefined;
    if ((s.flag & setting.FLAG_SECRET) && !value) return undefined;
    if (s.validation && !s.validation(value)) throw new ValidationError(key);
    if (s.type === 'boolean') {
        if (value === 'on') return true;
        return false;
    }
    if (s.type === 'number') {
        if (!Number.isSafeInteger(+value)) throw new ValidationError(key);
        return +value;
    }
    if (s.type === 'float') {
        if (Number.isNaN(+value)) throw new ValidationError(key);
        return +value;
    }
    if (value) {
        if (['json', 'yaml', 'markdown', 'textarea'].includes(s.type)) {
            if (!Types.Content[1](value)) throw new ValidationError(key);
        }
        if (s.type === 'text') {
            if (!Types.ShortString[1](value)) throw new ValidationError(key);
        }
    }
    if (s.subType === 'yaml') {
        try {
            yaml.load(value);
        } catch (e) {
            throw new ValidationError(key);
        }
    }
    if (s.subType === 'json') {
        try {
            JSON.parse(value);
        } catch (e) {
            throw new ValidationError(key);
        }
    }
    return value;
}

class HomeProfileHandler extends Handler {
    async get() {
        this.response.template = 'home_profile.html';
        this.response.body = { current: this.user, sudoUid: this.session.sudoUid || null };
    }

    @param('bio', Types.Content, true)
    @param('gender', Types.Int)
    async post({ }, bio = '', gender: number) {
        if (![0, 1, 2].includes(gender)) throw new ValidationError('gender');
        if (bio.length > 10000) throw new ValidationError('bio');
        const values: { bio: string, gender: number, avatar?: string } = { bio, gender };
        const file = this.request.files?.file;
        if (file) {
            if (!file.size || file.size > DOMAIN_AVATAR_MAX_SIZE) throw new ValidationError('avatar');
            const image = normalizeDomainAvatar(await readFile(file.filepath));
            await storage.put(`user/${this.user._id}/.avatar.png`, image, this.user._id);
            values.avatar = `url:/file/${this.user._id}/.avatar.png?v=${new ObjectId().toHexString()}`;
        }
        // Only these public profile fields may be changed here; the signed-in
        // account is always the target, regardless of submitted IDs or fields.
        await user.setById(this.user._id, values);
        this.response.body = { saved: true, avatarUrl: avatar(values.avatar || this.user.avatar, 160) };
    }
}

class HomeProfilePasswordHandler extends Handler {
    @param('current', Types.String)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    async post(domainId: string, current: string, password: string, verify: string) {
        // Match requireSudo's window, but never retain sensitive form fields for
        // automatic replay. The user verifies with a separate GET, then retries.
        if (!this.session.sudo || Date.now() - this.session.sudo >= Time.hour) {
            this.response.body = { verificationRequired: true, verificationUrl: this.url('home_security') };
            return;
        }
        await this.limitRate('profile_change_password', 60, 5, '{{user}}');
        this.session.sudoArgs = null;
        await changeHomePassword(this, domainId, current, password, verify);
        this.response.body = { passwordChanged: true, loginUrl: this.url('user_login') };
    }
}

class TeacherQuickSettingsHandler extends Handler {
    @param('cppEditorMode', Types.Range(['beginner', 'preset', 'proficient']))
    @param('workspaceId', Types.String, true)
    async post(domainId: string, cppEditorMode: CppEditorMode, workspaceId?: string) {
        const uid = this.user._id;
        if (uid <= 0 || this.session.sudoUid) throw new PermissionError();
        if (!this.user.hasPerm(PERM.PERM_EDIT_DOMAIN) && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
            && !workspace.isPlatformAdmin(uid) && !workspace.isLegacyOwner(uid)) {
            const classroomWorkspace = await workspace.get(workspaceId || workspace.resolveDomainWorkspaceId(this.domain));
            const member = classroomWorkspace?.status === 'active' && await workspace.getMember(classroomWorkspace._id, uid);
            if (!member || !['owner', 'admin', 'teacher'].includes(member.role)) throw new PermissionError();
        }
        await user.setById(uid, { cppEditorMode });
        this.response.body = { cppEditorMode };
    }
}

class HomeSettingsHandler extends Handler {
    @param('category', Types.Range(['preference', 'account', 'domain']))
    async get({ }, category: string) {
        this.response.template = 'home_settings.html';
        this.response.body = {
            category,
            page_name: `home_${category}`,
            current: this.user,
        };
        if (category === 'preference') {
            this.response.body.settings = setting.PREFERENCE_SETTINGS;
        } else if (category === 'account') {
            this.response.body.settings = setting.ACCOUNT_SETTINGS;
        } else if (category === 'domain') {
            this.response.body.settings = setting.DOMAIN_USER_SETTINGS;
        } else throw new NotFoundError(category);
    }

    async post(args: any) {
        const $set = {};
        const booleanKeys = args.booleanKeys || {};
        delete args.booleanKeys;
        const setter = args.category === 'domain'
            ? (s) => domain.setUserInDomain(args.domainId, this.user._id, s)
            : (s) => user.setById(this.user._id, s);
        const settings = args.category === 'domain' ? setting.DOMAIN_USER_SETTINGS_BY_KEY : setting.SETTINGS_BY_KEY;
        for (const key in args) {
            const val = set(settings[key], key, args[key]);
            if (val !== undefined) $set[key] = val;
        }
        for (const key in booleanKeys) {
            if (args[key] || settings[key]?.type !== 'boolean') continue;
            const val = set(settings[key], key, false);
            if (val !== undefined) $set[key] = val;
        }
        // Saving an unrelated preference must not override an earned editor theme.
        if (args.category === 'preference' && $set['scratchpadTheme'] && $set['scratchpadTheme'] !== this.user.scratchpadTheme) {
            $set['editorThemeLegacyAfter'] = Date.now();
        }
        if (Object.keys($set).length) await setter($set);
        if (args.viewLang && args.viewLang !== this.session.viewLang) this.session.viewLang = '';
        this.back();
    }
}

class HomeAvatarHandler extends Handler {
    noCheckPermView = true;

    @param('avatar', Types.String, true)
    async post({ }, input: string) {
        if (input) {
            if (!validate(input)) throw new ValidationError('avatar');
            await user.setById(this.user._id, { avatar: input });
        } else if (this.request.files.file) {
            const file = this.request.files.file;
            if (file.size > 8 * 1024 * 1024) throw new ValidationError('file');
            const ext = path.extname(file.originalFilename).toLowerCase();
            if (!['.jpg', '.jpeg', '.png'].includes(ext)) throw new ValidationError('file');
            await storage.put(`user/${this.user._id}/.avatar${ext}`, file.filepath, this.user._id);
            // TODO: cached avatar
            await user.setById(this.user._id, { avatar: `url:/file/${this.user._id}/.avatar${ext}` });
        } else throw new ValidationError('avatar');
        this.back();
    }
}

class UserChangemailWithCodeHandler extends Handler {
    @param('code', Types.String)
    async get(domainId: string, code: string) {
        const tdoc = await token.get(code, token.TYPE_CHANGEMAIL);
        if (!tdoc || tdoc.uid !== this.user._id) {
            throw new InvalidTokenError(token.TYPE_TEXTS[token.TYPE_CHANGEMAIL], code);
        }
        const udoc = await user.getByEmail(domainId, tdoc.email);
        if (udoc) throw new UserAlreadyExistError(tdoc.email);
        await Promise.all([
            user.setEmail(this.user._id, tdoc.email),
            token.del(code, token.TYPE_CHANGEMAIL),
        ]);
        this.response.redirect = this.url('home_security');
    }
}

class HomeDomainHandler extends Handler {
    @query('all', Types.Boolean)
    async get({ }, all: boolean) {
        let ddocs: DomainDoc[] = [];
        const role: Record<string, string> = {};
        if (!all) {
            ddocs = this.user.domains;
        } else {
            this.checkPriv(PRIV.PRIV_VIEW_ALL_DOMAIN);
            ddocs = await domain.getMulti().toArray();
        }
        const canManage = Object.fromEntries((await teacherManagedDomains(this)).map(d => [d._id, true]));
        if (this.user.hasPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN)) {
            for (const ddoc of ddocs) role[ddoc._id] = 'root';
        } else {
            await Promise.all(ddocs.map(async (ddoc) => {
                const udoc = await user.getById(ddoc._id, this.user._id);
                role[ddoc._id] = udoc.role;
            }));
        }
        this.response.template = 'home_domain.html';
        this.response.body = { ddocs, canManage, role };
    }

    @param('id', Types.DomainId)
    @param('star', Types.Boolean)
    async postStar({ }, id: string) {
        if (!this.user.domains.some((ddoc) => ddoc._id === id)) throw new NotFoundError(id);
        // Joined domains are automatically pinned, including requests from older clients.
        this.back({ star: true });
    }

    @param('id', Types.DomainId)
    async postLeave({ }, id: string) {
        if (id === 'system') throw new BadRequestError();
        const ddoc = await domain.get(id);
        if (!ddoc) throw new NotFoundError(id);
        await withDomainMembershipRemoval([this.user._id], [id], async () => {
            await domain.setJoin(id, this.user._id, false);
        }, 'id');
        this.back();
    }
}

class HomeDomainCreateHandler extends Handler {
    async get() {
        this.response.template = 'domain_create.html';
    }

    @param('id', Types.DomainId)
    @param('name', Types.Title)
    @param('bulletin', Types.Content)
    @param('avatar', Types.Content, true)
    @param('domainType', Types.Range(DOMAIN_TYPES), true)
    // eslint-disable-next-line ts/no-shadow
    async post(_: string, id: string, name: string, bulletin: string, avatar: string, domainType: DomainType = 'oj') {
        const doc = await domain.get(id);
        if (doc) throw new DomainAlreadyExistsError(id);
        avatar ||= this.user.avatar || `gravatar:${this.user.mail}`;
        const domainId = await domain.add(id, this.user._id, name, bulletin, undefined, domainType);
        await Promise.all([
            domain.edit(domainId, { avatar }),
            domain.setUserRole(domainId, this.user._id, 'root'),
        ]);
        this.response.redirect = this.url(domainType === 'scratch' ? 'scratch_main' : 'manage_domains', { domainId });
        this.response.body = { domainId };
    }
}

class HomeMessagesHandler extends Handler {
    async get() {
        // TODO(iceboy): projection, pagination.
        const messages = await message.getByUser(this.user._id);
        const uids = new Set<number>([
            ...messages.map((mdoc) => mdoc.from),
            ...messages.flatMap((mdoc) => mdoc.to),
        ]);
        const udict = await user.getList('system', Array.from(uids));
        // TODO(twd2): improve here:
        const parsed = {};
        for (const m of messages) {
            const raw = m.from === this.user._id ? m.to : m.from;
            const targetArr = Array.isArray(raw) ? raw : [raw];
            for (const target of targetArr) {
                parsed[target] ||= {
                    _id: target,
                    udoc: { ...udict[target], avatarUrl: avatar(udict[target].avatar) },
                    messages: [],
                };
                parsed[target].messages.push(m);
            }
        }
        await user.setById(this.user._id, { unreadMsg: 0 });
        this.response.body = { messages: parsed };
        this.response.template = 'home_messages.html';
    }

    @param('uid', Types.Int)
    @param('content', Types.Content)
    async postSend({ }, uid: number, content: string) {
        this.checkPriv(PRIV.PRIV_SEND_MESSAGE);
        const udoc = await user.getById('system', uid);
        if (!udoc) throw new UserNotFoundError(uid);
        if (udoc.avatar) udoc.avatarUrl = avatar(udoc.avatar);
        const mdoc = await message.send(this.user._id, uid, content, message.FLAG_UNREAD);
        this.back({ mdoc, udoc });
    }

    @param('messageId', Types.ObjectId)
    async postDeleteMessage({ }, messageId: ObjectId) {
        const msg = await message.get(messageId);
        if (msg.from === this.user._id) await message.del(messageId);
        else throw new PermissionError();
        this.back();
    }
}

export const inject = { geoip: { required: false }, oauth: {} };
export async function apply(ctx: Context) {
    ctx.on('record/change', invalidatePersonalAcGrowth);
    ctx.Route('homepage', '/', HomeHandler);
    ctx.Route('badge_honor_wall', '/badge-honor-wall', BadgeHonorWallHandler, PERM.PERM_VIEW_RANKING);
    ctx.Route('image_warmup', '/image-warmup', ImageWarmupHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('background_video_warmup', '/background-video-warmup', BackgroundVideoWarmupHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_poster_image', '/home/poster', HomePosterImageHandler);
    ctx.Route('home_background_video', '/home/video', HomeBackgroundVideoHandler);
    ctx.Route('home_background_video_poster', '/home/video-poster', HomeBackgroundVideoPosterHandler);
    ctx.Route('service_worker_config', '/service-worker-config', ServiceWorkerConfigHandler);
    ctx.Route('point_lottery_prize_image', '/lottery/prize/:filename', PointLotteryPrizeImageHandler);
    ctx.Route('point_lottery_draw', '/lottery/draw', PointLotteryDrawHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('point_lottery_badge_choice', '/lottery/badge-choice', PointLotteryBadgeChoiceHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_security', '/home/security', HomeSecurityHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_changemail_with_code', '/home/changeMail/:code', UserChangemailWithCodeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_settings', '/home/settings/:category', HomeSettingsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teacher_quick_settings', '/home/teacher-quick-settings', TeacherQuickSettingsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_profile', '/home/profile', HomeProfileHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_profile_password', '/home/profile/password', HomeProfilePasswordHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_avatar', '/home/avatar', HomeAvatarHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_domain', '/home/domain', HomeDomainHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('home_domain_create', '/home/domain/create', HomeDomainCreateHandler, PRIV.PRIV_CREATE_DOMAIN);
    ctx.Route('home_messages', '/home/messages', HomeMessagesHandler, PRIV.PRIV_USER_PROFILE);
    ctx.worker.addHandler(POINT_LOTTERY_BADGE_EXPIRY_TASK, async (task) => {
        await expirePointLotteryBadgeGrant(ctx, task);
    });
    ctx.worker.addHandler(POINT_LOTTERY_BADGE_EXPIRY_SWEEP_TASK, async () => {
        await expireDuePointLotteryBadgeGrants(ctx);
    });
    if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
        const task = { type: 'schedule', subType: POINT_LOTTERY_BADGE_EXPIRY_SWEEP_TASK };
        if (!await ScheduleModel.count(task)) {
            await ScheduleModel.add({
                ...task,
                executeAfter: new Date(Date.now() + 5 * 60 * 1000),
                interval: [5, 'minutes'],
            });
        }
    }

    async function notifyMessage(uid: number[], mdoc: any, h) {
        const udoc = (await user.getById('system', mdoc.from))!;
        return {
            operation: 'event',
            channels: uid.map((u) => `message:${u}`),
            payload: { udoc: { ...udoc.serialize(h) as any, avatarUrl: avatar(udoc.avatar, 128) }, mdoc },
        };
    }

    ctx.on('subscription/init', (h, privileged) => {
        if (!privileged) return;
        h.ctx.on('user/message', async (uid, mdoc) => {
            h.send(await notifyMessage(uid, mdoc, h));
        });
    });

    ctx.on('subscription/enable', (channel, h, privileged) => {
        if (!channel.startsWith('message:') || privileged) return;
        const uid = +channel.split(':')[1];
        h.ctx.on('user/message', async (uids, mdoc) => {
            if (!uids.includes(uid)) return;
            h.send(await notifyMessage([uid], mdoc, h));
        });
    });

    ctx.on('subscription/subscribe', (channel, udoc) => { // eslint-disable-line consistent-return
        if (channel === 'message' && udoc.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            return {
                ok: true,
                channel: `message:${udoc._id}`,
            };
        }
    });
}
