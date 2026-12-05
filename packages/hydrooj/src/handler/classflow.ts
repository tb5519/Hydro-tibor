import type { Context } from '../context';
import { AccessDeniedError, CsrfTokenError, UserAlreadyExistError, UserFacingError, ValidationError } from '../error';
import { ingestClassFlowLesson } from '../lib/classflow_class_time';
import { PERM, PRIV } from '../model/builtin';
import {
    checkAuthorization, classFlowConfig, classFlowCreationScope, classFlowServiceUrl, classFlowStudentManagement, classFlowTeacherStatus,
    createLoginCode, getClassFlowTeacher, redeemLoginCode, requireClassFlowConfig, verifyServiceClient,
} from '../model/classflow';
import { classFlowCreatedAccount, classFlowStudentTarget, createClassFlowStudent, TargetChanged } from '../model/classflow_student_creation';
import domain from '../model/domain';
import user from '../model/user';
import workspace from '../model/workspace';
import { Handler, requireSudo, Types } from '../service/server';

function isClassFlowBrowserSession(h: Handler) {
    return h.session._id && h.session.uid === h.user._id && h.session.scope === PERM.PERM_ALL.toString()
        && !h.request.headers.authorization && h.request.query.sid === undefined;
}

function isClassFlowSession(h: Handler) {
    return isClassFlowBrowserSession(h) && !h.session.sudoUid;
}

async function canReadCalendar(h: Handler) {
    if (!isClassFlowBrowserSession(h) || !h.user.hasPriv(PRIV.PRIV_USER_PROFILE)) return false;
    if (!h.session.sudoUid) return true;
    if (!classFlowConfig()) return false;
    // An authorized teacher may preview the student's own read-only calendar.
    // Recheck the original teacher's roster and actual classroom membership,
    // since the browser can navigate to a different classroom after switching.
    const teacher = await getClassFlowTeacher(h.session.sudoUid).catch((error) => {
        if (error instanceof AccessDeniedError) return null;
        throw error;
    });
    const learner = teacher?.students.find((student) => student.uid === h.user._id);
    if (!learner) return false;
    const classroom = await domain.get(learner.domainId);
    if (!classroom) return false;
    // Legacy accounts may be registered directly in the system (Python) domain.
    // Its account-management scope includes these learners, as the native
    // administrator roster does. Ordinary classrooms use the switch scope.
    return classroom._id === 'system'
        ? workspace.canManageLegacyStudentAccount(h.session.sudoUid, h.user._id)
        : !!await workspace.getStudentSwitchDomain(h.session.sudoUid, h.user._id, classroom);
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
        if (!isClassFlowSession(this)) throw new AccessDeniedError();
        const teacher = await classFlowTeacherStatus(this.user._id, config);
        if (!teacher) throw new AccessDeniedError();
        this.UiContext.classFlowTeacher = true;
        this.UiContext.classFlowNeedsOnboarding = teacher.needsOnboarding;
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
        if (!isClassFlowSession(this)) throw new AccessDeniedError();
        if (!await classFlowTeacherStatus(this.user._id, config)) {
            callback.searchParams.set('error', 'access_denied');
        } else {
            const version = await user.getLoginSessionVersion(this.user._id);
            callback.searchParams.set('code', await createLoginCode(this.user._id, version, redirectUri, challenge));
        }
        this.response.redirect = callback.href;
    }
}

class MySchedule extends ClassFlowBrowserHandler {
    async get() {
        this.response.type = 'application/json';
        if (!await canReadCalendar(this)) throw new AccessDeniedError();
        const { month } = this.request.query;
        if (Object.keys(this.request.query).some((key) => key !== 'month')
            || (month !== undefined && (typeof month !== 'string' || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month)))) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_calendar_query' };
            return;
        }
        const config = classFlowConfig();
        const empty = { available: false, month: month || new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7),
            timeZone: 'Asia/Shanghai', nextLesson: null, lessons: [] };
        if (!config) {
            this.response.body = empty;
            return;
        }
        try {
            const response = await fetch(classFlowServiceUrl(config.embedOrigin, '/onebyone/api/student-calendar'), {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
                headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ uid: this.user._id, month }),
            });
            if (!response.ok) throw new Error('ClassFlow calendar unavailable');
            const data = await response.json();
            if (typeof data?.available !== 'boolean' || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(data.month)
                || (month && data.month !== month) || data.timeZone !== 'Asia/Shanghai' || !Array.isArray(data.lessons)) {
                throw new Error('Invalid ClassFlow calendar');
            }
            const lesson = ({ startAt, endAt, title }: { startAt: string, endAt: string, title: string }) => ({ startAt, endAt, title });
            this.response.body = data.available ? { available: true, month: data.month, timeZone: data.timeZone,
                nextLesson: data.nextLesson && lesson(data.nextLesson),
                lessons: data.lessons.map((item) => ({ ...lesson(item), status: item.status })) } : { ...empty, month: data.month };
        } catch {
            this.response.status = 503;
            this.response.body = { error: 'calendar_unavailable' };
        }
    }
}

class StudentManagement extends ClassFlowBrowserHandler {
    @requireSudo
    private verifiedCreate() { return true; }

    async get() {
        requireClassFlowConfig();
        if (!isClassFlowSession(this)) throw new AccessDeniedError();
        if (this.request.query.student !== undefined || this.request.query.teacher !== undefined) return this.createForm(false);
        const { route, args } = await classFlowStudentManagement(this.user._id);
        this.response.redirect = this.url(route, args);
    }

    async post() {
        const config = requireClassFlowConfig();
        if (!isClassFlowSession(this)) throw new AccessDeniedError();
        const source = this.request.headers.origin || this.request.headers.referer;
        try {
            if (typeof source !== 'string' || new URL(source).origin !== config.issuer) throw new Error();
        } catch { throw new CsrfTokenError(); }
        return this.createForm(true);
    }

    private async createForm(submitting: boolean) {
        const { teacher, student } = this.request.query;
        const teacherUid = this.user._id;
        if (typeof student !== 'string' || !/^[1-9]\d{0,9}$/.test(student) || +student > 2147483647
            || teacher !== String(teacherUid)) throw new AccessDeniedError();
        // A same-origin form includes its origin even inside the platform shell.
        this.response.addHeader('Referrer-Policy', 'same-origin');
        const studentId = Number(student);
        const key = `${teacherUid}:${studentId}`;
        const scope = await classFlowCreationScope(teacherUid);
        const selfUrl = this.url('classflow_student_management', { domainId: this.domain._id, query: { teacher, student } });
        if (scope.verifyAdmin && this.verifiedCreate() !== true) {
            // Verify on a GET. A password entered for a new child never becomes part of a saved request.
            this.session.sudoArgs = { method: 'get', redirect: selfUrl, args: {} };
            return;
        }
        this.response.template = 'classflow_create_student.html';
        const account = await classFlowCreatedAccount(key);
        if (account) {
            if (!scope.choices.some((c) => c._id === account.classFlowOrigin.domainId)) throw new AccessDeniedError();
            this.response.body = { created: true, username: account.uname, displayName: account.classFlowOrigin.displayName,
                pending: !!account.classFlowRosterDelivery, conflict: !!account.classFlowOrigin.conflict, selfUrl };
            return;
        }
        const target = await classFlowStudentTarget(teacherUid, studentId).catch(async (error) => {
            if (error instanceof TargetChanged && await classFlowCreatedAccount(key)) return null;
            throw error;
        });
        if (!target) {
            this.response.redirect = selfUrl;
            return;
        }
        const data = this.request.body || {};
        const displayName = submitting && typeof data.displayName === 'string' ? data.displayName.trim() : target.displayName;
        const username = submitting && typeof data.uname === 'string' ? data.uname.trim() : target.username || target.displayName;
        const selectedDomain = submitting ? data.domainCode : scope.preferred;
        const form = { originalName: target.displayName, username, displayName, choices: scope.choices, selectedDomain, selfUrl };
        this.response.body = form;
        if (!submitting) return;
        const domainId = scope.choices.find((choice) => choice._id === selectedDomain)?._id;
        if (!domainId) throw new AccessDeniedError();
        let error: string;
        if (!displayName || displayName.length > 64) error = '请填写 1 到 64 个字的学员姓名。';
        else if (!Types.Username[1](username)) error = '登录名需为 3 到 31 个字符，也可以是两个汉字。';
        else if (typeof data.password !== 'string' || !Types.Password[1](data.password)) error = '初始密码需为 6 到 255 个字符。';
        else if (data.password !== data.verifyPassword) error = '两次输入的密码不一致。';
        else {
            try {
                await createClassFlowStudent({ key, studentId, teacherUid, domainId, displayName }, String(Types.Username[0](username)),
                    data.password, this.request.ip);
                this.response.redirect = selfUrl;
                return;
            } catch (e) {
                if (!(e instanceof UserAlreadyExistError)) throw e;
                error = '这个登录名已被使用。请换一个登录名，或返回课表手动对应已有账号。';
            }
        }
        this.response.body = { ...form, error };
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
    ctx.Route('classflow_my_schedule', '/classflow/my-schedule', MySchedule);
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
        if (h.response.template === 'classflow_schedule.html') return;
        const onWorkspace = h.response.template === 'workspace_dashboard.html' && h.response.body?.showClassFlow;
        const onDomain = (h.request.path.startsWith('/domain/') || h.response.template === 'manage_domains.html')
            && h.user.hasPerm(PERM.PERM_EDIT_DOMAIN);
        const onManage = h.request.path.startsWith('/manage') && h.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (!h.response.template || (!onWorkspace && !onDomain && !onManage) || !isClassFlowSession(h)) return;
        const config = classFlowConfig();
        if (!config) return;
        const status = await classFlowTeacherStatus(h.user._id, config);
        h.UiContext.classFlowTeacher = !!status;
        h.UiContext.classFlowNeedsOnboarding = !!status?.needsOnboarding;
    });
}
