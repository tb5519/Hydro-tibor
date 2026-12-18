import { readFile } from 'fs/promises';
import path from 'path';
import { load } from 'js-yaml';
import type { Dictionary } from 'lodash';
import Schema from 'schemastery';
import { Time } from '@hydrooj/utils';
import type { Context } from '../context';
import {
    CannotDeleteSystemDomainError, CsrfTokenError, DomainJoinAlreadyMemberError, DomainJoinForbiddenError, ForbiddenError,
    InvalidJoinInvitationCodeError, NotFoundError, OnlyOwnerCanDeleteDomainError, PermissionError,
    RoleAlreadyExistError, UserNotFoundError, ValidationError,
} from '../error';
import type { DomainDoc } from '../interface';
import { tryRedirectAsset } from '../lib/asset_delivery';
import { setMediaCacheHeaders } from '../lib/media_cache';
import avatar from '../lib/avatar';
import {
    BACKGROUND_VIDEO_MAX_SIZE, deleteBackgroundVideo, isBackgroundVideoPath, storeBackgroundVideo,
} from '../lib/background_video';
import { createClassroomStudent, hasStudentUsernameSession, renameClassroomStudent } from '../lib/classroom_student';
import {
    createDomainAvatarTarget, DOMAIN_AVATAR_MAX_SIZE, domainAvatarPath, isOwnedDomainAvatarPath, normalizeDomainAvatar,
} from '../lib/domain_avatar';
import { withDomainMembershipRemoval } from '../lib/domain_membership';
import { getDomainRankingMode } from '../lib/domain_ranking';
import { isScratchDomain } from '../lib/domain_type';
import { isPublicHomePosterPath } from '../lib/decorative_image_access';
import { canManageAnyDomain, canOpenNativeDomainTools, teacherManagedDomains } from '../lib/teacher_domains';
import { getHomePosterConfig } from '../lib/home_poster';
import { getSharedRankingSnapshot, SharedRankingRow } from '../lib/shared_ranking';
import { DOMAIN_PERMISSION_PLACEHOLDER_INDEX, PERM, PERMS_BY_FAMILY, PRIV } from '../model/builtin';
import * as discussion from '../model/discussion';
import domain from '../model/domain';
import MessageModel from '../model/message';
import * as oplog from '../model/oplog';
import { DOMAIN_SETTINGS, DOMAIN_SETTINGS_BY_KEY } from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import user from '../model/user';
import workspace from '../model/workspace';
import { getBadgeIconUrl } from '../lib/badge_image';
import {
    Handler, Mutation, param, Query, query, requireSudo, Types,
} from '../service/server';
import { log2 } from '../utils';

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

function cloneUserForDisplay(udoc: any) {
    if (!udoc) return udoc;
    return Object.assign(Object.create(Object.getPrototypeOf(udoc)), udoc);
}

type SharedRankingDisplayRow = SharedRankingRow & {
    udoc?: any;
};

async function getSharedRankingRows(ctx: Context, currentUser: any, currentDomainId: string, page: number, pageSize: number) {
    const rows: SharedRankingDisplayRow[] = (await getSharedRankingSnapshot()).map((row) => ({ ...row, rpInfo: { ...row.rpInfo } }));

    const pagedRows = rows.slice((page - 1) * pageSize, page * pageSize);
    const uids = Array.from(new Set([
        ...pagedRows.map((row) => row.uid),
        ...rows.filter((row) => row.uid === currentUser?._id).map((row) => row.uid),
    ]));
    const rawUdict = await user.getList(currentDomainId, uids);
    const udict = {};
    for (const uid in rawUdict) udict[uid] = cloneUserForDisplay(rawUdict[uid]);
    const displayCurrentUser = cloneUserForDisplay(currentUser);
    const currentDomain = await domain.get(currentDomainId);
    const badgeDomainId = workspace.resolveDomainWorkspaceId(currentDomain) === workspace.LEGACY_WORKSPACE_ID
        ? undefined
        : currentDomainId;
    await attachOwnedBadges(ctx, [displayCurrentUser, ...Object.values(udict)], currentDomainId, badgeDomainId);
    for (const row of rows) {
        const udoc = udict[row.uid];
        if (!udoc) continue;
        udoc.rp = row.totalRp;
        udoc.nAccept = row.totalAccept;
        udoc.nSubmit = row.totalSubmit;
        udoc.rank = row.rank;
        udoc.level = row.level;
        udoc.rpInfo = row.rpInfo;
        row.udoc = udoc;
    }
    const currentRow = rows.find((row) => row.uid === currentUser?._id);
    if (currentRow) {
        displayCurrentUser.rp = currentRow.totalRp;
        displayCurrentUser.nAccept = currentRow.totalAccept;
        displayCurrentUser.nSubmit = currentRow.totalSubmit;
        displayCurrentUser.rank = currentRow.rank;
        displayCurrentUser.level = currentRow.level;
        displayCurrentUser.rpInfo = currentRow.rpInfo;
    }
    return {
        udocs: pagedRows.map((row) => row.udoc).filter(Boolean),
        upcount: Math.floor((rows.length + pageSize - 1) / pageSize),
        ucount: rows.length,
        currentUser: displayCurrentUser,
    };
}

/** Ranking reads use persisted user aggregates, never rescan problem results. */
export async function getRankingPage(handler: Handler, domainId: string, page: number, pageSize: number) {
    if (getDomainRankingMode(handler.domain) === 'all') {
        const result = await getSharedRankingRows(handler.ctx, handler.user, domainId, page, pageSize);
        handler.user = result.currentUser;
        return { udocs: result.udocs, upcount: result.upcount, ucount: result.ucount, page, rankingMode: 'all', pageSize };
    }
    const filter = { uid: { $gt: 1 }, rp: { $gt: 0 }, join: true };
    const [dudocs, ucount, current] = await Promise.all([
        domain.getMultiUserInDomain(domainId, filter).sort({ rp: -1, nAccept: -1, nSubmit: 1, uid: 1 })
            .skip((page - 1) * pageSize).limit(pageSize).toArray(),
        domain.collUser.countDocuments({ domainId, ...filter }),
        handler.user._id > 1 ? domain.collUser.findOne({ domainId, uid: handler.user._id }) : Promise.resolve(null),
    ]);
    const udict = await user.getList(domainId, dudocs.map((dudoc) => dudoc.uid));
    const udocs = dudocs.map((dudoc) => {
        const udoc = cloneUserForDisplay(udict[dudoc.uid]);
        if (!udoc) return null;
        Object.assign(udoc, {
            rp: dudoc.rp, nAccept: dudoc.nAccept, nSubmit: dudoc.nSubmit,
            rank: dudoc.rank, level: dudoc.level, rpInfo: dudoc.rpInfo || {},
        });
        return udoc;
    }).filter(Boolean);
    handler.user = cloneUserForDisplay(handler.user);
    if (current) Object.assign(handler.user, {
        rp: current.rp, nAccept: current.nAccept, nSubmit: current.nSubmit,
        rank: current.rank, level: current.level, rpInfo: current.rpInfo || {},
    });
    const badgeDomainId = workspace.resolveDomainWorkspaceId(handler.domain) === workspace.LEGACY_WORKSPACE_ID
        ? undefined : domainId;
    await attachOwnedBadges(handler.ctx, [handler.user, ...udocs], domainId, badgeDomainId);
    return { udocs, ucount, upcount: Math.ceil(ucount / pageSize), page, pageSize, rankingMode: 'single' };
}

class DomainRankHandler extends Handler {
    @query('page', Types.PositiveInt, true)
    async get(domainId: string, page = 1) {
        this.UiContext.rankingLiveUrl = this.url('ranking_live');
        this.UiContext.rankingLiveSocket = this.url('ranking_live_conn');
        this.response.template = 'ranking.html';
        this.response.body = await getRankingPage(this, domainId, page, system.get('pagination.ranking') || 100);
    }
}

class ManageHandler extends Handler {
    async prepare({ domainId }) {
        if (domainId !== this.domain._id) throw new ValidationError('domainId');
        this.checkPerm(PERM.PERM_EDIT_DOMAIN);
        this.domain = await domain.get(domainId);
    }
}

const DOMAIN_RANKING_MODES = ['single', 'all'];
const DOMAIN_POSTER_MAX_SIZE = 8 * 1024 * 1024;
const DOMAIN_POSTER_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const DOMAIN_NAVIGATION_ITEMS = [
    'problem_mistake', 'training_main', 'contest_main', 'homework_main', 'record_main', 'ranking',
] as const;
type DomainNavigationItem = typeof DOMAIN_NAVIGATION_ITEMS[number];

class DomainRankingSettingHandler extends ManageHandler {
    async get() {
        this.response.template = 'domain_ranking_setting.html';
        this.response.body = {
            domain: this.domain,
            mode: getDomainRankingMode(this.domain),
        };
    }

    @param('mode', Types.Range(DOMAIN_RANKING_MODES))
    async post(domainId: string, mode: 'single' | 'all') {
        await domain.edit(domainId, { rankingMode: mode });
        this.response.redirect = this.url('domain_ranking_setting', { query: { saved: 1 } });
    }
}

class DomainHomePosterHandler extends ManageHandler {
    protected async savePosterFields(fields: Record<string, string>, settings: Partial<DomainDoc> = {}) {
        const domainId = this.posterDomain._id;
        const legacy = getHomePosterConfig({ _id: domainId });
        // Migrate only legacy representations. Another request may already have
        // saved an image or video while this upload was reaching object storage.
        await domain.coll.updateOne({ _id: domainId, $expr: { $ne: [{ $type: '$homePoster' }, 'object'] } }, [{
            $set: { homePoster: { $cond: [
                { $eq: [{ $type: '$homePoster' }, 'string'] },
                { image: '$homePoster' },
                { $literal: Object.fromEntries(Object.entries(legacy).filter(([, value]) => value !== undefined)) },
            ] } },
        }]);
        // Keep domain hooks/cache invalidation and change only the edited medium.
        return domain.edit(domainId, { ...settings, ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [`homePoster.${key}`, value])) });
    }

    protected selectedDomain?: DomainDoc;

    protected get posterDomain() { return this.selectedDomain || this.domain; }

    protected async posterSaved(cleared = false) {
        const url = this.url('domain_home_poster', { query: cleared ? { cleared: 1 } : { saved: 1 } });
        if (this.request.json || `${this.request.headers?.accept || ''}`.includes('application/json')) {
            this.response.type = 'application/json';
            this.response.body = { success: true, url };
        } else this.response.redirect = url;
    }

    protected posterConfig(ddoc: DomainDoc) {
        const config = getHomePosterConfig(ddoc);
        if (config.storagePath) {
            config.image = this.url('home_poster_image', {
                domainId: ddoc._id, query: { v: config.updatedAt || '' },
            });
        }
        if (config.videoPath) config.video = this.url('home_background_video', { domainId: ddoc._id, query: { v: config.videoUpdatedAt || '' } });
        if (config.videoPosterPath) config.videoPoster = this.url('home_background_video_poster', { domainId: ddoc._id, query: { v: config.videoUpdatedAt || '' } });
        return config;
    }

    @param('saved', Types.Int, true)
    @param('cleared', Types.Int, true)
    async get(domainId: string, saved = 0, cleared = 0) {
        const config = this.posterConfig(this.posterDomain);
        this.response.template = 'domain_home_poster.html';
        this.response.body = {
            domain: this.posterDomain,
            config,
            saved,
            cleared,
            recommendedRatio: '18:5',
            recommendedSize: '2160 x 600',
            videoMaxSizeMb: BACKGROUND_VIDEO_MAX_SIZE / 1024 / 1024,
        };
    }

    @param('layout', Types.Range(['banner', 'popout']))
    async postSaveLayout(domainId: string, layout: 'banner' | 'popout') {
        // Validate here as well so direct/internal calls cannot persist an unknown mode.
        if (!['banner', 'popout'].includes(layout)) throw new ValidationError('layout');
        await this.savePosterFields({ layout });
        await this.posterSaved();
    }

    @param('operation', Types.String)
    async postUpload() {
        const domainId = this.posterDomain._id;
        const file = this.request.files?.file;
        if (!file || file.size > DOMAIN_POSTER_MAX_SIZE) throw new ValidationError('poster');
        const ext = path.extname(file.originalFilename || '').toLowerCase();
        if (!DOMAIN_POSTER_EXTS.includes(ext)) throw new ValidationError('poster');

        const oldConfig = getHomePosterConfig(this.posterDomain);
        const filename = `home-poster-${Date.now()}${ext}`;
        const storagePath = `domain/${domainId}/${filename}`;
        await storage.put(storagePath, file.filepath, this.user._id);
        const updatedAt = new Date().toISOString();
        try {
            await this.savePosterFields({
                image: this.url('home_poster_image', { domainId, query: { v: updatedAt } }),
                storagePath,
                updatedAt,
            });
        } catch (error) {
            await storage.del([storagePath], this.user._id).catch(() => undefined);
            throw error;
        }
        if (isPublicHomePosterPath(domainId, oldConfig.storagePath) && oldConfig.storagePath !== storagePath) {
            storage.del([oldConfig.storagePath], this.user._id).catch(() => undefined);
        }
        await this.posterSaved();
    }

    @param('operation', Types.String)
    async postClear() {
        const oldConfig = getHomePosterConfig(this.posterDomain);
        await this.savePosterFields({ image: '', storagePath: '', updatedAt: '' });
        if (isPublicHomePosterPath(this.posterDomain._id, oldConfig.storagePath)) {
            storage.del([oldConfig.storagePath], this.user._id).catch(() => undefined);
        }
        await this.posterSaved(true);
    }

    @param('operation', Types.String)
    async postUploadVideo() {
        const domainId = this.posterDomain._id;
        const oldConfig = getHomePosterConfig(this.posterDomain);
        const prefix = `domain/${domainId}/home-video`;
        const uploaded = await storeBackgroundVideo(this.request.files?.file, this.request.files?.poster, this.user._id, prefix);
        try {
            await this.savePosterFields({
                ...uploaded,
                video: this.url('home_background_video', { domainId, query: { v: uploaded.videoUpdatedAt } }),
                videoPoster: this.url('home_background_video_poster', { domainId, query: { v: uploaded.videoUpdatedAt } }),
            });
        } catch (error) {
            await deleteBackgroundVideo([uploaded.videoPath, uploaded.videoPosterPath], this.user._id).catch(() => undefined);
            throw error;
        }
        const oldPaths = [
            isBackgroundVideoPath(prefix, oldConfig.videoPath) ? oldConfig.videoPath : null,
            isBackgroundVideoPath(prefix, oldConfig.videoPosterPath, true) ? oldConfig.videoPosterPath : null,
        ].filter((value): value is string => !!value);
        await deleteBackgroundVideo(oldPaths, this.user._id).catch(() => undefined);
        await this.posterSaved();
    }

    @param('operation', Types.String)
    async postClearVideo() {
        const domainId = this.posterDomain._id;
        const oldConfig = getHomePosterConfig(this.posterDomain);
        await this.savePosterFields({ video: '', videoPath: '', videoPoster: '', videoPosterPath: '', videoUpdatedAt: '' });
        const prefix = `domain/${domainId}/home-video`;
        await deleteBackgroundVideo([
            isBackgroundVideoPath(prefix, oldConfig.videoPath) ? oldConfig.videoPath : null,
            isBackgroundVideoPath(prefix, oldConfig.videoPosterPath, true) ? oldConfig.videoPosterPath : null,
        ].filter((value): value is string => !!value), this.user._id).catch(() => undefined);
        await this.posterSaved(true);
    }
}

class DomainNavigationSettingHandler extends ManageHandler {
    @param('saved', Types.Int, true)
    async get(domainId: string, saved = 0) {
        this.response.template = 'domain_navigation_setting.html';
        this.response.body = {
            domain: this.domain,
            saved,
            items: DOMAIN_NAVIGATION_ITEMS.map((id) => ({
                id,
                visible: this.domain.navVisibility?.[id] !== false,
            })),
        };
    }

    async post(args) {
        const navVisibility = Object.fromEntries(DOMAIN_NAVIGATION_ITEMS.map((id) => [
            id,
            args[`show_${id}`] === 'on',
        ])) as Record<DomainNavigationItem, boolean>;
        await domain.edit(args.domainId, { navVisibility });
        this.response.redirect = this.url('domain_navigation_setting', { query: { saved: 1 } });
    }
}

class ManageDomainsHandler extends DomainHomePosterHandler {
    noCheckPermView = true;
    private choices: Awaited<ReturnType<typeof teacherManagedDomains>>;

    async prepare(args) {
        if (args.domainId !== this.domain._id || this.request.body?.targetDomain !== undefined) throw new ValidationError('domainId');
        this.response.addHeader('Cache-Control', 'private, no-store');
        const post = this.request.method.toLowerCase() === 'post';
        if (post) {
            const source = this.request.headers.origin || this.request.headers.referer;
            try {
                if (typeof source !== 'string' || new URL(source).host !== this.request.host) throw new CsrfTokenError();
            } catch {
                throw new CsrfTokenError();
            }
        }
        this.choices = await teacherManagedDomains(this);
        const id = this.request.query.targetDomain;
        if (id !== undefined && (typeof id !== 'string' || !id)) throw new ValidationError('targetDomain');
        const exact = this.choices.find(d => d._id === (id ?? this.domain._id));
        const selected = exact || (!post && id === undefined
            && (this.choices.find(d => d._id === this.user.defaultDomain) || this.choices[0]));
        if (!selected) throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
        this.selectedDomain = await domain.get(selected._id);
        if (!this.selectedDomain) throw new NotFoundError('Domain');
        if (post && isScratchDomain(this.selectedDomain) && !['save_settings', 'upload_avatar'].includes(args.operation)) {
            throw new NotFoundError('OJ');
        }
    }

    async get() {
        const roles = (await domain.getRoles(this.selectedDomain)).map((role) => role._id);
        this.response.template = 'manage_domains.html';
        this.response.body = {
            actionUrl: this.url('manage_domains', { query: { targetDomain: this.selectedDomain._id } }),
            avatarUploadUrl: this.url('manage_domains', { query: { targetDomain: this.selectedDomain._id } }),
            domain: this.selectedDomain, domains: this.choices, isScratch: isScratchDomain(this.selectedDomain),
            scratchCommunityEnabled: this.selectedDomain.scratchCommunityEnabled !== false,
            showNativeTools: await canOpenNativeDomainTools(this, this.selectedDomain),
            config: this.posterConfig(this.selectedDomain), mode: getDomainRankingMode(this.selectedDomain),
            items: DOMAIN_NAVIGATION_ITEMS.map((id) => ({ id, visible: this.selectedDomain.navVisibility?.[id] !== false })),
            enabled: !!domain.getJoinSettings(this.selectedDomain, roles), invitationCode: this.selectedDomain._join?.code || '',
            saved: this.request.query.saved === '1',
        };
    }

    protected async posterSaved() {
        const url = this.url('manage_domains', { query: { targetDomain: this.selectedDomain._id, saved: 1 } });
        if (this.request.json || `${this.request.headers.accept || ''}`.includes('application/json')) {
            this.response.type = 'application/json';
            const current = await domain.coll.findOne({ _id: this.selectedDomain._id }, { projection: { homePoster: 1 } });
            this.response.body = { success: true, url, config: this.posterConfig(current) };
        } else this.response.redirect = url;
    }

    async postUploadAvatar() {
        await updateDomainAvatar(this, this.selectedDomain);
    }

    async postSaveSettings() {
        const body = this.request.body;
        const current = this.selectedDomain;
        const readText = (key: string, max: number, previous = '') => {
            const value = body[key];
            if (typeof value !== 'string' || (value.length > max && value !== previous)) throw new ValidationError(key);
            return value === previous ? value : value.trim();
        };
        const checked = (key: string) => {
            if (![undefined, 'on', true, false].includes(body[key])) throw new ValidationError(key);
            return body[key] === 'on' || body[key] === true;
        };
        const name = readText('name', 100, current.name);
        if (!name.trim()) throw new ValidationError('name');
        const fields: Partial<DomainDoc> = {};
        const bulletin = readText('bulletin', 20000, current.bulletin);
        if (name !== current.name) fields.name = name;
        if (bulletin !== (current.bulletin || '')) fields.bulletin = bulletin;
        const allowed = checked('enabled');
        const code = readText('invitationCode', 64, current._join?.code);
        const roles = (await domain.getRoles(current)).map((role) => role._id);
        // Editing the name of an old classroom must keep its existing admission role and expiry.
        if (allowed !== !!domain.getJoinSettings(current, roles) || code !== (current._join?.code || '')) {
            fields._join = { method: allowed ? (code ? domain.JOIN_METHOD_CODE : domain.JOIN_METHOD_ALL) : domain.JOIN_METHOD_NONE,
                role: 'default', expire: null, code };
        }
        let posterChanges: Record<string, string> = {};
        if (isScratchDomain(current)) {
            const showCommunity = checked('scratchCommunityEnabled');
            if (showCommunity !== (current.scratchCommunityEnabled !== false)) fields.scratchCommunityEnabled = showCommunity;
        } else {
            if (!DOMAIN_RANKING_MODES.includes(body.mode)) throw new ValidationError('mode');
            if (!['banner', 'popout'].includes(body.layout)) throw new ValidationError('layout');
            if (body.mode !== getDomainRankingMode(current)) fields.rankingMode = body.mode;
            const navigation = Object.fromEntries(DOMAIN_NAVIGATION_ITEMS.map((id) => [id, checked(`show_${id}`)]));
            if (DOMAIN_NAVIGATION_ITEMS.some((id) => navigation[id] !== (current.navVisibility?.[id] !== false))) {
                fields.navVisibility = { ...current.navVisibility, ...navigation };
            }
            const poster = getHomePosterConfig(current);
            const edits = { layout: body.layout, title: readText('title', 80, poster.title), subtitle: readText('subtitle', 180, poster.subtitle) };
            posterChanges = Object.fromEntries(Object.entries(edits).filter(([key, value]) => value !== (poster[key] || '')));
        }
        if (Object.keys(posterChanges).length) await this.savePosterFields(posterChanges, fields);
        else if (Object.keys(fields).length) await domain.edit(current._id, fields);
        await this.posterSaved();
    }
}

export class DomainScratchCommunitySettingHandler extends ManageHandler {
    async prepare(args) {
        // Query/body fields are merged into args before permission loading.
        // Keep this setting bound to the domain resolved from the request URL.
        if (args.domainId !== this.domain._id) throw new ValidationError('domainId');
        await super.prepare(args);
        if (!isScratchDomain(this.domain)) throw new NotFoundError('Scratch 域');
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (this.request.method.toLowerCase() === 'post') {
            const source = this.request.headers.origin || this.request.headers.referer;
            try {
                if (typeof source !== 'string' || new URL(source).host !== this.request.host) throw new CsrfTokenError();
            } catch {
                throw new CsrfTokenError();
            }
        }
    }

    async get() {
        this.response.template = 'domain_scratch_community.html';
        this.response.body = {
            domain: this.domain,
            enabled: this.domain.scratchCommunityEnabled !== false,
            saved: this.request.query.saved === '1',
        };
    }

    async post(args) {
        const { enabled } = args;
        if (![undefined, 'on', 'off', 'true', 'false', '1', '0', true, false, 1, 0].includes(enabled)) {
            throw new ValidationError('enabled');
        }
        await domain.edit(this.domain._id, { scratchCommunityEnabled: ['on', 'true', '1', true, 1].includes(enabled) });
        this.response.redirect = this.url('domain_scratch_community', { query: { saved: 1 } });
    }
}

class DomainEditHandler extends ManageHandler {
    async get() {
        this.response.template = 'domain_edit.html';
        this.response.body = { current: this.domain, settings: DOMAIN_SETTINGS };
    }

    async post(args) {
        if (args.operation) return;
        const $set = {};
        const booleanKeys = args.booleanKeys || {};
        delete args.booleanKeys;
        for (const key in booleanKeys) if (!args[key]) $set[key] = false;
        for (const key in args) {
            if (DOMAIN_SETTINGS_BY_KEY[key]) $set[key] = args[key];
        }
        await domain.edit(args.domainId, $set);
        this.response.redirect = this.url('domain_dashboard');
    }
}

async function updateDomainAvatar(handler: Handler, selected: DomainDoc) {
    const domainId = selected._id;
    const file = handler.request.files?.file;
    if (!file || !file.size || file.size > DOMAIN_AVATAR_MAX_SIZE) throw new ValidationError('avatar');
    const data = normalizeDomainAvatar(await readFile(file.filepath));
    const { storagePath, avatarUrl } = createDomainAvatarTarget(domainId);
    await storage.put(storagePath, data, handler.user._id);
    try {
        await domain.edit(domainId, { avatar: `url:${avatarUrl}`, avatarStoragePath: storagePath });
    } catch (error) {
        await storage.del([storagePath], handler.user._id).catch(() => undefined);
        throw error;
    }
    const oldPath = selected.avatarStoragePath;
    if (isOwnedDomainAvatarPath(domainId, oldPath)) storage.del([oldPath], handler.user._id).catch(() => undefined);
    handler.response.body = { avatar: `url:${avatarUrl}`, avatarUrl };
}

class DomainAvatarUploadHandler extends ManageHandler {
    async prepare() {
        this.checkPerm(PERM.PERM_EDIT_DOMAIN);
    }

    async post() {
        await updateDomainAvatar(this, this.domain);
    }
}

class DomainAvatarImageHandler extends Handler {
    noCheckPermView = true;

    @param('filename', Types.String)
    async get({ }, filename: string) {
        const target = domainAvatarPath(this.domain._id, filename);
        const meta = await storage.getMeta(target);
        if (!meta) throw new NotFoundError('avatar');
        if (await tryRedirectAsset(this, { path: target, meta: { ...meta, 'Content-Type': 'image/png' } })) return;
        this.response.body = await storage.get(target, undefined, meta);
        this.response.type = 'image/png';
        this.response.addHeader('Cache-Control', 'public, max-age=604800, immutable');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        setMediaCacheHeaders(this, { path: target, meta: { ...meta, 'Content-Type': 'image/png' } });
    }
}

class DomainDashboardHandler extends ManageHandler {
    async get() {
        const owner = await user.getById(this.domain._id, this.domain.owner);
        this.response.template = 'domain_dashboard.html';
        const workspaceDomains = this.domain.workspaceId
            ? await workspace.getDomains(this.domain.workspaceId)
            : [];
        this.response.body = {
            domain: this.domain,
            owner,
            canDeleteDomain: !this.domain.workspaceId || workspaceDomains.length > 1,
        };
    }

    async postInitDiscussionNode({ domainId }) {
        if (isScratchDomain(this.domain)) throw new NotFoundError('Discussion');
        const nodes = load(system.get('discussion.nodes'));
        await discussion.flushNodes(domainId);
        for (const category of Object.keys(nodes)) {
            for (const item of nodes[category]) {
                // eslint-disable-next-line no-await-in-loop
                const curr = await discussion.getNode(domainId, item.name);
                // eslint-disable-next-line no-await-in-loop
                if (!curr) await discussion.addNode(domainId, item.name, category, item.pic ? { pic: item.pic } : undefined);
            }
        }
        this.back();
    }

    async postDelete({ domainId }) {
        if (domainId === 'system') throw new CannotDeleteSystemDomainError();
        if (this.domain.owner !== this.user._id) throw new OnlyOwnerCanDeleteDomainError();
        const workspaceId = this.domain.workspaceId;
        const workspaceDomains = workspaceId ? await workspace.getDomains(workspaceId) : [];
        if (workspaceId && workspaceDomains.length <= 1) throw new ForbiddenError();
        const replacementDomain = workspaceDomains.find((item) => item._id !== domainId);
        const affectedUsers = replacementDomain
            ? await domain.collUser.find({ domainId, join: true, uid: { $gt: 1 } })
                .project<{ uid: number }>({ uid: 1 }).toArray()
            : [];
        await Promise.all([
            domain.del(domainId),
            oplog.log(this, 'domain.delete', {}),
        ]);
        if (workspaceId && replacementDomain) {
            const members = await workspace.getMembers(workspaceId);
            const memberRoles = new Map(members.map((item) => [item.uid, item.role]));
            await Promise.all(affectedUsers.map(async ({ uid }) => {
                const role = memberRoles.get(uid);
                await domain.setUserRole(
                    replacementDomain._id,
                    uid,
                    role === 'assistant' || !role ? 'default' : 'root',
                    true, 'workspace',
                );
                const account = await user.coll.findOne({ _id: uid }, { projection: { defaultDomain: 1 } });
                if (account?.defaultDomain === domainId) {
                    await user.setById(uid, { defaultDomain: replacementDomain._id });
                }
            }));
            this.response.redirect = this.url('workspace_dashboard', { workspaceCode: workspaceId });
        } else this.response.redirect = this.url('home_domain', { domainId: 'system' });
    }
}

class DomainUserHandler extends ManageHandler {
    @param('format', Types.Range(['default', 'raw']), true)
    async get({ domainId }, format = 'default') {
        const [dudocs, roles] = await Promise.all([
            domain.collUser.aggregate([
                {
                    $match: {
                        // TODO: add a page to display users who joined but with default role
                        role: {
                            $nin: ['default', 'guest'],
                            $ne: null,
                        },
                        domainId,
                    },
                },
                {
                    $lookup: {
                        from: 'user',
                        let: { uid: '$uid' },
                        pipeline: [
                            {
                                $match: {
                                    $expr: { $eq: ['$_id', '$$uid'] },
                                    priv: { $bitsAllSet: PRIV.PRIV_USER_PROFILE },
                                },
                            },
                            {
                                $project: {
                                    _id: 1,
                                    uname: 1,
                                    avatar: 1,
                                },
                            },
                        ],
                        as: 'user',
                    },
                },
                { $unwind: '$user' },
                {
                    $project: {
                        user: 1,
                        role: 1,
                        join: 1,
                        ...(this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) ? { displayName: 1 } : {}),
                    },
                },
            ]).toArray(),
            domain.getRoles(domainId),
        ]);
        const users = dudocs.map((dudoc) => {
            const u = {
                ...dudoc,
                ...dudoc.user,
            };
            delete u.user;
            return u;
        });
        const rudocs = {};
        for (const role of roles) rudocs[role._id] = users.filter((udoc) => udoc.role === role._id);
        this.response.template = format === 'raw' ? 'domain_user_raw.html' : 'domain_user.html';
        this.response.body = {
            roles, rudocs, domain: this.domain,
        };
    }

    @param('uids', Types.NumericArray)
    async post({ }, uids: number[]) {
        if (uids.includes(this.domain.owner)) throw new ForbiddenError();
    }

    @param('uids', Types.NumericArray)
    @param('role', Types.Role)
    @param('join', Types.Boolean)
    async postSetUsers(domainId: string, uid: number[], role: string, join = false) {
        if (join && !system.get('server.allowInvite')) this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
        await Promise.all([
            domain.setUserRole(domainId, uid, role),
            oplog.log(this, 'domain.setRole', { uid, role, join }),
        ]);
        if (join) await domain.setJoin(domainId, uid, true);
        this.back();
    }

    @param('uids', Types.NumericArray)
    async postKick({ domainId }, uids: number[]) {
        const original = await domain.getMultiUserInDomain(domainId, { uid: { $in: uids } }).toArray();
        const needUpdate = uids.filter((uid) => original.find((i) => i.uid === uid)?.join);
        if (!needUpdate.length) return;
        const target = needUpdate.length > 1 ? needUpdate : needUpdate[0];
        await withDomainMembershipRemoval(needUpdate, [domainId], async () => {
            await Promise.all([
                domain.setJoin(domainId, target, false),
                domain.setUserRole(domainId, target, 'guest'),
            ]);
        });
        await oplog.log(this, 'domain.kick', { uids: needUpdate });
        const msg = JSON.stringify({
            message: 'You have been kicked from domain {0} by {1}.',
            params: [this.domain.name, this.user.uname],
        });
        await Promise.all(needUpdate.map((i) => MessageModel.send(1, i, msg, MessageModel.FLAG_RICHTEXT | MessageModel.FLAG_UNREAD)));
        this.back();
    }
}

class DomainPermissionHandler extends ManageHandler {
    async get({ domainId }) {
        const roles = await domain.getRoles(domainId);
        this.response.template = 'domain_permission.html';
        this.response.body = {
            roles, PERMS_BY_FAMILY, domain: this.domain, log2, placeholderIndex: DOMAIN_PERMISSION_PLACEHOLDER_INDEX,
        };
    }

    async post({ domainId }) {
        const roles = {};
        for (const [role, list] of Object.entries(this.request.body)) {
            if (role === 'root') continue; // root role is not editable
            const perms = Array.isArray(list) ? list
                : (typeof list === 'object' && list)
                    ? Object.values(list) : [list];
            roles[role] = 0n;
            for (const r of perms) {
                if (+r === DOMAIN_PERMISSION_PLACEHOLDER_INDEX) continue;
                roles[role] |= 1n << BigInt(r);
            }
        }
        await Promise.all([
            domain.setRoles(domainId, roles),
            oplog.log(this, 'domain.setRoles', { roles }),
        ]);
        this.back();
    }
}

class DomainRoleHandler extends ManageHandler {
    async get({ domainId }) {
        const roles = await domain.getRoles(domainId, true);
        this.response.template = 'domain_role.html';
        this.response.body = { roles, domain: this.domain };
    }

    @param('role', Types.Role)
    async postAdd(domainId: string, role: string) {
        const roles = await domain.getRoles(this.domain);
        const rdict: Dictionary<any> = {};
        for (const r of roles) rdict[r._id] = r.perm;
        if (rdict[role]) throw new RoleAlreadyExistError(role);
        await Promise.all([
            domain.addRole(domainId, role, rdict.default),
            oplog.log(this, 'domain.addRole', { role }),
        ]);
        this.back();
    }

    @param('roles', Types.ArrayOf(Types.Role))
    async postDelete(domainId: string, roles: string[]) {
        if (new Set(roles).intersection(new Set(['root', 'default', 'guest'])).size > 0) {
            throw new ValidationError('role', null, 'You cannot delete root, default or guest roles');
        }
        await Promise.all([
            domain.deleteRoles(domainId, roles),
            oplog.log(this, 'domain.deleteRoles', { roles }),
        ]);
        this.back();
    }
}

class DomainJoinApplicationsHandler extends ManageHandler {
    async prepare(args) {
        // Permission loading uses the URL domain; never save a body/query override.
        if (args.domainId !== this.domain._id) throw new ValidationError('domainId');
        await super.prepare(args);
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (this.request.method.toLowerCase() === 'post') {
            const source = this.request.headers.origin || this.request.headers.referer;
            try {
                if (typeof source !== 'string' || new URL(source).host !== this.request.host) throw new CsrfTokenError();
            } catch {
                throw new CsrfTokenError();
            }
        }
    }

    async get() {
        const roles = (await domain.getRoles(this.domain)).map((role) => role._id);
        this.response.template = 'domain_join_applications.html';
        this.response.body = {
            domain: this.domain,
            enabled: !!domain.getJoinSettings(this.domain, roles),
            invitationCode: typeof this.domain._join?.code === 'string' ? this.domain._join.code : '',
            saved: this.request.query.saved === '1',
        };
    }

    async post() {
        const { enabled, invitationCode = '' } = this.request.body;
        if (![undefined, 'on', 'off', 'true', 'false', '1', '0', true, false, 1, 0].includes(enabled)) {
            throw new ValidationError('enabled');
        }
        if (typeof invitationCode !== 'string' || invitationCode.trim().length > 64) {
            throw new ValidationError('invitationCode');
        }
        const code = invitationCode.trim();
        const allowJoin = ['on', 'true', '1', true, 1].includes(enabled);
        await domain.edit(this.domain._id, {
            _join: {
                method: allowJoin ? (code ? domain.JOIN_METHOD_CODE : domain.JOIN_METHOD_ALL) : domain.JOIN_METHOD_NONE,
                role: 'default',
                expire: null,
                code,
            },
        });
        if (this.request.json || `${this.request.headers.accept || ''}`.includes('application/json')) {
            this.response.type = 'application/json';
            this.response.body = { saved: true, enabled: allowJoin, invitationCode: code };
        } else this.response.redirect = this.url('domain_join_applications', { query: { saved: 1 } });
    }
}

class DomainAddStudentHandler extends ManageHandler {
    private needsCreateVerification() {
        return workspace.resolveDomainWorkspaceId(this.domain) === workspace.LEGACY_WORKSPACE_ID
            && this.user.hasPriv(PRIV.PRIV_ALL) && (!this.session.sudo || Date.now() - this.session.sudo >= Time.hour);
    }

    @requireSudo
    private verifiedCreateForm() {
        return true;
    }

    @param('added', Types.Int, true)
    @param('created', Types.Int, true)
    @param('create', Types.Boolean, true)
    @param('renamed', Types.Int, true)
    async get(domainId: string, added = 0, created = 0, create = false, renamed = 0) {
        const verifyBeforeCreate = this.needsCreateVerification();
        if (create && verifyBeforeCreate && this.verifiedCreateForm() !== true) {
            this.session.sudoArgs.redirect = this.url('domain_add_student', { query: { create: 1 } });
            return;
        }
        const canCreateStudent = await workspace.canCreateStudentInDomain(this.user._id, this.domain);
        const renameStudents = [];
        if (canCreateStudent && hasStudentUsernameSession(this)) {
            const joined = await domain.collUser.find({
                domainId, join: true, uid: { $gt: 1, $ne: this.user._id }, blockedByStudentManagement: { $ne: true },
            }).project<{ uid: number; displayName?: string }>({ uid: 1, displayName: 1 }).toArray();
            const names = new Map(joined.map(item => [item.uid, item.displayName]));
            const eligible = await workspace.renameableStudents(workspace.resolveDomainWorkspaceId(this.domain), [...names.keys()], domainId);
            if (eligible.size) {
                const accounts = await user.getMulti({ _id: { $in: [...eligible] } }, ['_id', 'uname']).sort({ unameLower: 1 }).toArray();
                renameStudents.push(...accounts.map(({ _id: uid, uname }) => ({ uid, uname, displayName: names.get(uid) || uname })));
            }
        }
        this.response.template = 'domain_add_student.html';
        this.response.body = {
            domain: this.domain, added, created, renamed, verifyBeforeCreate, canCreateStudent, renameStudents,
        };
    }

    @param('uid', Types.PositiveInt)
    @param('uname', Types.Username)
    async postRenameStudent(domainId: string, uid: number, uname: string) {
        if (!await workspace.canCreateStudentInDomain(this.user._id, this.domain)) throw new ForbiddenError();
        await renameClassroomStudent(this, workspace.resolveDomainWorkspaceId(this.domain), uid, uname, domainId);
        this.response.body = { saved: true, uid, uname };
        this.response.redirect = this.url('domain_add_student', { query: { renamed: uid } });
    }

    @param('uname', Types.Username)
    @param('mail', Types.Email, true)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    @param('displayName', Types.String)
    async postCreateStudent(domainId: string, uname: string, mail: string | undefined, password: string, verifyPassword: string, displayName: string) {
        if (!await workspace.canCreateStudentInDomain(this.user._id, this.domain)) throw new ForbiddenError();
        if (this.needsCreateVerification()) {
            this.response.redirect = this.url('domain_add_student', { query: { create: 1 } });
            return;
        }
        const uid = await createClassroomStudent(this, this.domain, { uname, mail, password, verifyPassword, displayName });
        await oplog.log(this, 'domain.createStudent', { uid, domainId: this.domain._id });
        this.response.redirect = this.url('domain_add_student', { query: { created: uid } });
    }

    @param('uidOrName', Types.UidOrName)
    async postAddStudent(domainId: string, uidOrName: string) {
        const targetKey = uidOrName.trim();
        const target = /^\d+$/.test(targetKey)
            ? await user.getById(domainId, +targetKey)
            : await user.getByUname(domainId, targetKey);
        const isStudent = target && target._id > 1
            && target.hasPriv(PRIV.PRIV_USER_PROFILE)
            && !target.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
            && !target.hasPriv(PRIV.PRIV_JUDGE);
        if (!isStudent) throw new UserNotFoundError(uidOrName);

        const existing = await domain.collUser.findOne({ domainId, uid: target._id, join: true });
        if (existing) throw new DomainJoinAlreadyMemberError();

        if (this.domain.workspaceId) {
            if (await workspace.getMember(this.domain.workspaceId, target._id)
                || await workspace.isAssignedToOtherWorkspace(target._id, this.domain.workspaceId)) {
                throw new ValidationError('uidOrName');
            }
        }

        await Promise.all([
            domain.setUserInDomain(domainId, target._id, {
                join: true,
                role: 'default',
                displayName: target.uname,
            }),
            ...(this.domain.workspaceId ? [
                workspace.addStudent(this.domain.workspaceId, target._id, this.user._id),
                user.setById(target._id, { defaultDomain: domainId }),
            ] : []),
            oplog.log(this, 'domain.addStudent', { uid: target._id }),
        ]);
        this.response.redirect = this.url('domain_add_student', { query: { added: target._id } });
    }
}

class DomainUserGroupHandler extends ManageHandler {
    async get({ domainId }) {
        this.response.template = 'domain_group.html';
        this.response.body = {
            domain: this.domain,
            groups: await user.listGroup(domainId),
        };
    }

    @param('name', Types.Name)
    async postDel(domainId: string, name: string) {
        await user.delGroup(domainId, name);
        this.back();
    }

    @param('name', Types.Name)
    @param('uids', Types.NumericArray)
    async postUpdate(domainId: string, name: string, uids: number[]) {
        await user.updateGroup(domainId, name, uids);
        this.back();
    }
}

class DomainJoinHandler extends Handler {
    joinSettings: any;
    joiningDomain: DomainDoc;
    joiningRole: string;
    noCheckPermView = true;

    @param('target', Types.DomainId, true)
    async prepare({ domainId }, target: string = domainId) {
        this.response?.addHeader('Cache-Control', 'private, no-store');
        if (this.request?.method?.toLowerCase() === 'post') {
            const source = this.request.headers.origin || this.request.headers.referer;
            try {
                if (typeof source !== 'string' || new URL(source).host !== this.request.host) throw new CsrfTokenError();
            } catch {
                throw new CsrfTokenError();
            }
        }
        const ddoc = await domain.get(target);
        if (!ddoc) throw new NotFoundError(target);
        // Domain IDs resolve case-insensitively; membership keys must use the canonical ID.
        const [dudoc, assignedWorkspaceIds] = await Promise.all([
            domain.collUser.findOne({ domainId: ddoc._id, uid: this.user._id }),
            workspace.getAssignedWorkspaceIds(this.user._id),
        ]);
        if (dudoc?.blockedByStudentManagement && !dudoc.join) {
            throw new DomainJoinForbiddenError(target, '请联系管理员重新加入该域。');
        }
        if (!workspace.isPlatformAdmin(this.user._id)) {
            const targetWorkspaceId = workspace.resolveDomainWorkspaceId(ddoc);
            const allowed = assignedWorkspaceIds.length
                ? assignedWorkspaceIds.includes(targetWorkspaceId)
                : targetWorkspaceId === workspace.LEGACY_WORKSPACE_ID;
            if (!allowed) throw new NotFoundError(target);
        }
        if (dudoc?.join) throw new DomainJoinAlreadyMemberError(target, this.user._id);
        if (dudoc?.role === 'guest') throw new DomainJoinForbiddenError(target, 'You are banned by the domain moderator.');
        const r = await domain.getRoles(ddoc);
        const roles = r.map((role) => role._id);
        this.joinSettings = domain.getJoinSettings(ddoc, roles);
        if (!this.joinSettings) throw new DomainJoinForbiddenError(target, 'The link is either invalid or expired.');
        this.joiningDomain = ddoc;
        this.joiningRole = dudoc?.role && dudoc.role !== 'default' ? dudoc.role : this.joinSettings.role;
    }

    @param('code', Types.Content, true)
    @param('target', Types.DomainId, true)
    @param('redirect', Types.Content, true)
    async get({ domainId }, code: string, target: string = domainId, redirect: string = '') {
        this.response.template = 'domain_join.html';
        const ddoc = this.joiningDomain;
        const domainInfo = {
            name: ddoc.name,
            owner: await user.getById(domainId, ddoc.owner),
            avatar: ddoc.avatar,
            bulletin: ddoc.showBulletin ? ddoc.bulletin : '',
        };
        this.response.body = {
            // Only the need for an invitation code is public; never disclose the code itself.
            joinSettings: { method: this.joinSettings.method },
            code,
            redirect,
            target: ddoc._id,
            domainInfo,
        };
    }

    @param('code', Types.Content, true)
    @param('target', Types.DomainId, true)
    @param('redirect', Types.Content, true)
    async post({ domainId }, code: string, target: string = domainId, redirect: string = '') {
        target = this.joiningDomain._id;
        if (this.joinSettings?.method === domain.JOIN_METHOD_CODE) {
            if (this.joinSettings.code !== code?.trim()) {
                throw new InvalidJoinInvitationCodeError(target);
            }
        }
        if (this.joinSettings?.group) {
            const groups = await user.listGroup(target);
            const entry = groups.find((i) => i.name === this.joinSettings.group);
            if (!entry) throw new ValidationError('group');
            await user.updateGroup(target, entry.name, [...entry.uids, this.user._id]);
        }
        await Promise.all([
            domain.setUserInDomain(target, this.user._id, {
                join: true,
                role: this.joiningRole,
            }),
            oplog.log(this, 'domain.join', {}),
        ]);
        const fallback = this.url(isScratchDomain(this.joiningDomain) ? 'scratch_main' : 'homepage', {
            domainId: target, query: { notification: 'Successfully joined domain.' },
        });
        // Only a local path may replace the post-join destination.
        const destination = redirect.startsWith('/') && !redirect.startsWith('//') && !/[\\\x00-\x20]/.test(redirect)
            ? redirect : fallback;
        if (this.request.json || `${this.request.headers.accept || ''}`.includes('application/json')) {
            this.response.type = 'application/json';
            this.response.body = { success: true, url: destination };
        } else this.response.redirect = destination;
    }
}

class DomainSearchHandler extends Handler {
    @param('q', Types.Content, true)
    @param('purpose', Types.Range(['join']), true)
    async get(domainId: string, q: string = '', purpose?: 'join') {
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (purpose === 'join') {
            const workspaceIds = await workspace.getAssignedWorkspaceIds(this.user._id);
            const scope = workspace.isPlatformAdmin(this.user._id)
                ? workspace.getDomainQuery(workspace.resolveDomainWorkspaceId(this.domain))
                : workspaceIds.length
                    ? { workspaceId: { $in: workspaceIds } }
                    : workspace.getDomainQuery(workspace.LEGACY_WORKSPACE_ID);
            const candidates = await domain.getMulti({
                $and: [scope, { '_join.method': { $in: [domain.JOIN_METHOD_ALL, domain.JOIN_METHOD_CODE] } }],
            }).sort({ _id: 1 }).toArray();
            const memberships = await domain.collUser.find({
                uid: this.user._id, domainId: { $in: candidates.map((item) => item._id) },
            }).project({ domainId: 1, join: 1, role: 1, blockedByStudentManagement: 1 }).toArray();
            const excluded = new Set(memberships.filter((item) => item.join || item.role === 'guest' || item.blockedByStudentManagement)
                .map((item) => item.domainId));
            const search = q.trim().toLocaleLowerCase();
            this.response.body = (await Promise.all(candidates.map(async (ddoc) => {
                if (excluded.has(ddoc._id)) return null;
                if (search && !`${ddoc._id} ${ddoc.name}`.toLocaleLowerCase().includes(search)) return null;
                const roles = (await domain.getRoles(ddoc)).map((role) => role._id);
                const settings = domain.getJoinSettings(ddoc, roles);
                if (!settings) return null;
                return {
                    _id: ddoc._id,
                    name: ddoc.name,
                    avatarUrl: ddoc.avatar ? avatar(ddoc.avatar, 64) : '/img/team_avatar.png',
                    domainType: ddoc.domainType || 'oj',
                    requiresCode: settings.method === domain.JOIN_METHOD_CODE,
                    joinUrl: this.url('domain_join', { query: { target: ddoc._id } }),
                };
            }))).filter(Boolean);
            return;
        }
        let ddocs: DomainDoc[] = [];
        const accessibleQuery = workspace.isPlatformAdmin(this.user._id)
            ? {}
            : await workspace.getAssignedWorkspaceIds(this.user._id).then((workspaceIds) => (
                workspaceIds.length
                    ? { workspaceId: { $in: workspaceIds } }
                    : workspace.getDomainQuery(workspace.LEGACY_WORKSPACE_ID)
            ));
        if (!q) {
            const dudict = await domain.getDictUserByDomainId(this.user._id);
            const dids = Object.keys(dudict);
            ddocs = await domain.getMulti({ $and: [{ _id: { $in: dids } }, accessibleQuery] }).toArray();
        } else {
            const prefixMatches = await domain.getPrefixSearch(q, 20);
            const accessibleIds = await domain.getMulti({
                $and: [{ _id: { $in: prefixMatches.map((item) => item._id) } }, accessibleQuery],
            }).project<{ _id: string }>({ _id: 1 }).toArray();
            const allowedIds = new Set(accessibleIds.map((item) => item._id));
            ddocs = prefixMatches.filter((item) => allowedIds.has(item._id));
        }
        this.response.body = ddocs.map((ddoc) => ({
            _id: ddoc._id,
            name: ddoc.name,
            avatarUrl: ddoc.avatar ? avatar(ddoc.avatar, 64) : '/img/team_avatar.png',
            domainType: ddoc.domainType || 'oj',
        }));
    }
}

export const DomainApi = {
    domain: Query(
        Schema.object({
            id: Schema.string(),
        }),
        async (ctx, args) => {
            const ddoc = args.id ? await domain.get(args.id) : ctx.domain;
            if (!ddoc) return null;
            const udoc = await user.getById(ddoc._id, ctx.user._id);
            if (!udoc.hasPerm(PERM.PERM_VIEW) && !udoc.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) return null;
            return ddoc;
        },
    ),
    groups: Query(
        Schema.object({
            search: Schema.string(),
            names: Schema.array(Schema.string()),
            domainId: Schema.string().required(),
        }),
        async (ctx, args) => {
            if (!ctx.user.hasPerm(PERM.PERM_VIEW) && !ctx.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) throw new PermissionError(PERM.PERM_VIEW);
            const groups = await user.listGroup(args.domainId);
            if (args.names?.length) {
                return groups.filter((g) => args.names.includes(g.name));
            }
            if (args.search) {
                const searchLower = args.search.toLowerCase();
                return groups.filter((g) => g.name.toLowerCase().includes(searchLower));
            }
            return groups;
        },
    ),
    'domain.group': Mutation(
        Schema.object({
            name: Schema.string().required(),
            uids: Schema.array(Schema.number()),
        }),
        async (ctx, args) => {
            if (!ctx.user.hasPerm(PERM.PERM_EDIT_DOMAIN)) throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
            if (args.uids?.length) {
                const res = await user.updateGroup(ctx.domain._id, args.name, args.uids);
                return res.upsertedCount > 0;
            }
            const res = await user.delGroup(ctx.domain._id, args.name);
            return res.deletedCount > 0;
        },
    ),
} as const;

declare module '@hydrooj/framework' {
    interface Apis {
        domain: typeof DomainApi;
    }
}

export async function apply(ctx: Context) {
    ctx.Route('ranking', '/ranking', DomainRankHandler, PERM.PERM_VIEW_RANKING);
    ctx.on('handler/after', async (h: Handler) => {
        if (h.request.method.toLowerCase() !== 'get' || !h.response.template) return;
        h.UiContext.canManageDomains = await canManageAnyDomain(h);
    });
    // The original single-domain forms edit the same resources as the control panel.
    for (const name of ['DomainRankingSetting', 'DomainHomePoster', 'DomainNavigationSetting', 'DomainScratchCommunitySetting',
        'DomainEdit', 'DomainAvatarUpload', 'DomainJoinApplications', 'DomainDashboard', 'DomainUser', 'DomainPermission', 'DomainRole']) {
        ctx.on(`handler/before-prepare/${name}`, async (h: Handler) => {
            if (h.args.domainId !== h.domain._id) throw new ValidationError('domainId');
            if (!(await teacherManagedDomains(h)).some(d => d._id === h.domain._id)) throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
        });
    }
    ctx.Route('manage_domains', '/manage/domains', ManageDomainsHandler);
    ctx.Route('domain_dashboard', '/domain/dashboard', DomainDashboardHandler);
    ctx.Route('domain_edit', '/domain/edit', DomainEditHandler);
    ctx.Route('domain_avatar_upload', '/domain/avatar', DomainAvatarUploadHandler);
    ctx.Route('domain_avatar_image', '/domain/avatar/:filename', DomainAvatarImageHandler);
    ctx.Route('domain_ranking_setting', '/domain/ranking-setting', DomainRankingSettingHandler);
    ctx.Route('domain_home_poster', '/domain/home-poster', DomainHomePosterHandler);
    ctx.Route('domain_navigation_setting', '/domain/navigation', DomainNavigationSettingHandler);
    ctx.Route('domain_scratch_community', '/domain/scratch-community', DomainScratchCommunitySettingHandler);
    const isOjDomain = (handler) => !isScratchDomain(handler.domain);
    ctx.injectUI('DomainManage', 'domain_ranking_setting', { family: 'Properties', icon: 'info', before: 'domain_edit' }, isOjDomain);
    ctx.injectUI('DomainManage', 'domain_home_poster', { family: 'Properties', icon: 'image', before: 'domain_edit' }, isOjDomain);
    ctx.injectUI('DomainManage', 'domain_navigation_setting', { family: 'Properties', icon: 'menu', before: 'domain_edit' }, isOjDomain);
    ctx.injectUI('DomainManage', 'domain_scratch_community', { family: 'Properties', icon: 'user', before: 'domain_edit' },
        (handler) => isScratchDomain(handler.domain) && handler.user.hasPerm(PERM.PERM_EDIT_DOMAIN));
    ctx.Route('domain_user', '/domain/user', DomainUserHandler);
    ctx.Route('domain_permission', '/domain/permission', DomainPermissionHandler);
    ctx.Route('domain_role', '/domain/role', DomainRoleHandler);
    ctx.Route('domain_group', '/domain/group', DomainUserGroupHandler);
    ctx.Route('domain_join_applications', '/domain/join_applications', DomainJoinApplicationsHandler);
    ctx.Route('domain_add_student', '/domain/add-student', DomainAddStudentHandler);
    ctx.Route('domain_join', '/domain/join', DomainJoinHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('domain_search', '/domain/search', DomainSearchHandler, PRIV.PRIV_USER_PROFILE);
    await ctx.inject(['api'], ({ api }) => {
        api.provide(DomainApi);
    });
}
