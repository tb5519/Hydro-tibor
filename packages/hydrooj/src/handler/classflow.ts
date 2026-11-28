import type { Context } from '../context';
import { AccessDeniedError, UserFacingError, ValidationError } from '../error';
import { ingestClassFlowLesson } from '../lib/classflow_class_time';
import { PERM, PRIV } from '../model/builtin';
import {
    checkAuthorization, classFlowConfig, classFlowStudentManagement, classFlowTeacherStatus, createLoginCode, getClassFlowTeacher,
    redeemLoginCode, requireClassFlowConfig, verifyServiceClient,
} from '../model/classflow';
import user from '../model/user';
import { Handler } from '../service/server';

function isTeacherSession(h: Handler) {
    return h.session._id && h.session.uid === h.user._id && !h.session.sudoUid && h.session.scope === PERM.PERM_ALL.toString()
        && !h.request.headers.authorization && h.request.query.sid === undefined;
}

class ClassFlowBrowserHandler extends Handler {
    noCheckPermView = true;

    prepare() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Referrer-Policy', 'no-referrer');
    }
}

class SchedulePage extends ClassFlowBrowserHandler {
    async get() {
        const config = requireClassFlowConfig();
        if (!isTeacherSession(this) || !await classFlowTeacherStatus(this.user._id, config)) throw new AccessDeniedError();
        const entry = new URL('/onebyone/start', config.embedOrigin);
        entry.searchParams.set('surface', 'embed');
        entry.searchParams.set('expected_sub', String(this.user._id));
        const direct = config.callbacks.map((callback) => new URL(callback)).find((callback) => callback.origin !== config.embedOrigin);
        const standalone = direct && new URL('/onebyone/start', direct.origin);
        standalone?.searchParams.set('expected_sub', String(this.user._id));
        this.response.template = 'classflow_schedule.html';
        this.response.body = { classFlowEmbedUrl: entry.href, classFlowStandaloneUrl: standalone?.href };
    }
}

class Authorize extends ClassFlowBrowserHandler {
    async get() {
        const config = requireClassFlowConfig();
        const { redirectUri, state, challenge } = checkAuthorization(this.request.query, config);
        const callback = new URL(redirectUri);
        callback.searchParams.set('state', state);
        if (this.request.headers.authorization || this.request.query.sid !== undefined) throw new AccessDeniedError();
        if (!this.user._id) {
            if (callback.origin === config.embedOrigin && this.request.headers['sec-fetch-dest'] === 'iframe') {
                callback.searchParams.set('error', 'login_required');
                this.response.redirect = callback.href;
                return;
            }
            const params = new URLSearchParams({ client_id: 'classflow', response_type: 'code',
                code_challenge_method: 'S256', code_challenge: challenge, redirect_uri: redirectUri, state });
            this.session.classFlowReturn = { path: `/classflow/authorize?${params}`, expires: Date.now() + 10 * 60_000 };
            this.response.redirect = this.url('user_login');
            return;
        }
        if (!isTeacherSession(this)) throw new AccessDeniedError();
        if (!await classFlowTeacherStatus(this.user._id, config)) {
            callback.searchParams.set('error', 'access_denied');
        } else {
            const version = await user.getLoginSessionVersion(this.user._id);
            callback.searchParams.set('code', await createLoginCode(this.user._id, version, redirectUri, challenge));
        }
        this.response.redirect = callback.href;
    }
}

class StudentManagement extends ClassFlowBrowserHandler {
    async get() {
        requireClassFlowConfig();
        if (!isTeacherSession(this)) throw new AccessDeniedError();
        const { route, args } = await classFlowStudentManagement(this.user._id);
        this.response.redirect = this.url(route, args);
    }
}

class Backchannel extends Handler {
    noCheckPermView = true;

    prepare() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.type = 'application/json';
        verifyServiceClient(this.request.headers.authorization, requireClassFlowConfig().secret);
        if (!/^application\/json(?:\s*;|$)/i.test(String(this.request.headers['content-type'] || ''))
            || !this.request.body || typeof this.request.body !== 'object' || Array.isArray(this.request.body)) throw new ValidationError('request');
    }

    async onerror(error: Error & { code?: number, msg?: () => string }) {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.status = error instanceof ValidationError ? 400 : error instanceof UserFacingError ? error.code : 500;
        this.response.body = { error: error instanceof UserFacingError ? error.name : 'server_error' };
    }
}

class TokenExchange extends Backchannel {
    async post() {
        this.response.body = await redeemLoginCode(this.request.body, requireClassFlowConfig());
    }
}

class TeacherRoster extends Backchannel {
    async post() {
        const { sub } = this.request.body;
        if (typeof sub !== 'string' || !/^[1-9]\d*$/.test(sub) || !Number.isSafeInteger(+sub)) throw new ValidationError('sub');
        this.response.body = await getClassFlowTeacher(+sub);
    }
}

class ClassFlowLesson extends Backchannel {
    async post() {
        this.response.body = await ingestClassFlowLesson(this.request.body);
    }
}

export function apply(ctx: Context) {
    ctx.Route('manage_classflow', '/manage/classflow', SchedulePage);
    ctx.Route('classflow_student_management', '/classflow/student-management', StudentManagement);
    ctx.Route('classflow_authorize', '/classflow/authorize', Authorize);
    ctx.Route('classflow_token', '/classflow/token', TokenExchange);
    ctx.Route('classflow_classes', '/classflow/classes', ClassFlowLesson);
    ctx.Route('classflow_roster', '/classflow/roster', TeacherRoster);
    ctx.injectUI('ControlPanel', 'manage_classflow', { icon: 'calendar', before: 'manage_script' }, PRIV.PRIV_EDIT_SYSTEM,
        (h: Handler) => h.UiContext.classFlowTeacher === true);
    ctx.injectUI('DomainManage', 'manage_classflow', { family: 'Properties', icon: 'calendar', before: 'domain_edit' },
        (h: Handler) => h.UiContext.classFlowTeacher === true);
    ctx.on('handler/after', async (h: Handler) => {
        if (h.request.method !== 'get' && h.request.method !== 'GET') return;
        const onWorkspace = h.response.template === 'workspace_dashboard.html' && h.response.body?.showClassFlow;
        const onDomain = h.request.path.startsWith('/domain/') && h.user.hasPerm(PERM.PERM_EDIT_DOMAIN);
        const onManage = h.request.path.startsWith('/manage') && h.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (!h.response.template || (!onWorkspace && !onDomain && !onManage) || !isTeacherSession(h)) return;
        const config = classFlowConfig();
        if (!config) return;
        const status = await classFlowTeacherStatus(h.user._id, config);
        h.UiContext.classFlowTeacher = !!status;
        h.UiContext.classFlowNeedsOnboarding = !!status?.needsOnboarding;
    });
}
