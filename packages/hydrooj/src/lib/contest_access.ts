import type { Tdoc } from '../interface';
import { PERM, PRIV } from '../model/builtin';
import type { User } from '../model/user';
import { normalizeStudentLevel } from './student_level';

type ContestAudience = Pick<Tdoc, 'owner' | 'maintainer' | 'rule' | 'targetStudentLevels' | 'title' | 'beginAt'>;

// Published weekly contests use titles such as “周赛（12月7日-12月13日）”.
// Use explicit whitespace so the same expression works in JavaScript and MongoDB.
const weeklyContestTitle = new RegExp('^[\t-\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*(?:周赛|週賽)');

/** Always evaluate management rights in the contest's source domain. */
export function canManageContestAudience(viewer: User, tdoc?: Pick<Tdoc, 'owner' | 'maintainer'>) {
    return viewer.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || viewer.hasPerm(PERM.PERM_EDIT_CONTEST)
        || viewer.hasPerm(PERM.PERM_EDIT_DOMAIN)
        || (!!tdoc && viewer.own(tdoc));
}

export function canViewContest(viewer: User, tdoc: ContestAudience, now = new Date()) {
    if (tdoc.rule === 'homework') return true;
    const waitingForWeeklyStart = weeklyContestTitle.test(tdoc.title)
        && !(tdoc.beginAt instanceof Date && tdoc.beginAt <= now);
    if (!waitingForWeeklyStart && !tdoc.targetStudentLevels?.length) return true;
    if (canManageContestAudience(viewer, tdoc)) return true;
    return !waitingForWeeklyStart && viewer._id > 0
        && tdoc.targetStudentLevels.includes(normalizeStudentLevel(viewer.studentLevel));
}

/** Apply before pagination so hidden contests never consume a page's slots. */
export function contestVisibilityQuery(viewer: User, domainId: string, manageableDomainIds: string[] = [], now = new Date()) {
    if (viewer.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return {};
    const overrides: Record<string, any>[] = [{ rule: 'homework' }];
    if (viewer._id > 0) overrides.push({ owner: viewer._id }, { maintainer: viewer._id });
    const managedDomains = canManageContestAudience(viewer) ? [domainId, ...manageableDomainIds] : manageableDomainIds;
    if (managedDomains.length) overrides.push({ domainId: { $in: managedDomains } });
    return {
        $or: [
            ...overrides,
            {
                $and: [
                    { $or: [{ title: { $not: weeklyContestTitle } }, { beginAt: { $lte: now } }] },
                    {
                        $or: [
                            { targetStudentLevels: null },
                            { targetStudentLevels: { $size: 0 } },
                            ...(viewer._id > 0 ? [{ targetStudentLevels: normalizeStudentLevel(viewer.studentLevel) }] : []),
                        ],
                    },
                ],
            },
        ],
    };
}
