import { randomBytes } from 'crypto';
import { readFile, stat } from 'fs/promises';
import path from 'path';
import { lookup } from 'mime-types';
import moment from 'moment-timezone';
import { ObjectId } from 'mongodb';
import {
    assetDelivery, Context, Handler, NotFoundError, param, PERM, PermissionError, PRIV, Types, ValidationError,
} from 'hydrooj';
import {
    awardWeeklyAutomaticBadge, getAutomaticBadgeManagement, importLegacyLotteryAutomaticBadges,
    migrateWeeklyAutomaticBadge, nextWeeklyAutomaticBadgeExpiry, updateAutomaticBadge,
} from 'hydrooj/src/lib/automatic_badge';
import {
    deleteBackgroundVideo, isBackgroundVideoPath, redirectBackgroundVideo, storeBackgroundVideo,
} from 'hydrooj/src/lib/background_video';
import { getBadgeAcCelebrationUrl, getBadgeIconUrl } from 'hydrooj/src/lib/badge_image';
import { calendarWeek } from 'hydrooj/src/lib/calendar_week';
import { setMediaCacheHeaders } from 'hydrooj/src/lib/media_cache';
import { getWeeklyAcChampionUids } from 'hydrooj/src/lib/personal_ac_growth';
import { getSharedRankingSnapshot } from 'hydrooj/src/lib/shared_ranking';
import { getUserBadgeGallery } from 'hydrooj/src/lib/user_badge_gallery';
import DomainModel from 'hydrooj/src/model/domain';
import storage from 'hydrooj/src/model/storage';
import system from 'hydrooj/src/model/system';
import { deleteUserCache } from 'hydrooj/src/model/user';
import workspace from 'hydrooj/src/model/workspace';
import { badgeAcImageCache } from './ac_image_cache';
import { BADGE_ICON_IMAGE_EXTS, BADGE_ICON_IMAGE_LIMIT, validateBadgeIconImage } from './icon_image';
import { Badge } from './model';

const UserBadgeModel = global.Hydro.model.userBadge;
const BadgeModel = global.Hydro.model.badge;

const user = global.Hydro.model.user;
const SPECIAL_BADGE_TASK = 'badge.autoAssignSpecial';
const SPECIAL_BADGE_TIMEZONE = 'Asia/Shanghai';
const LEGACY_SHADOW_BADGE_CONTENT = '每周日 22:00 自动分配给最近一周 AC 数最多的同学。';
const BADGE_BACKGROUND_IMAGE_LIMIT = 8 * 1024 * 1024;
const BADGE_BACKGROUND_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const BADGE_AC_IMAGE_LIMIT = 8 * 1024 * 1024;
const BADGE_AC_IMAGE_EXTS = ['.png'];
const BADGE_THEME_SOUND_LIMIT = 10 * 1024 * 1024;
const BADGE_THEME_SOUND_EXTS = ['.mp3', '.wav', '.ogg', '.m4a'];
const SPECIAL_BADGES = {
    strongest: {
        title: '最强王者',
        short: '🏆最强王者',
        backgroundColor: 'FFD700',
        fontColor: '000000',
        content: '每周日 22:00 自动分配给排行榜第一名同学。',
    },
    shadow: {
        title: '暗影骑士',
        short: '♞ 暗影骑士',
        backgroundColor: '111111',
        fontColor: 'FFD700',
        content: '每周日 22:00，按本自然周周一 00:00 起首次正式 AC 的不同题目数，自动分配给并列第一的同学。',
    },
};

function getRequestFile(files: any, key: string) {
    const file = files?.[key];
    return Array.isArray(file) ? file[0] : file;
}

async function readBadgeIconImage(file: any): Promise<Buffer | undefined> {
    if (!file?.size) return undefined;
    try {
        const ext = path.extname(file.originalFilename || '').toLowerCase();
        if (file.size > BADGE_ICON_IMAGE_LIMIT || !BADGE_ICON_IMAGE_EXTS.includes(ext)) throw new Error('Invalid icon');
        const fileStat = await stat(file.filepath);
        if (!fileStat.isFile() || fileStat.size > BADGE_ICON_IMAGE_LIMIT) throw new Error('Invalid icon');
        const bytes = await readFile(file.filepath);
        validateBadgeIconImage(bytes, ext);
        return bytes;
    } catch {
        throw new ValidationError('iconImage', null, '请上传有效的 PNG、WebP、JPG 或 GIF 图片，大小不超过 2 MB。');
    }
}

function getBadgeBackgroundImageUrl(handler: Handler, badge: Badge) {
    if (!badge?.backgroundImagePath) return '';
    return handler.url('badge_background_image', {
        id: badge._id,
        query: { v: badge.backgroundImageUpdatedAt || '' },
    });
}

function getBadgeBackgroundVideoUrl(handler: Handler, badge: Badge, poster = false) {
    if (!(poster ? badge?.backgroundVideoPosterPath : badge?.backgroundVideoPath)) return '';
    return handler.url(poster ? 'badge_background_video_poster' : 'badge_background_video', {
        id: badge._id,
        query: { v: badge.backgroundVideoUpdatedAt || '' },
    });
}

function getBadgeAcImageUrl(handler: Handler, badge: Badge) {
    return getBadgeAcCelebrationUrl(handler.domain._id, badge);
}

function getBadgeThemeSoundUrl(handler: Handler, badge: Badge) {
    if (!badge?.themeSoundPath) return '';
    return handler.url('badge_theme_sound', {
        id: badge._id,
        query: { v: badge.themeSoundUpdatedAt || '' },
    });
}

function nextSunday22(now = new Date()) {
    return nextWeeklyAutomaticBadgeExpiry(now);
}

function isStudentPriv(priv = 0) {
    return !!(priv & PRIV.PRIV_USER_PROFILE) && !(priv & PRIV.PRIV_EDIT_SYSTEM);
}

function getBadgeDomainScope(handler: Handler) {
    const workspaceId = workspace.resolveDomainWorkspaceId(handler.domain);
    return workspaceId === workspace.LEGACY_WORKSPACE_ID ? undefined : handler.domain._id;
}

function isDomainBadgeManage(handler: Handler) {
    return handler.request.path.startsWith('/domain/badge');
}

async function checkBadgeManageAccess(handler: Handler) {
    if (isDomainBadgeManage(handler)) {
        handler.checkPerm(PERM.PERM_EDIT_DOMAIN);
        if (!handler.domain.workspaceId || getBadgeDomainScope(handler) === undefined) {
            throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
        }
        return;
    }
    const legacyWorkspace = await workspace.getLegacyWorkspace();
    if (legacyWorkspace.ownerUid !== handler.user._id) throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
}

function getBadgeManageRoutes(handler: Handler) {
    const domainScoped = isDomainBadgeManage(handler);
    return {
        manageRoute: domainScoped ? 'domain_badge_manage' : 'badge_manage',
        addRoute: domainScoped ? 'domain_badge_add' : 'badge_add',
        editRoute: domainScoped ? 'domain_badge_edit' : 'badge_edit',
    };
}

function getBadgeManageContext(handler: Handler) {
    const domainScoped = getBadgeDomainScope(handler) !== undefined;
    return {
        ...getBadgeManageRoutes(handler),
        badgeScopeTitle: domainScoped ? `${handler.domain.name} · 域内徽章` : '唐老师 · 全域徽章',
        badgeBaseTemplate: domainScoped ? 'domain_base.html' : 'manage_base.html',
    };
}

async function validateBadgeOwners(ctx: Context, handler: Handler, requested: number[] = []) {
    const unique = Array.from(new Set((requested || []).filter((uid) => Number.isSafeInteger(uid) && uid > 1)));
    if (!unique.length) return [];
    let allowedUids: number[];
    const domainId = getBadgeDomainScope(handler);
    if (domainId) {
        const joinedUids = await DomainModel.collUser.distinct('uid', {
            domainId, uid: { $in: unique }, join: true,
        });
        const memberUids = handler.domain.workspaceId
            ? new Set((await workspace.getMembers(handler.domain.workspaceId)).map((item) => item.uid))
            : new Set<number>();
        allowedUids = joinedUids.filter((uid) => !memberUids.has(uid));
    } else {
        const excluded = await workspace.getExcludedLegacyUids();
        allowedUids = unique.filter((uid) => !excluded.has(uid));
    }
    const accounts = await ctx.db.collection('user').find({ _id: { $in: allowedUids } })
        .project({ _id: 1, priv: 1 })
        .toArray();
    const result = accounts.filter((item) => isStudentPriv(item.priv)).map((item) => item._id);
    if (result.length !== unique.length) throw new ValidationError('users');
    return result;
}

async function getStudentUidSet(ctx: Context, uids: number[]) {
    if (!uids.length) return new Set<number>();
    const udocs = await ctx.db.collection('user').find({ _id: { $in: uids } })
        .project({ _id: 1, priv: 1 })
        .toArray();
    return new Set(udocs.filter((udoc) => isStudentPriv(udoc.priv)).map((udoc) => udoc._id));
}

async function ensureSpecialBadge(ctx: Context, config: typeof SPECIAL_BADGES.strongest) {
    const current = await ctx.db.collection('badge').findOne({
        title: config.title,
        domainId: { $exists: false },
    });
    if (current) {
        await ctx.db.collection('badge').updateOne({ _id: current._id }, {
            $set: {
                short: config.short,
                backgroundColor: config.backgroundColor,
                fontColor: config.fontColor,
                content: config.content,
                automaticGrantVersion: 1,
                automaticSource: config.title === SPECIAL_BADGES.strongest.title ? 'weekly_rp' : 'weekly_ac',
            },
        });
        return current._id;
    }
    const max = await ctx.db.collection('badge').find().sort({ _id: -1 }).limit(1).next();
    const badgeId = (max?._id || 0) + 1;
    await ctx.db.collection('badge').insertOne({
        _id: badgeId,
        short: config.short,
        title: config.title,
        backgroundColor: config.backgroundColor,
        fontColor: config.fontColor,
        content: config.content,
        users: [],
        automaticGrantVersion: 1,
        automaticSource: config.title === SPECIAL_BADGES.strongest.title ? 'weekly_rp' : 'weekly_ac',
        createAt: new Date(),
    });
    return badgeId;
}

async function getStrongestUid(ctx: Context) {
    const rows = await getSharedRankingSnapshot();
    const candidateUids = rows.map((row) => row.uid);
    const studentUidSet = await getStudentUidSet(ctx, candidateUids);
    const excluded = await workspace.getExcludedLegacyUids();
    return rows.find((row) => studentUidSet.has(row.uid) && !excluded.has(row.uid))?.uid || null;
}

export async function assignSpecialBadges(ctx: Context, now = new Date()) {
    const [strongestBadgeId, shadowBadgeId] = await Promise.all([
        ensureSpecialBadge(ctx, SPECIAL_BADGES.strongest),
        ensureSpecialBadge(ctx, SPECIAL_BADGES.shadow),
    ]);
    const currentWeek = calendarWeek(now, SPECIAL_BADGE_TIMEZONE);
    // A delayed Sunday settlement can run after Monday. It still settles the
    // most recently closed Monday-to-Sunday window, never the new live week.
    const closedAt = now >= currentWeek.acCutoff ? currentWeek.acCutoff
        : moment(currentWeek.acCutoff).tz(SPECIAL_BADGE_TIMEZONE).subtract(1, 'week').toDate();
    const [strongestUid, shadowUids] = await Promise.all([
        getStrongestUid(ctx),
        getWeeklyAcChampionUids(ctx, { _id: 'system' }, closedAt),
    ]);
    const expiresAt = nextSunday22(now);
    await Promise.all([
        strongestUid ? awardWeeklyAutomaticBadge(ctx, strongestBadgeId, strongestUid, 'weekly_rp', expiresAt) : null,
        ...shadowUids.map((uid) => awardWeeklyAutomaticBadge(ctx, shadowBadgeId, uid, 'weekly_ac', expiresAt)),
    ]);
}

export class UserBadgeManageHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    async get(_: string, page = 1) {
        const gallery = await getUserBadgeGallery(this.ctx, this.domain, this.user._id);
        const pageSize = 24;
        const dpcount = Math.max(1, Math.ceil(gallery.badgeCollection.total / pageSize));
        page = Math.min(page, dpcount);
        this.response.template = 'user_badge_manage.html';
        this.response.body = {
            ...gallery, badgeCards: gallery.badgeCards.slice((page - 1) * pageSize, page * pageSize), dpcount, page,
        };
    }

    @param('badgeId', Types.PositiveInt, true)
    async postEnable(_: string, badgeId: number) {
        const gallery = await getUserBadgeGallery(this.ctx, this.domain, this.user._id);
        if (!gallery.badgeCards.some((badge) => badge.id === badgeId)) {
            throw new ValidationError('badgeId', null, '这枚徽章暂不可佩戴，请刷新页面查看当前收藏。');
        }
        await UserBadgeModel.userBadgeSel(this.ctx, this.user._id, badgeId, getBadgeDomainScope(this));
        this.response.redirect = this.url('user_badge_manage');
    }

    async postReset(_: string) {
        await UserBadgeModel.userBadgeUnset(this.ctx, this.user._id, getBadgeDomainScope(this));
        this.response.redirect = this.url('user_badge_manage');
    }
}

export class BadgeManageHandler extends Handler {
    async prepare() {
        await checkBadgeManageAccess(this);
    }

    @param('page', Types.PositiveInt, true)
    @param('autoPage', Types.PositiveInt, true)
    @param('autoQuery', Types.String, true)
    @param('autoStatus', Types.String, true)
    async get(_: string, page = 1, autoPage = 1, autoQuery = '', autoStatus = 'active') {
        const [ddocs, dpcount] = await this.ctx.db.paginate(
            await BadgeModel.badgeGetMulti(this.ctx, getBadgeDomainScope(this)),
            page,
            10,
        );
        this.response.template = 'badge_manage.html';
        this.response.body = {
            ddocs: ddocs.map((badge: Badge) => ({ ...badge, iconUrl: getBadgeIconUrl(this.domain._id, badge) })),
            dpcount,
            page,
            ...getBadgeManageContext(this),
            ...await getAutomaticBadgeManagement(this.ctx, this.domain, {
                query: autoQuery, status: autoStatus, page: autoPage, timeZone: system.get('timeZone') || 'Asia/Shanghai',
            }),
        };
    }

    @param('key', Types.String)
    @param('expiresAt', Types.String, true)
    @param('permanent', Types.Boolean, true)
    async postAutoBadgeUpdate(_: string, key: string, expiresAt = '', permanent = false) {
        await updateAutomaticBadge(this.ctx, this.domain, {
            key, expiresAt, permanent, operatorUid: this.user._id, timeZone: system.get('timeZone') || 'Asia/Shanghai',
        });
        this.response.body = { ok: true };
    }

    @param('key', Types.String)
    async postAutoBadgeRemove(_: string, key: string) {
        await updateAutomaticBadge(this.ctx, this.domain, { key, remove: true, operatorUid: this.user._id });
        this.response.body = { ok: true };
    }
}

export class BadgeAddHandler extends Handler {
    async prepare() {
        await checkBadgeManageAccess(this);
    }

    async get() {
        this.response.template = 'badge_add.html';
        this.response.body = getBadgeManageContext(this);
    }

    @param('short', Types.String)
    @param('title', Types.String)
    @param('backgroundColor', Types.String)
    @param('fontColor', Types.String)
    @param('content', Types.Content)
    @param('users', Types.NumericArray, true)
    async postAdd(_: string, short: string, title: string, backgroundColor: string, fontColor: string, content: string, users: number[] = []) {
        const iconFile = getRequestFile(this.request.files, 'iconImage');
        const iconBytes = await readBadgeIconImage(iconFile);
        const owners = await validateBadgeOwners(this.ctx, this, users);
        const domainId = getBadgeDomainScope(this);
        const badgeId = await BadgeModel.badgeAdd(
            this.ctx, short, title, backgroundColor, fontColor, content, owners, undefined, domainId,
        );
        if (iconBytes) {
            const version = `${Date.now()}-${randomBytes(8).toString('hex')}`;
            const filename = `badge-icon-${version}${path.extname(iconFile.originalFilename).toLowerCase()}`;
            const iconPath = `${domainId ? `domain/${domainId}/` : ''}badge/${badgeId}/${filename}`;
            try {
                await storage.put(iconPath, iconBytes, this.user._id);
                await this.ctx.db.collection('badge').updateOne({ _id: badgeId,
                    ...(domainId ? { domainId } : { domainId: { $exists: false } }) },
                { $set: { iconImagePath: iconPath, iconImageUpdatedAt: version } });
                deleteUserCache(true);
            } catch (error) {
                await BadgeModel.badgeDel(this.ctx, badgeId, domainId);
                await storage.del([iconPath], this.user._id).catch(() => {});
                throw error;
            }
        }
        this.response.redirect = this.url('badge_detail', { id: badgeId });
    }
}

async function saveBadgeBackgroundMedia(handler: Handler, id: number) {
    const domainId = getBadgeDomainScope(handler);
    const badge = await BadgeModel.badgeGet(handler.ctx, id, domainId);
    if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
    const file = getRequestFile(handler.request.files, 'file');
    const poster = getRequestFile(handler.request.files, 'poster');
    const prefix = domainId ? `domain/${domainId}/badge/${id}/profile-video` : `badge/${id}/profile-video`;
    const media = await storeBackgroundVideo(file, poster, handler.user._id, prefix);
    try {
        const result = await handler.ctx.db.collection('badge').updateOne({
            _id: id,
            ...(domainId ? { domainId } : { domainId: { $exists: false } }),
            backgroundVideoPath: badge.backgroundVideoPath || { $exists: false },
        }, {
            $set: {
                backgroundVideoPath: media.videoPath,
                backgroundVideoUpdatedAt: media.videoUpdatedAt,
                ...(media.videoPosterPath && { backgroundVideoPosterPath: media.videoPosterPath }),
            },
            ...(!media.videoPosterPath && { $unset: { backgroundVideoPosterPath: '' } }),
        });
        if (!result.matchedCount) throw new ValidationError('backgroundVideo');
    } catch (error) {
        await deleteBackgroundVideo([media.videoPath, media.videoPosterPath].filter(Boolean), handler.user._id).catch(() => {});
        throw error;
    }
    await deleteBackgroundVideo(
        [badge.backgroundVideoPath, badge.backgroundVideoPosterPath].filter(Boolean) as string[], handler.user._id,
    ).catch(() => {});
    handler.response.body = { success: true, url: handler.url(getBadgeManageRoutes(handler).editRoute, { id }) };
}

// This dedicated route has a larger request limit at the reverse proxy. Keep
// the normal edit operations and video uploads on the existing, smaller route.
export class BadgeBackgroundWebpUploadHandler extends Handler {
    async prepare() {
        await checkBadgeManageAccess(this);
    }

    @param('id', Types.PositiveInt, true)
    async postUploadBackgroundVideo(_: string, id: number) {
        const files = this.request.files;
        if (!/\.webp$/i.test(getRequestFile(files, 'file')?.originalFilename || '')
            || Object.keys(files).some((key) => key !== 'file')
            || (Array.isArray(files.file) && files.file.length !== 1)) {
            throw new ValidationError('file', null, '请只上传一张 WebP 图片。');
        }
        await saveBadgeBackgroundMedia(this, id);
    }
}

export class BadgeEditHandler extends Handler {
    async prepare() {
        await checkBadgeManageAccess(this);
    }

    @param('id', Types.PositiveInt, true)
    async get(_: string, id: number) {
        const badge = await BadgeModel.badgeGet(this.ctx, id, getBadgeDomainScope(this));
        if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
        this.response.template = 'badge_edit.html';
        this.response.body = {
            badge: {
                ...badge,
                iconUrl: getBadgeIconUrl(this.domain._id, badge),
                backgroundImage: getBadgeBackgroundImageUrl(this, badge),
                backgroundVideo: getBadgeBackgroundVideoUrl(this, badge),
                backgroundVideoIsWebp: badge.backgroundVideoPath?.endsWith('.webp'),
                backgroundWebpUploadUrl: this.url(isDomainBadgeManage(this)
                    ? 'domain_badge_background_webp_upload' : 'badge_background_webp_upload', { id }),
                backgroundVideoPoster: getBadgeBackgroundVideoUrl(this, badge, true),
                acImage: getBadgeAcImageUrl(this, badge),
                themeSound: getBadgeThemeSoundUrl(this, badge),
                themeSoundVolume: Number.isInteger(badge.themeSoundVolume) && badge.themeSoundVolume >= 0
                    && badge.themeSoundVolume <= 100 ? badge.themeSoundVolume : 25,
            },
            ...getBadgeManageContext(this),
        };
    }

    @param('id', Types.PositiveInt, true)
    @param('short', Types.String)
    @param('title', Types.String)
    @param('backgroundColor', Types.String)
    @param('fontColor', Types.String)
    @param('content', Types.Content)
    @param('users', Types.NumericArray, true)
    @param('removeBackground', Types.Boolean, true)
    @param('removeAcImage', Types.Boolean, true)
    @param('removeThemeSound', Types.Boolean, true)
    @param('removeIconImage', Types.Boolean, true)
    @param('themeSoundVolume', Types.UnsignedInt, true)
    async postUpdate(
        _: string,
        id: number,
        short: string,
        title: string,
        backgroundColor: string,
        fontColor: string,
        content: string,
        users: number[] = [],
        removeBackground = false,
        removeAcImage = false,
        removeThemeSound = false,
        removeIconImage = false,
        themeSoundVolume?: number,
    ) {
        const domainId = getBadgeDomainScope(this);
        const badge = await BadgeModel.badgeGet(this.ctx, id, domainId);
        if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
        if (themeSoundVolume !== undefined
            && (!Number.isInteger(themeSoundVolume) || themeSoundVolume < 0 || themeSoundVolume > 100)) {
            throw new ValidationError('themeSoundVolume', null, 'AC 音效音量应为 0 到 100 的整数。');
        }
        const backgroundFile = getRequestFile(this.request.files, 'backgroundImage');
        const acImageFile = getRequestFile(this.request.files, 'acImage');
        const themeSoundFile = getRequestFile(this.request.files, 'themeSound');
        const iconImageFile = getRequestFile(this.request.files, 'iconImage');
        const fileSpecs = [
            {
                file: backgroundFile,
                input: 'backgroundImage',
                limit: BADGE_BACKGROUND_IMAGE_LIMIT,
                extensions: BADGE_BACKGROUND_IMAGE_EXTS,
            },
            {
                file: acImageFile,
                input: 'acImage',
                limit: BADGE_AC_IMAGE_LIMIT,
                extensions: BADGE_AC_IMAGE_EXTS,
            },
            {
                file: themeSoundFile,
                input: 'themeSound',
                limit: BADGE_THEME_SOUND_LIMIT,
                extensions: BADGE_THEME_SOUND_EXTS,
            },
            { file: iconImageFile, input: 'iconImage', limit: BADGE_ICON_IMAGE_LIMIT, extensions: BADGE_ICON_IMAGE_EXTS },
        ];
        for (const spec of fileSpecs) {
            if (spec.file?.size > spec.limit) throw new ValidationError(spec.input);
            const ext = spec.file?.size ? path.extname(spec.file.originalFilename || '').toLowerCase() : '';
            if (spec.file?.size && !spec.extensions.includes(ext)) throw new ValidationError(spec.input);
        }
        const iconBytes = await readBadgeIconImage(iconImageFile);

        const owners = await validateBadgeOwners(this.ctx, this, users);
        const users_old = badge.users;
        await BadgeModel.badgeEdit(
            this.ctx, id, short, title, backgroundColor, fontColor, content, owners, users_old, domainId,
        );
        const setFields: Record<string, string | number> = {};
        if (themeSoundVolume !== undefined) setFields.themeSoundVolume = themeSoundVolume;
        const unsetFields: Record<string, string> = {};
        const obsoletePaths: string[] = [];
        const uploadedPaths: string[] = [];
        const uploadAsset = async (
            file: any,
            filename: string,
            pathField: keyof Badge,
            updatedAtField: keyof Badge,
            remove: boolean,
        ) => {
            const oldPath = badge[pathField] as string | undefined;
            if (file?.size) {
                const ext = path.extname(file.originalFilename || '').toLowerCase();
                const stamp = `${Date.now()}${filename === 'badge-icon' ? `-${randomBytes(8).toString('hex')}` : ''}`;
                const storagePath = domainId
                    ? `domain/${domainId}/badge/${id}/${filename}-${stamp}${ext}`
                    : `badge/${id}/${filename}-${stamp}${ext}`;
                await storage.put(storagePath, filename === 'badge-icon' ? iconBytes : file.filepath, this.user._id);
                uploadedPaths.push(storagePath);
                setFields[pathField] = storagePath;
                setFields[updatedAtField] = filename === 'badge-icon' ? stamp : new Date().toISOString();
                if (oldPath && oldPath !== storagePath) obsoletePaths.push(oldPath);
            } else if (remove && oldPath) {
                unsetFields[pathField] = '';
                unsetFields[updatedAtField] = '';
                obsoletePaths.push(oldPath);
            }
        };
        let metadataWriteStarted = false;
        try {
            await uploadAsset(backgroundFile, 'profile-background', 'backgroundImagePath', 'backgroundImageUpdatedAt', removeBackground);
            await uploadAsset(acImageFile, 'ac-effect', 'acImagePath', 'acImageUpdatedAt', removeAcImage);
            await uploadAsset(themeSoundFile, 'theme-sound', 'themeSoundPath', 'themeSoundUpdatedAt', removeThemeSound);
            await uploadAsset(iconImageFile, 'badge-icon', 'iconImagePath', 'iconImageUpdatedAt', removeIconImage);
            if (Object.keys(setFields).length || Object.keys(unsetFields).length) {
                const update: any = {};
                if (Object.keys(setFields).length) update.$set = setFields;
                if (Object.keys(unsetFields).length) update.$unset = unsetFields;
                metadataWriteStarted = true;
                const result = await this.ctx.db.collection('badge').updateOne({
                    _id: id,
                    ...(domainId ? { domainId } : { domainId: { $exists: false } }),
                }, update);
                if (result.matchedCount === 0) throw new NotFoundError(`Badge ${id} is not exist!`);
                // Selected badge artwork is hydrated into the ordinary user cache as well.
                deleteUserCache(true);
            }
        } catch (error) {
            let disposable = uploadedPaths;
            if (metadataWriteStarted) {
                // A failed database acknowledgement may still have committed. Never delete referenced artwork.
                try {
                    const current = await this.ctx.db.collection('badge').findOne({
                        _id: id, ...(domainId ? { domainId } : { domainId: { $exists: false } }),
                    });
                    disposable = uploadedPaths.filter((storagePath) => !Object.values(current || {}).includes(storagePath));
                } catch { disposable = []; }
            }
            if (disposable.length) await storage.del(disposable, this.user._id).catch(() => {});
            throw error;
        }
        if (obsoletePaths.length) storage.del(obsoletePaths, this.user._id).catch(() => {});
        this.response.redirect = this.url('badge_detail', { id });
    }

    @param('id', Types.PositiveInt, true)
    async postUploadBackgroundVideo(_: string, id: number) {
        await saveBadgeBackgroundMedia(this, id);
    }

    @param('id', Types.PositiveInt, true)
    async postClearBackgroundVideo(_: string, id: number) {
        const domainId = getBadgeDomainScope(this);
        const badge = await BadgeModel.badgeGet(this.ctx, id, domainId);
        if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
        const result = await this.ctx.db.collection('badge').updateOne({
            _id: id,
            ...(domainId ? { domainId } : { domainId: { $exists: false } }),
            backgroundVideoPath: badge.backgroundVideoPath || { $exists: false },
        }, { $unset: { backgroundVideoPath: '', backgroundVideoPosterPath: '', backgroundVideoUpdatedAt: '' } });
        if (!result.matchedCount) throw new ValidationError('backgroundVideo');
        await deleteBackgroundVideo(
            [badge.backgroundVideoPath, badge.backgroundVideoPosterPath].filter(Boolean) as string[], this.user._id,
        ).catch(() => {});
        this.response.redirect = this.url(getBadgeManageRoutes(this).editRoute, { id });
    }

    @param('id', Types.PositiveInt, true)
    async postDelete(_: string, id: number) {
        const domainId = getBadgeDomainScope(this);
        const badge = await BadgeModel.badgeGet(this.ctx, id, domainId);
        if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
        await BadgeModel.badgeDel(this.ctx, id, domainId);
        const assetPaths = [badge?.backgroundImagePath, badge?.acImagePath, badge?.themeSoundPath, badge?.iconImagePath].filter(Boolean) as string[];
        if (assetPaths.length) storage.del(assetPaths, this.user._id).catch(() => {});
        await deleteBackgroundVideo(
            [badge.backgroundVideoPath, badge.backgroundVideoPosterPath].filter(Boolean) as string[], this.user._id,
        ).catch(() => {});
        this.response.redirect = this.url(getBadgeManageRoutes(this).manageRoute);
    }
}

abstract class BadgeAssetHandler extends Handler {
    noCheckPermView = true;
    protected abstract readonly assetField: keyof Badge;
    protected abstract readonly assetName: string;

    @param('id', Types.PositiveInt, true)
    async get(_: string, id: number) {
        const badge = await BadgeModel.badgeGet(this.ctx, id, getBadgeDomainScope(this));
        const assetPath = badge?.[this.assetField] as string | undefined;
        if (!assetPath) throw new NotFoundError(`Badge ${this.assetName} ${id} is not exist!`);
        const meta = await storage.getMeta(assetPath);
        if (!meta) throw new NotFoundError(`Badge ${this.assetName} ${id} is not exist!`);
        if (await assetDelivery.tryRedirectAsset(this, { path: assetPath, meta,
            ...(['backgroundImagePath', 'acImagePath', 'iconImagePath'].includes(this.assetField) ? { decoration: 'badge' as const } : {}),
        })) return;
        this.response.body = await storage.get(assetPath, undefined, meta);
        this.response.type = meta['Content-Type'] || lookup(assetPath) || 'application/octet-stream';
        this.response.addHeader('Cache-Control', 'private, max-age=300');
        this.response.addHeader('Vary', 'Cookie, Authorization');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        setMediaCacheHeaders(this, { path: assetPath, meta });
    }
}

class BadgeBackgroundImageHandler extends BadgeAssetHandler {
    protected readonly assetField = 'backgroundImagePath' as const;
    protected readonly assetName = 'background';
}

export class BadgeIconImageHandler extends BadgeAssetHandler {
    protected readonly assetField = 'iconImagePath' as const;
    protected readonly assetName = 'icon';
}

export class BadgeBackgroundVideoHandler extends Handler {
    noCheckPermView = true;
    protected readonly poster: boolean = false;

    @param('id', Types.PositiveInt, true)
    async get(_: string, id: number) {
        const domainId = getBadgeDomainScope(this);
        const badge = await BadgeModel.badgeGet(this.ctx, id, domainId);
        const mediaPath = this.poster ? badge?.backgroundVideoPosterPath : badge?.backgroundVideoPath;
        const prefix = domainId ? `domain/${domainId}/badge/${id}/profile-video` : `badge/${id}/profile-video`;
        if (!mediaPath || !isBackgroundVideoPath(prefix, mediaPath, this.poster)) {
            throw new NotFoundError(`Badge background video ${id} is not exist!`);
        }
        // Media bytes are served by object storage; never stream a large video through Hydro.
        await redirectBackgroundVideo(this, mediaPath, badge.backgroundVideoUpdatedAt || '');
    }
}

export class BadgeBackgroundVideoPosterHandler extends BadgeBackgroundVideoHandler {
    protected readonly poster = true;
}

export class BadgeAcImageHandler extends BadgeAssetHandler {
    protected readonly assetField = 'acImagePath' as const;
    protected readonly assetName = 'AC effect';

    @param('id', Types.PositiveInt, true)
    @param('size', Types.PositiveInt, true)
    async get(domainId: string, id: number, size?: number) {
        if (size !== 384 && size !== 768) {
            await super.get(domainId, id);
            return;
        }
        const badge = await BadgeModel.badgeGet(this.ctx, id, getBadgeDomainScope(this));
        if (!badge?.acImagePath) throw new NotFoundError(`Badge AC effect ${id} is not exist!`);
        const meta = await storage.getMeta(badge.acImagePath);
        if (!meta) throw new NotFoundError(`Badge AC effect ${id} is not exist!`);
        const isPng = `${meta['Content-Type'] || ''}`.split(';')[0].trim().toLowerCase() === 'image/png';
        const preview = isPng ? await badgeAcImageCache.get({
            path: badge.acImagePath,
            version: `${badge.acImageUpdatedAt || ''}:${meta.etag || ''}`,
            size: meta.size,
            load: () => storage.get(badge.acImagePath!, undefined, meta),
        }, size) : null;
        if (await assetDelivery.tryRedirectAsset(this, {
            path: badge.acImagePath, decoration: 'badge',
            meta: preview ? { ...meta, size: preview.byteLength, 'Content-Type': 'image/png', remoteAsset: undefined } : meta,
            ...(preview ? { load: () => preview, variant: `badge-ac-png-area-v1-${size}` } : {}),
        })) return;
        this.response.body = preview || await storage.get(badge.acImagePath, undefined, meta);
        this.response.type = preview ? 'image/png' : meta['Content-Type'] || lookup(badge.acImagePath) || 'application/octet-stream';
        this.response.addHeader('Cache-Control', 'private, max-age=300');
        this.response.addHeader('Vary', 'Cookie, Authorization');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        setMediaCacheHeaders(this, {
            path: badge.acImagePath,
            meta: preview ? { ...meta, size: preview.byteLength, 'Content-Type': 'image/png', remoteAsset: undefined } : meta,
            ...(preview ? { variant: `badge-ac-png-area-v1-${size}` } : {}),
        });
    }
}

class BadgeThemeSoundHandler extends BadgeAssetHandler {
    protected readonly assetField = 'themeSoundPath' as const;
    protected readonly assetName = 'theme sound';
}

class BadgeDetailHandler extends Handler {
    @param('id', Types.PositiveInt, true)
    async get(domainId: string, id: number) {
        const badgeDomainId = getBadgeDomainScope(this);
        const badge = await BadgeModel.badgeGet(this.ctx, id, badgeDomainId);
        if (!badge) throw new NotFoundError(`Badge ${id} is not exist!`);
        // Lottery-granted temporary badges deliberately do not enter
        // badge.users (that field denotes a permanent manual assignment), but
        // they are still active holders and should be visible on this page.
        const holderUids = await this.ctx.db.collection('userBadge').distinct('owner', {
            badgeId: id,
            ...(badgeDomainId ? { domainId: badgeDomainId } : { domainId: { $exists: false } }),
        });
        const udict = await user.getList(domainId, holderUids);
        this.response.template = 'badge_detail.html';
        this.response.body = { badge: { ...badge, iconUrl: getBadgeIconUrl(this.domain._id, badge), users: holderUids }, udict };
    }
}

export async function apply(ctx: Context) {
    // Only the two known scheduler-owned legacy definitions are migrated.
    for (const [kind, config] of Object.entries(SPECIAL_BADGES)) {
        const badge = await ctx.db.collection('badge').findOne({
            title: config.title,
            content: kind === 'shadow' ? { $in: [config.content, LEGACY_SHADOW_BADGE_CONTENT] } : config.content,
            domainId: { $exists: false }, manualAssignmentVersion: { $ne: 1 },
        });
        if (badge) {
            await migrateWeeklyAutomaticBadge(ctx, badge._id, kind === 'strongest' ? 'weekly_rp' : 'weekly_ac', nextSunday22());
        }
    }
    // A teacher may have assigned holders to this automatic badge. That guards
    // ownership migration, but must not keep its known old award description.
    const automaticShadow = {
        title: SPECIAL_BADGES.shadow.title, content: LEGACY_SHADOW_BADGE_CONTENT, domainId: { $exists: false },
        $or: [{ automaticSource: 'weekly_ac' }, { automaticGrantVersion: 1 }],
    };
    const shadowBadge = await ctx.db.collection('badge').findOne(automaticShadow);
    if (shadowBadge) await ctx.db.collection('badge').updateOne({ _id: shadowBadge._id, ...automaticShadow }, {
        $set: { content: SPECIAL_BADGES.shadow.content },
    });
    const badgeDomains = await ctx.db.collection('badge').distinct('domainId', { domainId: { $exists: true } });
    const legacyDomain = await DomainModel.get('system');
    if (legacyDomain) await importLegacyLotteryAutomaticBadges(ctx, legacyDomain);
    for (const domainId of badgeDomains) {
        const domain = await DomainModel.get(domainId);
        if (domain) await importLegacyLotteryAutomaticBadges(ctx, domain);
    }
    await ctx.inject(['worker'], (c) => {
        c.worker.addHandler(SPECIAL_BADGE_TASK, async () => assignSpecialBadges(ctx));
    });
    if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
        const exists = await ctx.db.collection('schedule').countDocuments({ type: 'schedule', subType: SPECIAL_BADGE_TASK });
        if (!exists) {
            await ctx.db.collection('schedule').insertOne({
                _id: new ObjectId(),
                type: 'schedule',
                subType: SPECIAL_BADGE_TASK,
                executeAfter: nextSunday22(),
                interval: [1, 'week'],
            });
        }
    }

    ctx.Route('badge_manage', '/manage/badge', BadgeManageHandler);
    ctx.Route('badge_add', '/badge/add', BadgeAddHandler);
    ctx.Route('badge_edit', '/badge/:id/edit', BadgeEditHandler);
    ctx.Route('domain_badge_manage', '/domain/badge', BadgeManageHandler);
    ctx.Route('domain_badge_add', '/domain/badge/add', BadgeAddHandler);
    ctx.Route('domain_badge_edit', '/domain/badge/:id/edit', BadgeEditHandler);
    ctx.Route('badge_background_webp_upload', '/badge/:id/background-webp', BadgeBackgroundWebpUploadHandler);
    ctx.Route('domain_badge_background_webp_upload', '/domain/badge/:id/background-webp', BadgeBackgroundWebpUploadHandler);
    ctx.Route('badge_background_image', '/badge/:id/background', BadgeBackgroundImageHandler);
    ctx.Route('badge_background_video', '/badge/:id/background-video', BadgeBackgroundVideoHandler);
    ctx.Route('badge_background_video_poster', '/badge/:id/background-video-poster', BadgeBackgroundVideoPosterHandler);
    ctx.Route('badge_ac_image', '/badge/:id/ac-image', BadgeAcImageHandler);
    ctx.Route('badge_icon_image', '/badge/:id/icon-image', BadgeIconImageHandler);
    ctx.Route('badge_theme_sound', '/badge/:id/theme-sound', BadgeThemeSoundHandler);
    ctx.Route('badge_detail', '/badge/:id', BadgeDetailHandler);
    ctx.Route('user_badge_manage', '/mybadge', UserBadgeManageHandler, PRIV.PRIV_USER_PROFILE);
    ctx.injectUI(
        'ControlPanel', 'badge_manage', {}, PRIV.PRIV_ALL,
        (handler) => workspace.isLegacyOwner(handler.user._id),
    );
    ctx.injectUI(
        'DomainManage', 'domain_badge_manage',
        { family: 'Properties', icon: 'crown', before: 'domain_edit' },
        PERM.PERM_EDIT_DOMAIN,
        (handler) => !!handler.domain?.workspaceId
            && workspace.resolveDomainWorkspaceId(handler.domain) !== workspace.LEGACY_WORKSPACE_ID,
    );
    ctx.injectUI('UserDropdown', 'user_badge_manage', () => ({ icon: 'crown', displayName: 'user_badge_manage' }));
    ctx.i18n.load('zh', {
        Badge: '徽章',
        badge_manage: '徽章管理',
        domain_badge_manage: '徽章管理',
        badge_add: '添加徽章',
        badge_edit: '编辑徽章',
        badge_detail: '徽章详情',
        'create at': '创建于',
        'badge ID': '徽章ID',
        'Only students in this scope can receive these badges.': '仅当前管理范围内的学员可以获得这些徽章。',
        'badge title': '徽章标题',
        'badge short': '徽章简称',
        user_badge_manage: '我的徽章',
        'get at': '获取时间',
        Enable: '启用',
        'badge background color': '徽章背景色',
        'badge font color': '徽章字体色',
        'Badge profile background': '徽章个人主页背景图',
        'Upload a wide image to display behind the holder\'s profile information.':
            '上传横向图片，作为获得者个人主页顶部的背景。',
        'Recommended size: 1600 x 500 (16:5), JPG, PNG, WebP or GIF, up to 8 MB.':
            '建议尺寸：1600 x 500（16:5），支持 JPG、PNG、WebP、GIF，最大 8 MB。GIF 将在个人主页背景中自动播放。',
        'Current profile background': '当前个人主页背景图',
        'Remove current profile background': '移除当前个人主页背景图',
        'Badge AC effect': '徽章满分 AC 动画图',
        'Upload a transparent PNG displayed after a holder earns a full-score AC.':
            '上传透明 PNG，获得者满分 AC 后会播放该动画图。',
        'Recommended size: 1200 x 800, transparent PNG, up to 8 MB.':
            '建议尺寸：1200 x 800，透明 PNG，最大 8 MB。',
        'Current AC effect image': '当前满分 AC 动画图',
        'Remove current AC effect image': '移除当前满分 AC 动画图',
        'Badge theme sound': '徽章主题音效',
        'Upload an MP3, WAV, OGG or M4A sound played with the full-score AC effect.':
            '上传 MP3、WAV、OGG 或 M4A 音效，满分 AC 动画播放时同步播放。',
        'Recommended length: 2-10 seconds, up to 10 MB.':
            '建议时长：2-10 秒，最大 10 MB。',
        'Remove current badge theme sound': '移除当前徽章主题音效',
        'Simulate AC': '模拟 AC',
        'Preview the saved effect or files currently selected above. No student data will be changed.':
            '预览已保存的效果或上方刚选择的文件，不会修改任何学员数据。',
        'Please upload an AC effect image or theme sound before previewing.':
            '请先上传满分 AC 动画图或主题音效，再进行模拟。',
        'hex color code': '十六进制颜色代码',
        'badge preview': '徽章预览',
        'badge assignment': '徽章分配',
        'User to assign this badge': '欲分配此徽章的用户',
        'Display name, max 3 chars recommended': '显示名，建议3字以内',
        'Also used as badge hover text': '另作徽章悬停时内容',
        'Badge Owners': '持有徽章',
        'Sorry, there are no badges.': '抱歉，这里没有徽章。',
        'Sorry, You don\'t have any badge.': '抱歉，你还没有徽章。',
        'Hover over a badge to view its title; click a badge to open its introduction page.': '鼠标悬停至徽章可查看徽章标题，单击徽章可打开徽章介绍页。',
        'If you have any questions about badge validity, please contact the administrator.': '对徽章存续等有任何问题的，请联系站点管理员。',
        'Current Badge': '当前徽章',
        'No Badge Enabled': '您暂未启用任何徽章',
        'Reset Badge': '重置徽章',
    });
    ctx.i18n.load('en', {
        Badge: 'Badge',
        badge_manage: 'Badge Manage',
        badge_add: 'Badge Add',
        badge_edit: 'Badge Edit',
        badge_detail: 'Badge Detail',
        'create at': 'Create At',
        'badge id': 'Badge ID',
        'badge title': 'Badge Title',
        'badge short': 'Badge Short',
        user_badge_manage: 'My Badge',
        'get at': 'Get At',
        enable: 'Enable',
        'badge background color': 'Badge Background Color',
        'badge font color': 'Badge Font Color',
        'Badge profile background': 'Badge Profile Background',
        'Upload a wide image to display behind the holder\'s profile information.':
            'Upload a wide image to display behind the holder\'s profile information.',
        'Recommended size: 1600 x 500 (16:5), JPG, PNG, WebP or GIF, up to 8 MB.':
            'Recommended size: 1600 x 500 (16:5), JPG, PNG, WebP or GIF, up to 8 MB. '
            + 'GIFs play automatically on the profile background.',
        'Current profile background': 'Current Profile Background',
        'Remove current profile background': 'Remove current profile background',
        'Badge AC effect': 'Badge Full-score AC Effect',
        'Upload a transparent PNG displayed after a holder earns a full-score AC.':
            'Upload a transparent PNG displayed after a holder earns a full-score AC.',
        'Recommended size: 1200 x 800, transparent PNG, up to 8 MB.':
            'Recommended size: 1200 x 800, transparent PNG, up to 8 MB.',
        'Current AC effect image': 'Current Full-score AC Effect Image',
        'Remove current AC effect image': 'Remove Current Full-score AC Effect Image',
        'Badge theme sound': 'Badge Theme Sound',
        'Upload an MP3, WAV, OGG or M4A sound played with the full-score AC effect.':
            'Upload an MP3, WAV, OGG or M4A sound played with the full-score AC effect.',
        'Recommended length: 2-10 seconds, up to 10 MB.':
            'Recommended length: 2-10 seconds, up to 10 MB.',
        'Remove current badge theme sound': 'Remove Current Badge Theme Sound',
        'Simulate AC': 'Simulate AC',
        'Preview the saved effect or files currently selected above. No student data will be changed.':
            'Preview the saved effect or files currently selected above. No student data will be changed.',
        'Please upload an AC effect image or theme sound before previewing.':
            'Please upload an AC effect image or theme sound before previewing.',
        'hex color code': 'Hex Color Code',
        'badge preview': 'Badge Preview',
        'badge assignment': 'Badge Assignment',
        'User to assign this badge': 'User to assign this badge',
        'Display name, max 3 chars recommended': 'Display name, max 3 chars recommended',
        'Also used as badge hover text': 'Also used as badge hover text',
        'Badge Owners': 'Badge Owners',
        'Sorry, there are no badges.': 'Sorry, there are no badges.',
        'Sorry, You don\'t have any badge.': 'Sorry, You don\'t have any badge.',
        'Hover over a badge to view its title; click a badge to open its introduction page.': 'Hover over a badge to view its title; click a badge to open its introduction page.',
        'If you have any questions about badge validity, please contact the administrator.': 'If you have any questions about badge validity, please contact the administrator.',
        'Current Badge': 'Current Badge',
        'No Badge Enabled': 'No Badge Enabled',
        'Reset Badge': 'Reset Badge',
    });
}
