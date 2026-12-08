export interface ThemeBadgeGrant {
    id: number;
    at: number;
}

/** A badge's grant time belongs to the user; equipping it or editing its artwork does not change it. */
export function hasNewerThemeBadge(candidate: ThemeBadgeGrant | null, previous: ThemeBadgeGrant | null): boolean {
    return !!candidate && (!previous || candidate.at > previous.at
        || (candidate.at === previous.at && candidate.id > previous.id));
}

/** A manual choice covers every recorded grant seen at the time of the click. */
export function badgeChoiceBaseline(latest: ThemeBadgeGrant | null, now: Date): ThemeBadgeGrant {
    const choice = { at: now.getTime(), id: 0 };
    return latest && hasNewerThemeBadge(latest, choice) ? latest : choice;
}

export function latestThemeBadge(
    cards: readonly { id: number; getAt?: Date | string | null }[],
    eligibleIds: ReadonlySet<number>,
): ThemeBadgeGrant | null {
    let latest: ThemeBadgeGrant | null = null;
    for (const card of cards) {
        if (!eligibleIds.has(card.id)) continue;
        const at = typeof card.getAt === 'string' ? Date.parse(card.getAt) : card.getAt?.getTime();
        const candidate = { id: card.id, at: Number.isFinite(at) ? at! : 0 };
        if (hasNewerThemeBadge(candidate, latest)) latest = candidate;
    }
    return latest;
}
