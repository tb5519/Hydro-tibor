import { isBackgroundVideoPath } from './background_video_path';
import { hasNewerThemeBadge, latestThemeBadge, type ThemeBadgeGrant } from './badge_theme_choice';

interface BackgroundSelection {
    id: number;
    after: ThemeBadgeGrant;
}

export function profileBackgroundScopeKey(badgeDomainId?: string) {
    return badgeDomainId ? `domain_${Buffer.from(badgeDomainId).toString('hex')}` : 'legacy';
}

export function validProfileVideo(badge: any, badgeDomainId?: string, poster = false) {
    const prefix = `${badgeDomainId ? `domain/${badgeDomainId}/` : ''}badge/${badge._id}/profile-video`;
    return isBackgroundVideoPath(prefix, poster ? badge.backgroundVideoPosterPath : badge.backgroundVideoPath, poster);
}

// WebP and video share the versioned background route, but only video has a player and poster.
export function profileVideoKind(badge: any, badgeDomainId?: string) {
    if (!validProfileVideo(badge, badgeDomainId)) return '';
    return badge.backgroundVideoPath.endsWith('.webp') ? 'webp' : 'video';
}

export const profileBackgroundProjection = { badgeProfileBackgroundChoices: 1, badgeProfileBackgroundLegacy: 1 } as const;

export function profileBackgroundChoice(account: any, badgeDomainId?: string): BackgroundSelection | undefined {
    return account?.badgeProfileBackgroundChoices?.[profileBackgroundScopeKey(badgeDomainId)] || account?.badgeProfileBackgroundLegacy;
}

/** Both the profile and its preloader apply this rule to valid, owned image/video backgrounds only. */
export function selectProfileBackground<T extends { id: number; getAt?: Date | string | null }>(
    backgrounds: T[], choice?: BackgroundSelection,
) {
    const latest = latestThemeBadge(backgrounds, new Set(backgrounds.map((badge) => badge.id)));
    const manual = choice && backgrounds.find((badge) => badge.id === choice.id);
    const selected = manual && !hasNewerThemeBadge(latest, choice.after) ? manual : backgrounds.find((badge) => badge.id === latest?.id);
    return { selected, latest };
}
