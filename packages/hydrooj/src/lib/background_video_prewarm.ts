import type { Context } from '../context';
import type { DomainDoc, User } from '../interface';
import { PERM, PRIV } from '../model/builtin';
import workspace from '../model/workspace';
import { isBackgroundVideoPath } from './background_video_path';
import { getHomePosterConfig } from './home_poster';
import {
    profileBackgroundChoice, profileBackgroundProjection, profileVideoKind, selectProfileBackground, validProfileVideo,
} from './profile_badge_background';
import { badgeGrantProjection, badgeOwnershipDates, resolveBadgeLifetimes } from './user_badge_gallery';

interface WarmVideo { url: string; poster: string; desktopOnly?: boolean; kind?: 'webp' }
type RouteUrl = (routeName: string, args?: any) => string;

/** The current domain's public homepage video needs no extra database reads. */
export function getHomeBackgroundVideoWarmup(
    currentDomain: Pick<DomainDoc, '_id' | 'workspaceId' | 'homePoster'>,
    currentUser: Pick<User, '_id'>,
    routeUrl: RouteUrl,
) {
    const items: WarmVideo[] = [];
    const result = { scope: `${currentUser._id}:${currentDomain._id}`, items };
    const home = getHomePosterConfig(currentDomain);
    const homePrefix = `domain/${currentDomain._id}/home-video`;
    const usesPopoutImage = home.layout === 'popout' && !!home.image;
    if (!usesPopoutImage && home.videoUpdatedAt && isBackgroundVideoPath(homePrefix, home.videoPath)) {
        items.push({
            desktopOnly: true,
            url: routeUrl('home_background_video', { query: { v: home.videoUpdatedAt } }),
            poster: isBackgroundVideoPath(homePrefix, home.videoPosterPath, true)
                ? routeUrl('home_background_video_poster', { query: { v: home.videoUpdatedAt } }) : '',
        });
    }
    return result;
}

/** Only stable application URLs leave the server; signed object URLs stay transient. */
export async function getBackgroundVideoWarmup(
    ctx: Context,
    currentDomain: Pick<DomainDoc, '_id' | 'workspaceId' | 'homePoster'>,
    currentUser: User,
    routeUrl: RouteUrl,
    now = new Date(),
): Promise<{ scope: string; items: WarmVideo[] }> {
    const result = getHomeBackgroundVideoWarmup(currentDomain, currentUser, routeUrl);
    const { items } = result;
    // The selected homepage decoration already has a deliberately public
    // GET/HEAD route. Never inspect or expose another domain's homepage here.
    if (currentUser._id <= 1 || !currentUser.hasPriv(PRIV.PRIV_USER_PROFILE) || !currentUser.hasPerm(PERM.PERM_VIEW)) return result;
    const legacy = workspace.resolveDomainWorkspaceId(currentDomain) === workspace.LEGACY_WORKSPACE_ID;
    const scope = legacy ? { domainId: { $exists: false } } : { domainId: currentDomain._id };
    const db = ctx.db as any;
    const owned = await db.collection('userBadge').find({ owner: currentUser._id, ...scope })
        .project({ badgeId: 1, getAt: 1 }).toArray();
    const ids = [...new Set<number>(owned.map((row: any) => row.badgeId)
        .filter((id: any) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return result;
    const badges = await db.collection('badge').find({ _id: { $in: ids }, ...scope }).project({
        _id: 1, users: 1, backgroundImagePath: 1, backgroundVideoPath: 1,
        backgroundVideoPosterPath: 1, backgroundVideoUpdatedAt: 1,
    }).toArray();
    if (!badges.some((badge: any) => badge.backgroundVideoPath)) return result;
    const [grants, account] = await Promise.all([
        db.collection('lottery.badgeGrant').find({ uid: currentUser._id, ...scope }).project(badgeGrantProjection).toArray(),
        db.collection('user').findOne({ _id: currentUser._id }, { projection: profileBackgroundProjection }),
    ]);
    const dates = badgeOwnershipDates(owned);
    const lifetimes = resolveBadgeLifetimes(currentUser._id, badges, grants, now, dates);
    const badgeDomainId = legacy ? undefined : currentDomain._id;
    const backgrounds = badges.filter((badge: any) => lifetimes.has(badge._id) && (badge.backgroundImagePath || validProfileVideo(badge, badgeDomainId)))
        .map((badge: any) => ({ id: badge._id, getAt: dates.get(badge._id), badge }));
    const { selected } = selectProfileBackground<{ id: number; getAt: Date | null; badge: any }>(
        backgrounds, profileBackgroundChoice(account, badgeDomainId),
    );
    const theme = selected?.badge;
    const kind = theme && profileVideoKind(theme, badgeDomainId);
    if (kind === 'webp' && theme.backgroundVideoUpdatedAt) {
        // Match the profile's explicit domain path even on the default domain.
        items.push({
            kind: 'webp',
            url: routeUrl('badge_background_video', {
                domainId: currentDomain._id, id: theme._id, query: { v: theme.backgroundVideoUpdatedAt },
            }),
            poster: '',
        });
    } else if (kind === 'video') {
        items.push({
            url: routeUrl('badge_background_video', { id: theme._id, query: { v: theme.backgroundVideoUpdatedAt || '' } }),
            poster: validProfileVideo(theme, badgeDomainId, true)
                ? routeUrl('badge_background_video_poster', { id: theme._id, query: { v: theme.backgroundVideoUpdatedAt || '' } }) : '',
        });
    }
    return result;
}
