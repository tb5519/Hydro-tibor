import type { Context } from '../context';
import { AccessDeniedError } from '../error';
import { platformUsageRange } from '../lib/platform_lesson_usage';
import { startPlatformTrtcUsage } from '../lib/platform_trtc_usage';
import { PERM, PRIV } from '../model/builtin';
import { platformLessonReport } from '../model/platform_lesson_report';
import { Handler } from '../service/server';

// The platform owner's permanent account ID is independent of display names,
// workspace ownership, and the number of classrooms managed by each teacher.
const PLATFORM_OWNER_UID = 2;
export function isPlatformOwner(h: Handler) {
    return h.user._id === PLATFORM_OWNER_UID && h.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        && !!h.session?._id && h.session.uid === PLATFORM_OWNER_UID && !h.session.sudoUid
        && h.session.scope === PERM.PERM_ALL.toString() && !h.request.headers.authorization && h.request.query.sid === undefined;
}

class PlatformUsageHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (!isPlatformOwner(this)) throw new AccessDeniedError();
        const { dateFrom, dateTo } = this.request.query;
        this.response.body = await platformLessonReport(platformUsageRange(dateFrom, dateTo));
        this.response.template = 'manage_platform_usage.html';
    }
}

export function apply(ctx: Context) {
    ctx.Route('manage_platform_usage', '/manage/platform/usage', PlatformUsageHandler);
    ctx.injectUI('PlatformManage', 'manage_platform_usage', {}, isPlatformOwner);
    ctx.on('app/started', () => startPlatformTrtcUsage());
}
