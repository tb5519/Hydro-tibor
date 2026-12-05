import type { Context } from '../context';
import { AccessDeniedError } from '../error';
import { platformUsageRange } from '../lib/platform_lesson_usage';
import { isPlatformOwnerAccount } from '../lib/platform_owner';
import { startPlatformTrtcUsage } from '../lib/platform_trtc_usage';
import { PERM } from '../model/builtin';
import { platformLessonDiagnostics } from '../model/platform_lesson_diagnostics';
import { platformLessonReport } from '../model/platform_lesson_report';
import { Handler } from '../service/server';

export function isPlatformOwner(h: Handler) {
    return isPlatformOwnerAccount(h.user)
        && !!h.session?._id && h.session.uid === h.user._id && !h.session.sudoUid
        && h.session.scope === PERM.PERM_ALL.toString() && !h.request.headers.authorization && h.request.query.sid === undefined;
}

class PlatformUsageHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (!isPlatformOwner(this)) throw new AccessDeniedError();
        const { dateFrom, dateTo } = this.request.query;
        const range = platformUsageRange(dateFrom, dateTo);
        const [usage, diagnostics] = await Promise.all([
            platformLessonReport(range),
            platformLessonDiagnostics(range.start, range.end, this.request.query),
        ]);
        this.response.body = { ...usage, diagnostics };
        this.response.template = 'manage_platform_usage.html';
    }
}

export function apply(ctx: Context) {
    ctx.Route('manage_platform_usage', '/manage/platform/usage', PlatformUsageHandler);
    ctx.injectUI('PlatformManage', 'manage_platform_usage', {}, isPlatformOwner);
    ctx.on('app/started', () => startPlatformTrtcUsage());
}
