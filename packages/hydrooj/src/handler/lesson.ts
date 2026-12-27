import { hostname } from 'os';
import { BSON } from 'mongodb';
import type { Context } from '../context';
import { LessonError, lessonId, LESSON_MAX_MESSAGE_BYTES, LESSON_MEDIA_MAX_AGE_MS, LESSON_NOTIFICATION_MAX_MESSAGE_BYTES,
    type LessonAudioDiagnostics, type LessonEndpointReport, type LessonQualityEvidence,
    LessonRateLimit, screenFallbackDiagnostics, type ScreenFallbackReason, type ScreenPublisher, validateLessonMessage, validateLessonNotificationMessage } from '../lib/lesson';
import { checkShareOrigin, LiveShareError } from '../lib/live_share';
import { createLessonTrtcTicket, lessonIceServers, LessonMediaConfig, readLessonMediaConfig } from '../lib/lesson_trtc';
import { PERM, PRIV } from '../model/builtin';
import { classFlowConfig, classFlowServiceUrl } from '../model/classflow';
import * as lesson from '../model/lesson';
import { LessonEndpointHistory, LessonMediaMeter, recordQuality, recordScreenFallback, screenFallbacks, type DiagnosticRequest,
    type LessonMediaState } from '../model/lesson_media_usage';
import { authorizePair } from '../model/live_share';
import token from '../model/token';
import workspace from '../model/workspace';
import bus from '../service/bus';
import { ConnectionHandler, Handler, subscribe } from '../service/server';

const cluster = process.env.exec_mode === 'cluster_mode';
const serverId = cluster ? `${hostname()}:${process.env.name || 'hydro'}` : lesson.opaqueLessonId();
let pendingIPCBytes = 0;
let pendingVideoIPCBytes = 0;
let pendingScreenIPCBytes = 0;

/** Never use the durable broadcast/outbox for camera or microphone payloads. */
export function emitLesson(event: lesson.LessonEvent) {
    if (!cluster) { void bus.parallel('lesson/event', event).catch(() => {}); return; }
    if (!process.send || !process.connected) throw new LessonError('UNAVAILABLE', '课堂连接暂时不可用。');
    const payload = BSON.EJSON.stringify([event]); const bytes = Buffer.byteLength(payload);
    const video = event.message.type === 'video';
    const screen = ['screen', 'screen-snapshot', 'screen-mark', 'screen-signal'].includes(event.message.type);
    const audio = event.message.type === 'audio';
    // Camera IPC has its own bounded allowance so a large picture does not
    // consume the original microphone and control-message capacity.
    if (screen ? pendingScreenIPCBytes + bytes > 2 * 1024 * 1024
        : video ? pendingVideoIPCBytes + bytes > 2 * 1024 * 1024
        : pendingIPCBytes + bytes > (audio ? 512 : 768) * 1024) {
        if (video || screen || audio) return;
        throw new LessonError('UNAVAILABLE', '课堂连接繁忙，请稍后重试。');
    }
    if (screen) pendingScreenIPCBytes += bytes;
    else if (video) pendingVideoIPCBytes += bytes;
    else pendingIPCBytes += bytes;
    const release = () => {
        if (screen) pendingScreenIPCBytes -= bytes;
        else if (video) pendingVideoIPCBytes -= bytes;
        else pendingIPCBytes -= bytes;
    };
    try {
        process.send({ type: 'hydro:broadcast', data: { event: 'lesson/event', payload } }, release);
    } catch (error) { release(); throw error; }
}

const knownError = (error: any) => error instanceof LessonError || error instanceof LiveShareError;
function errorBody(error: any) {
    return { error: knownError(error) ? error.code : 'UNAVAILABLE', code: knownError(error) ? error.code : 'UNAVAILABLE',
        message: knownError(error) ? error.message : '课堂服务暂时不可用，请稍后重试。' };
}

async function notificationPermissions(uid: number, sessionId: any, sudoUid: number) {
    const login = sessionId ? await token.get(sessionId, token.TYPE_SESSION) : null;
    let permissions = 0n;
    try { permissions = BigInt(login?.scope ?? PERM.PERM_ALL); } catch { /* Fail closed. */ }
    if (!Number.isSafeInteger(uid) || uid <= 1 || sudoUid || !login || login.uid !== uid || login.sudoUid
        || !(+login.expireAt > Date.now()) || !(permissions & (PERM.PERM_VIEW | PERM.PERM_EDIT_DOMAIN))) {
        throw new LessonError('FORBIDDEN', '登录或课堂权限已失效，请重新登录。');
    }
    return permissions;
}

export class LessonHandler extends Handler {
    async prepare() {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Vary', 'Cookie');
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.session.sudoUid) throw new LessonError('FORBIDDEN', '代登录状态不能上课。');
        if (this.request.method.toUpperCase() !== 'GET' || this.request.headers.origin) {
            checkShareOrigin(this.request.headers.origin, this.request.host);
        }
        await this.limitRate('lesson_http', 60, this.request.method.toUpperCase() === 'GET' ? 90 : 30);
        const access = await lesson.scope(this.user._id, this.domain._id);
        // Scope checks read fresh membership; the request's user additionally
        // carries the login token's narrower permission scope.
        this.checkPerm(access.canTeach ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW);
    }

    async get() {
        const studentUid = this.request.query?.studentUid;
        if (studentUid !== undefined) {
            if (typeof studentUid !== 'string' || !/^[1-9]\d*$/.test(studentUid)
                || !Number.isSafeInteger(+studentUid) || +studentUid <= 1) {
                throw new LessonError('INVALID_MESSAGE', '学员编号无效。');
            }
            const pair = await authorizePair(this.user._id, +studentUid, this.domain._id);
            const timing = await this.classFlowTiming(+studentUid);
            const scheduledEnd = timing?.scheduledEndAt;
            let scheduleEndToken: string | undefined;
            if (typeof scheduledEnd === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(scheduledEnd)
                && Date.parse(scheduledEnd) > Date.now()) {
                const receipt = await token.add(token.TYPE_LESSON_SCHEDULE, 30 * 60, { uid: this.user._id,
                    studentUid: +studentUid, domainId: this.domain._id, workspaceId: pair.teacher.workspaceId,
                    durationMinutes: timing.durationMinutes, scheduledEndAt: new Date(scheduledEnd) }, lesson.opaqueLessonId()).catch(() => null);
                scheduleEndToken = receipt?.[0];
            }
            this.response.body = { durationMinutes: timing?.durationMinutes ?? null, ...(scheduleEndToken && { scheduleEndToken }) };
            return;
        }
        const result = await lesson.list(this.user._id, this.domain._id);
        this.response.body = { ...result, history: result.history.map((item) => ({ ...item,
            apiUrl: this.url('lesson', { domainId: item.domainId }) })) };
    }

    private async classFlowTiming(studentUid: number) {
        const config = classFlowConfig();
        if (!config) return null;
        try {
            const response = await fetch(classFlowServiceUrl(config.embedOrigin, '/onebyone/internal/next-student-lesson-duration'), {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
                headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ sub: String(this.user._id), uid: studentUid }),
            });
            if (!response.ok) return null;
            const data = await response.json();
            const minutes: unknown = data?.durationMinutes;
            return typeof minutes === 'number' && Number.isSafeInteger(minutes)
                && minutes >= 1 && minutes <= lesson.LESSON_MAX_DURATION_MINUTES
                ? { durationMinutes: minutes, scheduledEndAt: data.scheduledEndAt as unknown } : null;
        } catch {
            // A missing or temporarily unreachable calendar must not prevent a lesson.
            return null;
        }
    }

    async post() {
        if (!this.request.body?.operation) throw new LessonError('INVALID_MESSAGE', '请选择课堂操作。');
    }

    private async verifiedSchedule(body: Record<string, unknown>, now: number) {
        // The browser can carry the original suggestion, but it cannot choose the deadline.
        if (body.startAt !== undefined || typeof body.scheduleEndToken !== 'string' || !/^[a-f0-9]{48}$/.test(body.scheduleEndToken)) return undefined;
        const receipt = await token.get(body.scheduleEndToken, token.TYPE_LESSON_SCHEDULE);
        if (!receipt || receipt.uid !== this.user._id || receipt.domainId !== this.domain._id || receipt.studentUid !== body.studentUid
            || receipt.durationMinutes !== body.durationMinutes || !(+receipt.expireAt > now)
            || typeof receipt.workspaceId !== 'string' || !(receipt.scheduledEndAt instanceof Date)
            || !Number.isFinite(+receipt.scheduledEndAt)) return undefined;
        return { workspaceId: receipt.workspaceId, scheduledEndAt: receipt.scheduledEndAt };
    }

    private async mutate(operation: string) {
        const body = this.request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LessonError('INVALID_MESSAGE', '课堂请求格式不正确。');
        const allowed = operation === 'create' ? ['operation', 'studentUid', 'startAt', 'durationMinutes', 'title', 'tabId', 'scheduleEndToken']
            : operation === 'join' ? ['operation', 'lessonId', 'tabId', 'studentConfirmed'] : ['operation', 'lessonId', 'tabId'];
        if (Object.keys(body).some((key) => !allowed.includes(key))) throw new LessonError('INVALID_MESSAGE', '课堂请求含有无效字段。');
        const uid = this.user._id; const domainId = this.domain._id;
        const now = Date.now();
        const result = operation === 'create' ? await lesson.create(uid, domainId, body, emitLesson, now, await this.verifiedSchedule(body, now))
            : operation === 'join' ? await lesson.join(uid, domainId, body.lessonId, body.tabId, emitLesson, Date.now(), body.studentConfirmed === true)
                : operation === 'leave' ? await lesson.leave(uid, domainId, body.lessonId, body.tabId, emitLesson)
                    : await lesson.finish(uid, domainId, body.lessonId, operation === 'cancel' ? 'cancelled' : 'ended', emitLesson);
        this.response.body = { lesson: result };
    }

    async postCreate() { await this.mutate('create'); }
    async postJoin() { await this.mutate('join'); }
    async postLeave() { await this.mutate('leave'); }
    async postEnd() { await this.mutate('end'); }
    async postCancel() { await this.mutate('cancel'); }

    async onerror(error: any) {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.status = knownError(error)
            ? ({ FORBIDDEN: 403, ORIGIN: 403, NOT_FOUND: 404, CONFLICT: 409, BUSY: 409, ENDED: 410, TOO_EARLY: 409 }[error.code] || 400) : 503;
        this.response.body = errorBody(error);
    }
}

/** Recovery belongs to the authenticated account, independent of the page's
 * current teaching domain. The target room supplies its fresh access checks. */
export class LessonResumeHandler extends Handler {
    async prepare() {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Vary', 'Cookie');
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.session.sudoUid) throw new LessonError('FORBIDDEN', '代登录状态不能上课。');
        checkShareOrigin(this.request.headers.origin, this.request.host);
        await this.limitRate('lesson_resume', 60, 60);
        const login = this.session._id ? await token.get(this.session._id, token.TYPE_SESSION) : null;
        if (!login || login.uid !== this.user._id || login.sudoUid || !(+login.expireAt > Date.now())) {
            throw new LessonError('FORBIDDEN', '登录已失效，请重新登录。');
        }
    }

    async post() {
        const body = this.request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)
            || Object.keys(body).some((key) => !['tabId', 'expectedUid', 'promptStudent', 'previousTeacherTab'].includes(key))
            || (body.previousTeacherTab !== undefined && body.previousTeacherTab !== '' && !lessonId(body.previousTeacherTab))) {
            throw new LessonError('INVALID_MESSAGE', '课堂恢复请求格式不正确。');
        }
        const uid = this.user._id;
        if (body.expectedUid !== undefined && body.expectedUid !== uid) {
            throw new LessonError('FORBIDDEN', '登录账号已改变，请刷新页面。');
        }
        const restored = await lesson.resume(uid, body.tabId, emitLesson, Date.now(), async (room) => {
            const login = this.session._id ? await token.get(this.session._id, token.TYPE_SESSION) : null;
            const permission = room.teacherUid === uid ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW;
            let allowed = false;
            try { allowed = login && login.uid === uid && !login.sudoUid && +login.expireAt > Date.now()
                && (BigInt(login.scope ?? PERM.PERM_ALL) & permission) === permission; } catch { /* Fail closed. */ }
            if (!allowed) throw new LessonError('FORBIDDEN', '登录或课堂权限已失效，请重新登录。');
        }, body.promptStudent === true, body.previousTeacherTab);
        this.response.body = { uid, lesson: restored, ...(restored ? {
            apiUrl: this.url('lesson', { domainId: restored.domainId }),
            socketUrl: this.url('lesson_conn', { domainId: restored.domainId }),
            canTeach: restored.teacherUid === uid,
        } : {}), serverNow: new Date().toISOString() };
    }

    async onerror(error: any) {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.status = knownError(error)
            ? ({ FORBIDDEN: 403, ORIGIN: 403, NOT_FOUND: 404, CONFLICT: 409, BUSY: 409, REPLACED: 409, ENDED: 410 }[error.code] || 400) : 503;
        this.response.body = errorBody(error);
    }
}

/** Initial and reconnect snapshots use a read-only account inbox, so a learner
 * can receive an invitation on any page without joining or opening devices. */
export class LessonInboxHandler extends Handler {
    private permissions = 0n;

    async prepare() {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('Vary', 'Cookie');
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.request.headers.origin) checkShareOrigin(this.request.headers.origin, this.request.host);
        this.permissions = await notificationPermissions(this.user._id, this.session._id, this.session.sudoUid);
        await this.limitRate('lesson_inbox', 60, 120);
    }

    async get() {
        const uid = this.user._id;
        const lessons = await lesson.inbox(uid, Date.now(), async (room) => {
            const permission = room.teacherUid === uid ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW;
            if ((this.permissions & permission) !== permission) throw new LessonError('FORBIDDEN', '课堂权限不足。');
        });
        this.response.body = { uid, lessons: lessons.map((item) => ({ ...item,
            apiUrl: this.url('lesson', { domainId: item.domainId }),
            socketUrl: this.url('lesson_conn', { domainId: item.domainId }), canTeach: item.teacherUid === uid,
        })), serverNow: new Date().toISOString() };
    }

    async onerror(error: any) {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.status = knownError(error)
            ? ({ FORBIDDEN: 403, ORIGIN: 403, RATE_LIMIT: 429 }[error.code] || 400) : 503;
        this.response.body = errorBody(error);
    }
}

/** This socket carries invalidation signals only. Raw room events, media,
 * recipient identifiers and media admission never pass through this channel. */
export class LessonNotificationHandler extends ConnectionHandler {
    maxMessageBytes = LESSON_NOTIFICATION_MAX_MESSAGE_BYTES;
    private readonly limiter = new LessonRateLimit();
    private subscribed = false;
    private closing = false;
    private revision = 0;
    private changePending = false;
    private checkingChange = false;
    private queue = Promise.resolve();
    private pending = 0;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        checkShareOrigin(this.request.headers.origin, this.request.host);
        await this.checkLogin();
        await this.limitRate('lesson_notifications', 60, 30);
        this.ctx.setTimeout(() => { if (!this.subscribed) this.stop('课堂通知连接未能准备完成。', 'OFFLINE'); }, 15000);
        this.ctx.interval(() => this.checkLogin().then(() => {
            if (!this.closing && this.subscribed) this.send({ type: 'pulse', uid: this.user._id });
        }).catch((error) => this.stop(knownError(error) ? error.message : '课堂通知暂时不可用。',
            knownError(error) ? error.code : 'UNAVAILABLE')), 20000);
    }

    private async checkLogin() {
        await notificationPermissions(this.user._id, this.session._id, this.session.sudoUid);
    }

    private stop(message: string, code = 'UNAVAILABLE') {
        if (this.closing) return;
        this.closing = true; this.changePending = false;
        this.send({ type: 'error', uid: this.user._id, code, message }); this.close(4003, code);
    }

    async message(payload: any) {
        if (this.closing) return;
        try {
            validateLessonNotificationMessage(payload);
            this.limiter.accept(payload.type);
            if (this.pending >= 4) throw new LessonError('RATE_LIMIT', '请等待课堂通知连接准备完成。');
        } catch (error) { this.stop(knownError(error) ? error.message : '课堂通知消息无效。', knownError(error) ? error.code : 'INVALID_MESSAGE'); return; }
        this.pending++;
        this.queue = this.queue.then(async () => {
            if (this.closing) return;
            await this.checkLogin();
            if (this.closing) return;
            if (payload.type === 'subscribe') {
                if (payload.expectedUid !== this.user._id) throw new LessonError('FORBIDDEN', '登录账号已改变，请刷新页面。');
                this.subscribed = true;
                this.send({ type: 'ready', uid: this.user._id, revision: this.revision });
                if (this.changePending) void this.flushChanges();
            } else {
                if (!this.subscribed) throw new LessonError('INVALID_MESSAGE', '请先订阅课堂通知。');
                this.send({ type: 'pulse', uid: this.user._id });
            }
        }).catch((error) => this.stop(knownError(error) ? error.message : '课堂通知暂时不可用。',
            knownError(error) ? error.code : 'UNAVAILABLE')).finally(() => { this.pending--; });
        await this.queue;
    }

    private async flushChanges() {
        this.changePending = true;
        if (this.closing || !this.subscribed || this.checkingChange) return;
        this.checkingChange = true;
        try {
            while (this.changePending && !this.closing) {
                this.changePending = false;
                await this.checkLogin();
                if (this.closing) return;
                if (this.conn.bufferedAmount > 64 * 1024) throw new LessonError('UNAVAILABLE', '课堂通知连接繁忙，请重新连接。');
                this.send({ type: 'changed', uid: this.user._id, revision: ++this.revision });
            }
        } catch (error) { this.stop(knownError(error) ? error.message : '课堂通知暂时不可用。', knownError(error) ? error.code : 'UNAVAILABLE'); }
        finally { this.checkingChange = false; }
    }

    @subscribe('lesson/event')
    async onLessonEvent(event: lesson.LessonEvent) {
        if (this.closing || event.uid !== this.user?._id || !['lesson', 'ended'].includes(event.message?.type)) return;
        await this.flushChanges();
    }

    @subscribe('user/delcache')
    async onUserPermissionsChanged() { await this.flushChanges(); }

    @subscribe('domain/delete-cache')
    async onDomainPermissionsChanged() { await this.flushChanges(); }

    async cleanup() { this.closing = true; this.changePending = false; }
}

export class LessonConnectionHandler extends ConnectionHandler {
    maxMessageBytes = LESSON_MAX_MESSAGE_BYTES;
    private readonly connectionId = lesson.opaqueLessonId();
    private readonly limiter = new LessonRateLimit();
    private peer: lesson.LessonMember;
    private other: lesson.LessonMember;
    private room: lesson.Lesson;
    private mediaConfig: LessonMediaConfig;
    private cloudAv = false;
    private directEndedAt = 0;
    private announced = false;
    private avPending = 0;
    private incomingAvQueue = Promise.resolve();
    private screenSignalQueue = Promise.resolve();
    private incomingScreenQueue = Promise.resolve();
    private screenSignalPending = 0;
    private checkingScreenRoutes = false;
    private screenSessions: Partial<Record<ScreenPublisher, { id: string; legacy: boolean; preview: boolean; reason?: ScreenFallbackReason; checkedAt: number }>> = {};
    private screenGrantRequest = 0;
    private ticketExpiresAt = 0;
    private closing = false;
    private checking = false;
    private lastAuthorization = 0;
    private lastLoginCheck = 0;
    private lastActivity = Date.now();
    private attendanceThrough = 0;
    private readonly mediaMeter = new LessonMediaMeter();
    private readonly endpointHistory = new LessonEndpointHistory();
    private lastMediaReport = 0;
    private lastQualityReport = 0;
    private qualityPending = false;
    private lastLegacyMedia = 0;
    private canTeach = false;
    private authorizationVersion = 0;
    private sequences = { audio: -1, video: -1, screen: -1, 'screen-snapshot': -1, 'camera-window': -1, 'screen-window': -1 };
    // Ephemeral, connection-scoped agreement: requesting a view never grants
    // capture consent, and consent never authorizes an unwanted transmission.
    private screenWatching = false;
    private detailVersion = 0;
    private otherDetailVersion = 0;
    private screenSharing = false;
    private localSnapshotVersion: number | null = null;
    private remoteSnapshotVersion: number | null = null;
    private lastReceivedSnapshot = -1;
    private otherScreenWatching = false;
    private otherScreenDetail = false;
    private otherScreenTiles = false;
    private screenTiles = false;
    private localSharp = false;
    private remoteSharp = false;
    private localScreenVp8 = false;
    private remoteScreenVp8 = false;
    private remoteAcceptsVp8 = false;
    private localAcceptsVp8 = false;
    private needsCameraKey = false;
    private needsScreenKey = false;
    private incomingNative = 0;
    private maxScreenWidth = 0;
    private maxScreenHeight = 0;
    private sampleStart = 0;
    private lastDisplayReport = 0;
    private incomingCamera = 0;
    private outgoingCamera = 0;
    private otherScreenSharing = false;
    // Stable for one explicit viewing request, including its heartbeat messages.
    private screenRequestId = 0;
    private otherScreenRequestId = 0;
    private screenControlVersion = 0;
    private teacherScreenVersion = 0;
    private otherTeacherScreenVersion = 0;
    private otherScreenControlVersion = -1;
    private queue = Promise.resolve();
    private pending = 0;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.session.sudoUid) throw new LessonError('FORBIDDEN', '代登录状态不能上课。');
        checkShareOrigin(this.request.headers.origin, this.request.host);
        await this.limitRate('lesson_connect', 60, 30);
        this.conn.once?.('close', (code: number) => {
            if (this.room) this.ctx.logger?.info?.('Lesson socket %s %s closed %d', this.room._id,
                this.room.teacherUid === this.user._id ? 'teacher' : 'learner', code);
        });
        const access = await lesson.scope(this.user._id, this.domain._id);
        this.canTeach = access.canTeach;
        this.checkPerm(this.canTeach ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW);
        await this.checkLogin();
        this.ctx.setTimeout(() => { if (!this.peer) this.stop('请重新点击上课。', 'JOIN_REQUIRED'); }, 15000);
        this.ctx.interval(() => this.checkSession().catch((error) => this.stop(error.message, knownError(error) ? error.code : 'UNAVAILABLE')), 3000);
    }

    private stop(message: string, code = 'ENDED') {
        if (this.closing) return;
        this.closing = true; this.lastAuthorization = 0; this.other = null; this.resetScreen();
        this.send({ type: 'error', code, message });
        this.close(4003, code);
    }

    private async checkLogin() {
        if (Date.now() - this.lastLoginCheck < 2000) return;
        const login = this.session._id ? await token.get(this.session._id, token.TYPE_SESSION) : null;
        const permission = (this.room ? this.room.teacherUid === this.user._id : this.canTeach)
            ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW;
        let allowed = false;
        try { allowed = login && login.uid === this.user._id && !login.sudoUid && +login.expireAt > Date.now()
            && (BigInt(login.scope ?? PERM.PERM_ALL) & permission) === permission; } catch { /* Revoked/malformed token fails closed. */ }
        if (!allowed) throw new LessonError('FORBIDDEN', '登录已失效，请重新登录。');
        this.lastLoginCheck = Date.now();
    }

    async message(payload: any) {
        if (this.closing) return;
        const receivedAt = Date.now();
        try {
            if (this.mediaConfig?.provider === 'trtc' && ['audio', 'video', 'screen', 'screen-window', 'camera-window'].includes(payload?.type)) return;
            if (payload?.type === 'screen-snapshot') {
                if (this.mediaConfig?.provider !== 'trtc' || this.localSnapshotVersion === null || this.remoteSnapshotVersion === null
                    || this.user._id !== this.room.studentUid || !this.limiter.accept('screen-snapshot', 0, receivedAt)) return;
                validateLessonMessage(payload);
                this.relay(payload);
                return;
            }
            const size = validateLessonMessage(payload);
            if (this.sampleStart && this.room?._id === payload.lessonId) {
                if (payload.type === 'video' && payload.codec === 'vp8') this.incomingNative++;
                if (payload.type === 'screen' && size && this.screenSharing && this.otherScreenDetail) {
                    const width = payload.tile?.width ?? size.width;
                    const height = payload.tile?.height ?? size.height;
                    if (width * height > this.maxScreenWidth * this.maxScreenHeight) {
                        this.maxScreenWidth = width; this.maxScreenHeight = height;
                    }
                }
            }
            if (payload.type === 'video' && this.sampleStart && this.room?._id === payload.lessonId) this.incomingCamera++;
            const length = payload.data?.length || payload.sdp?.length || payload.candidate?.candidate?.length || 0;
            if (!this.limiter.accept(payload.type, length, receivedAt, this.otherScreenDetail)) return;
            if (payload.type === 'screen-mark') {
                if (this.peer && this.room?._id === payload.lessonId && this.user._id === this.room.teacherUid
                    && this.other?.serverId === serverId && this.other.connectionId === payload.targetStreamId && this.otherScreenSharing
                    && this.detailVersion && this.screenRequestId === payload.requestId
                    && receivedAt - this.lastAuthorization <= 6500 && receivedAt - this.lastLoginCheck <= 6500) {
                    emitLesson({ uid: this.other._id, lessonId: this.room._id, connectionId: this.other.connectionId, sentAt: receivedAt,
                        message: { ...payload, uid: this.user._id, streamId: this.connectionId, detailVersion: this.detailVersion } });
                }
                return;
            }
            if (['video', 'audio', 'screen', 'camera-window', 'screen-window'].includes(payload.type)) {
                if (this.peer?.lessonId === payload.lessonId && payload.seq > this.sequences[payload.type]
                    && (payload.type !== 'screen' || this.screenSharing)
                    && (payload.type !== 'screen-window' || this.screenWatching && this.otherScreenSharing)) this.lastActivity = receivedAt;
                this.relay(payload); return;
            }
            if (payload.type === 'screen-signal') {
                if (this.screenSignalPending >= 192) return;
                this.screenSignalPending++;
                // Await preceding consent controls without letting a trickle ICE burst hold up voice or revocation.
                const controls = this.queue;
                this.screenSignalQueue = this.screenSignalQueue.then(async () => {
                    await controls;
                    await this.handleScreenTransport(payload, receivedAt);
                }).catch((error) => this.ctx.logger?.warn?.('Cannot relay lesson desktop signal: %s', error.code || error.name))
                    .finally(() => { this.screenSignalPending--; });
                await this.screenSignalQueue;
                return;
            }
            if (payload.type === 'av-signal') {
                if (this.avPending >= 96) return;
            } else if (this.pending - this.avPending >= 6) throw new LessonError('RATE_LIMIT', '请等待课堂连接准备完成。');
        } catch (error) { this.send({ type: 'error', ...errorBody(error) }); return; }
        this.pending++;
        if (payload.type === 'av-signal') this.avPending++;
        this.queue = this.queue.then(async () => {
            if (this.closing) return;
            await this.checkLogin();
            if (payload.type === 'join') {
                if (this.peer) throw new LessonError('CONFLICT', '课堂已经连接。');
                const bound = await lesson.bind(this.user._id, this.domain._id, payload.lessonId, payload.tabId, this.connectionId, serverId, Date.now(), (room) => {
                    if (room.mediaProvider !== 'trtc') { this.mediaConfig = { provider: 'legacy' }; return; }
                    if (!payload.trtc) throw new LessonError('TRTC_REQUIRED', '课堂音视频已升级，请刷新页面后重新进入。');
                    if (!room.trtcSdkAppId) throw new LessonError('TRTC_CONFIG', '课堂缺少腾讯云应用编号，请联系管理员。');
                    this.mediaConfig = readLessonMediaConfig(undefined, undefined, room.trtcSdkAppId);
                }, payload.p2p === true);
                if (this.closing) { await lesson.disconnect(bound.peer); return; }
                this.peer = bound.peer; this.room = bound.room; this.lastActivity = Math.max(this.lastActivity, receivedAt);
                this.lastLoginCheck = 0; await this.checkSession(true);
                emitLesson({ uid: this.user._id, lessonId: this.room._id,
                    message: { type: 'owner', connectionId: this.connectionId, ownerVersion: this.peer.ownerVersion } });
                const otherUid = this.user._id === this.room.teacherUid ? this.room.studentUid : this.room.teacherUid;
                emitLesson({ uid: otherUid, lessonId: this.room._id, message: { type: 'peer', online: true, streamId: this.connectionId } });
            } else {
                if (!this.peer) throw new LessonError('JOIN_REQUIRED', '请先点击上课按钮。');
                if (payload.type === 'av-signal' || payload.type === 'av-fallback') {
                    await this.handleAv(payload, receivedAt);
                    return;
                }
                if (payload.type === 'screen-fallback') {
                    await this.handleScreenTransport(payload, receivedAt);
                    return;
                }
                if (payload.screenDirect === true && this.mediaConfig.provider === 'trtc' && this.peer.p2p
                    && (!this.peer.screenDirect || payload.screenPreviewDirect === true && !this.peer.screenPreviewDirect)
                    && await lesson.enableScreenDirect(this.peer, payload.screenPreviewDirect === true)) {
                    emitLesson({ uid: this.peer._id === this.room.teacherUid ? this.room.studentUid : this.room.teacherUid,
                        lessonId: this.room._id, message: { type: 'peer', online: true, streamId: this.connectionId } });
                }
                if (payload.type === 'pulse') this.lastActivity = Math.max(this.lastActivity, receivedAt);
                await this.checkSession();
                if (!this.closing) {
                    if (payload.type === 'teacher-screen') {
                        if (this.mediaConfig.provider === 'trtc' && this.user._id === this.room.teacherUid
                            && this.room._id === payload.lessonId && this.other?.connectionId === payload.targetStreamId) {
                            this.setScreenSession('teacher', payload.sharing, payload.screenId);
                            emitLesson({ uid: this.room.studentUid, lessonId: this.room._id, connectionId: this.other.connectionId,
                                sentAt: receivedAt, message: { ...payload, uid: this.user._id, streamId: this.connectionId,
                                    version: ++this.teacherScreenVersion } });
                        }
                    } else if (payload.type === 'screen-view' || payload.type === 'screen-state') this.screenControl(payload, receivedAt);
                    else {
                        if (payload.type === 'pulse') {
                            if (payload.endpoint) this.rememberEndpoint(payload.endpoint, receivedAt);
                            if (payload.quality) void this.recordDirectQuality(payload.quality, receivedAt);
                            // A delayed diagnostic read must not hold the presence, voice, or consent queues.
                            void this.refreshScreenRoutes(receivedAt, !!payload.usage?.trtcScreen);
                            await this.recordMediaUsage(payload.usage, receivedAt);
                        }
                        const d = payload.display;
                        if (this.other && d && receivedAt - this.lastDisplayReport >= 20000) {
                            this.lastDisplayReport = receivedAt;
                            const role = this.user._id === this.room.teacherUid ? 'teacher' : 'learner';
                            this.ctx.logger?.info?.('Lesson camera display %s %s over %sms: %s fps, %s gaps >=250ms, longest %sms',
                                this.room._id, role, d.duration, (d.frames * 1000 / d.duration).toFixed(1), d.stalls, d.longest);
                        }
                        this.send({ type: 'pulse' });
                    }
                }
            }
        }).catch((error) => {
            if (knownError(error) && ['FORBIDDEN', 'ENDED', 'REPLACED', 'JOIN_REQUIRED', 'TRTC_REQUIRED', 'TRTC_CONFIG'].includes(error.code)) this.stop(error.message, error.code);
            else this.send({ type: 'error', ...errorBody(error) });
        }).finally(() => { this.pending--; if (payload.type === 'av-signal') this.avPending--; });
        await this.queue;
    }

    private async recordMediaUsage(usage: Omit<LessonMediaState, 'legacyAv'> | undefined, receivedAt: number) {
        const legacy = this.mediaConfig.provider === 'legacy';
        if ((!usage && !legacy) || !this.announced || this.checking || receivedAt - this.lastMediaReport < 3500
            || Date.now() - this.lastAuthorization >= 6500) return;
        this.lastMediaReport = receivedAt;
        // A Tencent ticket and a thumbnail request both precede actual use. The
        // browser confirms SDK entry and publication/subscription separately.
        const cloud = !legacy && !!usage?.trtcJoined;
        const trtcAv = cloud && this.cloudAv && usage.trtcAv;
        const trtcScreen = cloud && usage.trtcScreen;
        try {
            await this.mediaMeter.sample(this.room, this.user._id, this.connectionId, this.other?.connectionId || '', receivedAt, {
                directAv: !legacy && this.peer.p2p === true && this.other?.p2p === true && !this.cloudAv && !!usage?.directAv,
                directTeacherScreen: !!usage?.directTeacherScreen && this.directScreenAllowed('teacher'),
                directStudentScreen: !!usage?.directStudentScreen && !this.screenSessions.student?.preview && this.directScreenAllowed('student'),
                trtcAv, trtcScreen, trtcJoined: cloud,
                trtcCameraPixels: trtcAv ? usage.trtcCameraPixels : 0, trtcScreenPixels: trtcScreen ? usage.trtcScreenPixels : 0,
                legacyAv: legacy && !!this.other && receivedAt - this.lastLegacyMedia < 6500,
            });
        } catch (error) {
            this.ctx.logger?.warn?.('Cannot record lesson media use for %s: %o', this.room._id, error);
        }
    }

    private markCloudAv() {
        if (this.cloudAv) return;
        this.cloudAv = true;
        this.directEndedAt = +this.room.avFallback?.at || Date.now();
        if (this.announced && this.peer.p2p) this.send({ type: 'av-transport', lessonId: this.room._id, avTransport: 'trtc' });
    }

    private rememberEndpoint(endpoint: LessonEndpointReport, at: number) {
        if (this.closing || !this.announced || !this.peer?.p2p || !this.other?.p2p || this.other.connectionId !== endpoint.targetStreamId
            || Date.now() - this.lastAuthorization > 6500) return;
        // The other socket can deliver its last pre-switch reading just after
        // the fallback is committed. Exclude any sample captured on cloud AV.
        if ((this.cloudAv || this.room.avTransport !== 'direct') && at - endpoint.ageMs > this.directEndedAt) return;
        void this.endpointHistory.observe(endpoint, at, this.peer._id === this.room.teacherUid ? 'teacher' : 'student')
            .catch(error => this.ctx.logger?.warn?.('Cannot attach classroom endpoint sample: %s', error.name));
    }

    private incidentDiagnostics(payload: { evidence?: LessonQualityEvidence, ageMs?: number, targetStreamId: string, endpoint?: LessonEndpointReport },
        receivedAt: number): LessonAudioDiagnostics | undefined {
        const trigger = payload.evidence?.trigger;
        // Older browsers retry camera fallbacks without the original incident age.
        // They can switch, but a later retry cannot identify a contemporaneous reading.
        if (!trigger || !(trigger === 'sample' || trigger.startsWith('audio-') || trigger.startsWith('video-') && payload.ageMs !== undefined)
            || payload.ageMs > 15000) return undefined;
        if (payload.endpoint) this.rememberEndpoint(payload.endpoint, receivedAt);
        const eventAt = receivedAt - (payload.ageMs || 0);
        const reading = this.endpointHistory.closest(payload.targetStreamId, eventAt);
        const role = this.peer._id === this.room.teacherUid ? 'teacher' : 'student';
        return { id: lesson.opaqueLessonId(), at: new Date(eventAt), ...(reading && { [role]: reading }) };
    }

    private requestRemoteDiagnostics(diagnostics: LessonAudioDiagnostics, recordId: string, remoteId: string, fallback: boolean) {
        try {
            const request: DiagnosticRequest = { recordId, fallback, diagnosticId: diagnostics.id, eventAt: +diagnostics.at, streamId: this.connectionId };
            emitLesson({ uid: this.peer._id === this.room.teacherUid ? this.room.studentUid : this.room.teacherUid,
                lessonId: this.room._id, connectionId: remoteId, sentAt: Date.now(), message: { type: 'endpoint-reading', ...request } });
        } catch (error) { this.ctx.logger?.warn?.('Cannot request classroom endpoint sample: %s', error.name); }
    }

    private async recordDirectQuality(quality: { targetStreamId: string, evidence: LessonQualityEvidence, ageMs?: number, endpoint?: LessonEndpointReport }, at: number) {
        if (this.qualityPending || !this.announced || this.checking || this.cloudAv || !this.peer.p2p || !this.other?.p2p
            || this.room.avTransport !== 'direct' || this.other.connectionId !== quality.targetStreamId
            || at - this.lastQualityReport < 3500 || Date.now() - this.lastAuthorization >= 6500) return;
        this.qualityPending = true;
        this.lastQualityReport = at;
        try {
            if (await lesson.currentAvPair(this.room, this.peer, quality.targetStreamId) && !this.cloudAv && !this.closing) {
                const diagnostics = this.incidentDiagnostics(quality, at);
                const id = await recordQuality(this.room, this.peer._id, at, quality.evidence, diagnostics);
                if (id && diagnostics) this.requestRemoteDiagnostics(diagnostics, id, quality.targetStreamId, false);
            }
        } catch (error) {
            this.ctx.logger?.warn?.('Cannot record lesson audio quality for %s: %o', this.room._id, error);
        } finally {
            this.qualityPending = false;
        }
    }

    private async handleAv(payload: any, receivedAt: number) {
        if (!this.peer.p2p || this.mediaConfig?.provider !== 'trtc' || !this.announced
            || this.room._id !== payload.lessonId || Date.now() - receivedAt > 10000) return;
        if (this.cloudAv) {
            if (payload.type === 'av-fallback') this.send({ type: 'av-transport', lessonId: this.room._id, avTransport: 'trtc' });
            return;
        }
        const teacher = this.peer._id === this.room.teacherUid;
        if (payload.kind === 'offer' && !teacher || payload.kind === 'answer' && teacher) return;
        if (!await this.authorizedAvPeer(payload.targetStreamId, payload.type === 'av-fallback')) return;
        if (payload.type === 'av-fallback') {
            const reason = ['unsupported', 'timeout', 'failed', 'quality'].includes(payload.reason) ? payload.reason : 'unspecified';
            const diagnostics = this.incidentDiagnostics(payload, receivedAt);
            const switched = await lesson.switchAvToTrtc(this.room, emitLesson, this.peer._id, reason, payload.evidence, diagnostics);
            if (switched && diagnostics) this.requestRemoteDiagnostics(diagnostics, this.room._id, payload.targetStreamId, true);
        }
        else emitLesson({ uid: teacher ? this.room.studentUid : this.room.teacherUid, lessonId: this.room._id,
            connectionId: payload.targetStreamId, sentAt: receivedAt,
            message: { ...payload, uid: this.peer._id, streamId: this.connectionId } });
    }

    private async authorizedAvPeer(remoteConnectionId: string, refresh = false) {
        if (this.closing || this.cloudAv) return false;
        await this.checkLogin();
        // A concurrent presence change invalidates the cached authorization.
        // Read through it instead of losing the one-time SDP offer or answer.
        if (refresh || Date.now() - this.lastAuthorization > 3000) {
            const room = await lesson.authorize(this.peer._id, this.domain._id, this.room._id);
            if (room.avTransport !== 'direct') { this.markCloudAv(); return false; }
        }
        return await lesson.currentAvPair(this.room, this.peer, remoteConnectionId) && !this.closing && !this.cloudAv;
    }

    private setScreenSession(publisher: ScreenPublisher, active: boolean, screenId?: string, preview = false) {
        const old = this.screenSessions[publisher];
        if (!active || !screenId && this.user._id !== this.room.teacherUid) {
            delete this.screenSessions[publisher];
        } else if (!old || old.preview !== preview || (screenId ? old.id !== screenId : !old.legacy)) {
            // Only the teacher socket assigns an audit ID for a pre-upgrade teacher.
            this.screenSessions[publisher] = { id: screenId || lesson.opaqueLessonId(), legacy: !screenId, preview, checkedAt: 0 };
        }
    }

    private setLearnerViewSession(view: any) {
        const preview = view.mode === 'preview';
        const active = view.watching && (view.mode === 'detail' || (preview && view.screenId && view.snapshots));
        this.setScreenSession('student', !!active, view.screenId, preview);
    }

    private screenAuthorized(publisher: ScreenPublisher, screenId: string) {
        const session = this.screenSessions[publisher];
        if (!session || session.id !== screenId || this.closing || !this.other) return false;
        if (publisher === 'teacher') return true;
        const teacher = this.user._id === this.room.teacherUid;
        if (session.preview) {
            if (!this.peer.screenPreviewDirect || !this.other.screenPreviewDirect
                || this.localSnapshotVersion === null || this.remoteSnapshotVersion === null) return false;
            return teacher ? this.screenWatching && !this.detailVersion && this.otherScreenSharing && this.screenGrantRequest === this.screenRequestId
                : this.otherScreenWatching && !this.otherScreenDetail && this.screenSharing && this.screenGrantRequest === this.otherScreenRequestId;
        }
        return teacher ? this.screenWatching && !!this.detailVersion && this.otherScreenSharing
            && (session.legacy || !this.other.screenDirect || this.screenGrantRequest === this.screenRequestId)
            : this.otherScreenDetail && this.screenSharing && this.screenGrantRequest === this.otherScreenRequestId;
    }

    private directScreenAllowed(publisher: ScreenPublisher) {
        const session = this.screenSessions[publisher];
        return !!(this.peer?.screenDirect && this.other?.screenDirect && session && !session.legacy && !session.reason
            && this.screenAuthorized(publisher, session.id));
    }

    private screenFallbackId(publisher: ScreenPublisher, screenId: string, otherId: string) {
        const pair = this.user._id === this.room.teacherUid ? [this.connectionId, otherId] : [otherId, this.connectionId];
        return [this.room._id, ...pair, publisher, screenId].join(':');
    }

    private announceScreenFallback(publisher: ScreenPublisher, screenId: string, reason: ScreenFallbackReason, otherId: string, notifyPeer: boolean) {
        if (this.other?.connectionId !== otherId || !this.screenAuthorized(publisher, screenId)) return;
        this.screenSessions[publisher].reason = reason;
        const transport = this.screenSessions[publisher].preview ? 'snapshot' : 'trtc';
        const route = { type: 'screen-transport', lessonId: this.room._id, publisher, screenId, transport, reason };
        if (this.peer.screenDirect) this.send({ ...route, streamId: otherId, targetStreamId: this.connectionId });
        if (notifyPeer && this.other.screenDirect) emitLesson({ uid: this.other._id, lessonId: this.room._id, connectionId: otherId, sentAt: Date.now(),
            message: { ...route, streamId: this.connectionId, targetStreamId: otherId } });
    }

    private async handleScreenTransport(payload: any, at: number, legacyObservation = false) {
        const { publisher, screenId, targetStreamId } = payload as { publisher: ScreenPublisher, screenId: string, targetStreamId: string };
        if (!this.peer || !this.announced || this.mediaConfig?.provider !== 'trtc' || !legacyObservation && !this.peer.screenDirect
            || this.room._id !== payload.lessonId || Date.now() - at > 10000 || this.other?.connectionId !== targetStreamId
            || !this.screenAuthorized(publisher, screenId)) return;
        const fallback = payload.type === 'screen-fallback';
        // New capabilities arrive in the first authenticated heartbeat. An old
        // peer and one that has just bound its socket initially look identical.
        if (fallback && payload.reason === 'unsupported' && (!this.other.screenDirect || !this.peer.screenDirect)
            && at - Math.max(+(this.peer.signalSince || 0), +(this.other.signalSince || 0)) < 3000) return;
        const isPublisher = (this.user._id === this.room.teacherUid) === (publisher === 'teacher');
        if (!fallback && (!this.directScreenAllowed(publisher)
            || !isPublisher && ['offer', 'progress'].includes(payload.kind) || isPublisher && ['answer', 'pressure'].includes(payload.kind))) return;
        const session = this.screenSessions[publisher];
        await this.checkLogin();
        if (fallback || Date.now() - this.lastAuthorization > 3000) await lesson.authorize(this.peer._id, this.domain._id, this.room._id);
        const paired = await lesson.currentMediaPair(this.room, this.peer, targetStreamId,
            session.preview ? 'preview' : fallback && payload.reason === 'unsupported' ? 'compatibility' : 'screen');
        if (!paired || this.other?.connectionId !== targetStreamId || this.screenSessions[publisher] !== session
            || !this.screenAuthorized(publisher, screenId)) return;
        if (!fallback) {
            if (!session.preview && !session.checkedAt) {
                const prev = await screenFallbacks.findOne({ _id: this.screenFallbackId(publisher, screenId, targetStreamId) });
                if (prev) { this.announceScreenFallback(publisher, screenId, prev.reason, targetStreamId, true); return; }
                session.checkedAt = at;
            }
            if (this.other?.connectionId !== targetStreamId || this.screenSessions[publisher] !== session || !this.directScreenAllowed(publisher)) return;
            emitLesson({ uid: this.other._id, lessonId: this.room._id, connectionId: targetStreamId, sentAt: at,
                message: { ...payload, uid: this.peer._id, streamId: this.connectionId } });
            return;
        }
        if (session.preview) {
            this.announceScreenFallback(publisher, screenId, session.reason || payload.reason, targetStreamId, true);
            return;
        }
        const row = session.reason ? session : await recordScreenFallback({
            _id: this.screenFallbackId(publisher, screenId, targetStreamId), lessonId: this.room._id, teacherUid: this.room.teacherUid,
            studentUid: this.room.studentUid, uid: this.peer._id, role: this.peer._id === this.room.teacherUid ? 'teacher' : 'student',
            publisher, screenId, at: new Date(at), reason: payload.reason,
            ...screenFallbackDiagnostics(payload),
        });
        if (row?.reason) this.announceScreenFallback(publisher, screenId, row.reason, targetStreamId, true);
    }

    private async refreshScreenRoutes(at: number, cloudObserved: boolean) {
        if (this.checkingScreenRoutes || !this.other || this.mediaConfig?.provider !== 'trtc') return;
        const otherId = this.other.connectionId;
        const active = (['teacher', 'student'] as const).filter(p => !this.screenSessions[p]?.preview && this.screenAuthorized(p, this.screenSessions[p]?.id));
        this.checkingScreenRoutes = true;
        try {
            for (const publisher of active) {
                const session = this.screenSessions[publisher];
                if (!session || this.other?.connectionId !== otherId || at - session.checkedAt < 4500) continue;
                if (session.reason) {
                    this.announceScreenFallback(publisher, session.id, session.reason, otherId, false);
                } else if (session.legacy && active.length === 1 && cloudObserved && this.user._id === this.room.teacherUid) {
                    // The old meter has one cloud-screen flag. Attribute that observation
                    // only when a single authorized desktop could have produced it.
                    await this.handleScreenTransport({ type: 'screen-fallback', lessonId: this.room._id, publisher, screenId: session.id,
                        targetStreamId: otherId, reason: 'unsupported' }, at, true);
                } else if (!session.legacy && this.peer.screenDirect) {
                    const row = await screenFallbacks.findOne({ _id: this.screenFallbackId(publisher, session.id, otherId) });
                    if (row) this.announceScreenFallback(publisher, session.id, row.reason, otherId, false);
                }
                session.checkedAt = at;
            }
        } catch (error) { this.ctx.logger?.warn?.('Cannot reconcile lesson desktop route %s: %s', this.room._id, error.code || error.name); }
        finally { this.checkingScreenRoutes = false; }
    }

    private relay(payload: any) {
        if (!this.room || !this.peer || !this.other || this.closing || payload.lessonId !== this.room._id
            || Date.now() - this.lastAuthorization > 6500 || Date.now() - this.lastLoginCheck > 6500
            || payload.seq <= this.sequences[payload.type] || this.other.serverId !== serverId) return;
        if (payload.type === 'camera-window') this.localAcceptsVp8 = payload.codec === 'vp8';
        if (payload.type === 'video' && payload.codec === 'vp8' && !this.remoteAcceptsVp8) return;
        if (payload.type === 'screen' && payload.codec === 'vp8' && !(this.otherScreenDetail && this.remoteScreenVp8)) return;
        if (payload.tile && !this.otherScreenTiles) return;
        if (payload.type === 'screen' && !!payload.sharp !== (this.localSharp && this.remoteSharp)) return;
        if (payload.type === 'screen' && (this.user._id !== this.room.studentUid
            || !this.screenSharing || !this.otherScreenWatching)) return;
        if (payload.type === 'screen-window' && (this.user._id !== this.room.teacherUid
            || !this.screenWatching || !this.otherScreenSharing)) return;
        if (payload.type === 'screen-window') this.localScreenVp8 = this.screenTiles && payload.codec === 'vp8';
        // The downstream socket knows it discarded a reference before the
        // receiver can observe a gap. Reuse its next authenticated request.
        if (payload.codec === 'vp8' && (payload.type === 'camera-window' && this.needsCameraKey
            || payload.type === 'screen-window' && this.needsScreenKey)) payload = { ...payload, key: true };
        this.sequences[payload.type] = payload.seq;
        if (['audio', 'video', 'screen'].includes(payload.type)) this.lastLegacyMedia = Date.now();
        emitLesson({ uid: this.other._id, lessonId: this.room._id, connectionId: this.other.connectionId,
            ...(payload.type === 'screen-snapshot' && { snapshotAgreement: { view: this.remoteSnapshotVersion, grant: this.localSnapshotVersion } }),
            sentAt: Date.now(), message: { ...payload, uid: this.user._id, streamId: this.connectionId } });
    }

    private sampleCamera(paired: boolean) {
        const now = Date.now();
        if (paired && this.sampleStart && now - this.sampleStart < 30000) return;
        if (this.sampleStart && now - this.sampleStart >= 10000) {
            const seconds = (now - this.sampleStart) / 1000;
            // Counters only. Neither camera content nor participant names belong in diagnostics.
            this.ctx.logger?.info?.('Lesson camera %s %s over %ss: from browser %s fps, to browser %s fps',
                this.room._id, this.room.teacherUid === this.user._id ? 'teacher' : 'learner', Math.round(seconds),
                (this.incomingCamera / seconds).toFixed(1), (this.outgoingCamera / seconds).toFixed(1));
            if (this.incomingNative || this.maxScreenWidth) this.ctx.logger?.info?.('Lesson media %s %s: VP8 in %s fps, largest detail canvas %sx%s',
                this.room._id, this.room.teacherUid === this.user._id ? 'teacher' : 'learner',
                (this.incomingNative / seconds).toFixed(1), this.maxScreenWidth, this.maxScreenHeight);
        }
        this.sampleStart = paired ? now : 0;
        this.incomingCamera = 0; this.outgoingCamera = 0; this.incomingNative = 0;
        this.maxScreenWidth = 0; this.maxScreenHeight = 0;
    }

    private resetScreen() {
        this.screenSessions = {};
        this.screenGrantRequest = 0;
        this.screenWatching = false; this.screenSharing = false; this.screenRequestId = 0; this.otherScreenRequestId = 0;
        this.localSnapshotVersion = null; this.remoteSnapshotVersion = null;
        this.lastReceivedSnapshot = -1;
        this.otherScreenWatching = false; this.otherScreenDetail = false; this.otherScreenSharing = false;
        this.otherTeacherScreenVersion = 0;
        this.otherScreenControlVersion = -1; this.detailVersion = 0; this.otherDetailVersion = 0;
        this.screenTiles = false; this.otherScreenTiles = false; this.localScreenVp8 = false; this.remoteScreenVp8 = false;
        this.localSharp = false; this.remoteSharp = false;
        this.localAcceptsVp8 = false; this.remoteAcceptsVp8 = false;
        this.needsCameraKey = false; this.needsScreenKey = false;
    }

    private screenControl(payload: any, receivedAt: number) {
        if (!this.room || !this.peer || payload.lessonId !== this.room._id) {
            throw new LessonError('JOIN_REQUIRED', '请先进入当前课堂。');
        }
        const teacher = this.user._id === this.room.teacherUid;
        if (payload.type === 'screen-view' ? !teacher : teacher) {
            throw new LessonError('INVALID_MESSAGE', '课堂屏幕操作身份不正确。');
        }
        if (this.closing || Date.now() - this.lastAuthorization > 6500 || Date.now() - this.lastLoginCheck > 6500) return;
        if (!teacher && payload.requestId !== undefined && payload.requestId !== this.otherScreenRequestId) return;
        this.lastActivity = Math.max(this.lastActivity, receivedAt);
        this.localSharp = payload.sharp === true;
        // Keep the same consent epoch across repeated two-second heartbeats.
        // Leaving preview or revoking the grant starts a new epoch on re-entry.
        this.localSnapshotVersion = payload.snapshots ? this.localSnapshotVersion ?? (this.screenControlVersion + 1) : null;
        if (payload.type === 'screen-view') {
            if (this.mediaConfig.provider === 'trtc') this.setLearnerViewSession(payload);
            if (payload.watching && !this.screenWatching) this.screenRequestId = this.screenControlVersion + 1;
            if (!payload.watching) this.screenRequestId = 0;
            this.detailVersion = payload.watching && payload.mode === 'detail' ? this.detailVersion || this.screenControlVersion + 1 : 0;
            this.screenWatching = payload.watching;
            this.screenTiles = payload.watching && payload.mode === 'detail' && payload.tiles === true;
            if (!this.screenTiles) this.localScreenVp8 = false;
        }
        else {
            this.screenSharing = payload.state === 'sharing';
            this.screenGrantRequest = this.screenSharing ? payload.requestId || 0 : 0;
        }
        if (!this.other || this.other.serverId !== serverId) return;
        // The normal view/grant heartbeat repairs a missed snapshot handoff without a database read.
        const preview = this.screenSessions.student;
        emitLesson({ uid: this.other._id, lessonId: this.room._id, connectionId: this.other.connectionId,
            ...(preview?.preview && preview.reason && this.screenAuthorized('student', preview.id)
                && { previewFallback: { screenId: preview.id, reason: preview.reason } }),
            sentAt: Date.now(), message: { ...payload, uid: this.user._id, streamId: this.connectionId,
                ...(teacher && this.screenRequestId && { requestId: this.screenRequestId }),
                ...(teacher && this.detailVersion && { detailVersion: this.detailVersion }),
                ...(this.localSnapshotVersion !== null && { snapshotVersion: this.localSnapshotVersion }),
                controlVersion: ++this.screenControlVersion } });
    }

    private async checkSession(announce = false) {
        if (!this.peer || this.closing || this.checking) return;
        if (Date.now() - this.lastActivity > 90_000) throw new LessonError('OFFLINE', '课堂连接已中断，请重新进入。');
        this.checking = true;
        const version = this.authorizationVersion;
        try {
            await this.checkLogin();
            const room = await lesson.pulse(this.peer, this.domain._id, Date.now(), this.lastActivity);
            let other = await lesson.otherMember(room, this.user._id);
            if (this.closing || version !== this.authorizationVersion) return;
            // The other browser can still have a short lease from the previous
            // server process. Wait for its fresh binding instead of repeatedly
            // disconnecting the participant who has already recovered.
            if (other && other.serverId !== serverId) other = null;
            const changed = this.other?.connectionId !== other?.connectionId;
            const screenCapabilityChanged = !!this.other?.screenDirect !== !!other?.screenDirect
                || !!this.other?.screenPreviewDirect !== !!other?.screenPreviewDirect;
            if (changed) this.resetScreen();
            this.room = room; this.other = other; this.lastAuthorization = Date.now();
            if (this.mediaConfig.provider === 'trtc') {
                if (room.avTransport !== 'direct') this.markCloudAv();
                else if (!this.peer.p2p || other && !other.p2p) {
                    await lesson.switchAvToTrtc(room, emitLesson, !this.peer.p2p ? this.peer._id : other._id, 'compatibility');
                    this.markCloudAv();
                }
            }
            this.sampleCamera(!!other);
            const snapshot = announce ? await lesson.snapshot(room, Date.now(), this.user._id) : null;
            if (this.closing || version !== this.authorizationVersion) return;
            const trtc = this.mediaConfig.provider === 'trtc' && (announce || Date.now() + 120_000 >= this.ticketExpiresAt)
                ? createLessonTrtcTicket(this.mediaConfig, room, this.user._id) : null;
            if (trtc) this.ticketExpiresAt = trtc.expiresAt;
            if (announce) {
                this.send({ type: 'ready', mediaProvider: this.mediaConfig.provider, ...(trtc ? { trtc, screenSnapshots: true, teacherScreen: true,
                    ...(this.peer.p2p && { screenDirect: true, peerScreenDirect: !!other?.screenDirect,
                        screenPreviewDirect: true, peerScreenPreviewDirect: !!other?.screenPreviewDirect, avDiagnostics: true, audioDiagnostics: true, videoDiagnostics: true,
                        voiceProtection: true, checkVoiceUplink: true, redundantAudio: true, cameraLossRelief: true, cameraReliefDiagnostics: true,
                        pathDiagnostics: true, setupCheckDiagnostics: true, setupCheckIncoming: true,
                        avTransport: this.cloudAv ? 'trtc' : 'direct', ownStreamId: this.connectionId,
                        iceServers: lessonIceServers(this.mediaConfig) }) } : { displayStats: true, cameraFlow: true, cameraVp8: true, screenFlow: true, screenTiles: true, screenVp8: true, screenSharp: true }),
                    screenModes: true, screenMarks: true, mediaUsage: true, lesson: snapshot, peerOnline: !!other, ...(other ? { peerStreamId: other.connectionId } : {}) });
                this.announced = true;
            } else {
                if (trtc) this.send({ type: 'trtc-ticket', lessonId: room._id, trtc });
                if (changed || screenCapabilityChanged) this.send({ type: 'peer', online: !!other,
                    ...(this.mediaConfig.provider === 'trtc' && this.peer.p2p && { screenDirect: !!other?.screenDirect, screenPreviewDirect: !!other?.screenPreviewDirect }),
                    ...(other ? { streamId: other.connectionId } : {}) });
            }
            if (other) {
                const [student, teacher] = this.peer._id === room.studentUid ? [this.peer, other] : [other, this.peer];
                try { this.attendanceThrough = await lesson.recordAttendance(room, student, teacher, this.attendanceThrough); }
                catch (error) { this.ctx.logger.warn('Unable to update lesson attendance for %s: %o', room._id, error); }
            }
        } finally {
            this.checking = false;
            if (!this.closing && version !== this.authorizationVersion) {
                void this.checkSession(announce).catch((error) => this.stop(knownError(error) ? error.message : '课堂连接已暂停。',
                    knownError(error) ? error.code : 'UNAVAILABLE'));
            }
        }
    }

    @subscribe('lesson/event')
    async onLessonEvent(event: lesson.LessonEvent) {
        if (event.message.type === 'av-signal' && event.connectionId === this.connectionId && !this.announced) await this.queue;
        if (this.closing || !this.peer || !this.room || event.uid !== this.user._id || event.lessonId !== this.room._id
            || (event.connectionId && event.connectionId !== this.connectionId)) return;
        const message = event.message;
        if (message.type === 'endpoint-reading') {
            // Internal worker request only (never accepted as a browser message).
            // The already-committed fallback may have switched the AV route.
            if (!this.announced || event.connectionId !== this.connectionId || !this.other?.p2p || !this.peer.p2p
                || this.other.connectionId !== message.streamId || !event.sentAt || Date.now() - event.sentAt > 6500
                || Date.now() - message.eventAt > 21000) return;
            try {
                if (await lesson.currentAvPair(this.room, this.peer, message.streamId) && !this.closing) {
                    await this.endpointHistory.attach(message as DiagnosticRequest, this.peer._id === this.room.teacherUid ? 'teacher' : 'student');
                }
            } catch (error) { this.ctx.logger?.warn?.('Cannot correlate classroom endpoint sample: %s', error.name); }
            return;
        }
        if (message.type === 'screen-signal' || message.type === 'screen-transport') {
            if (this.mediaConfig.provider !== 'trtc' || !this.peer.screenDirect || !this.announced || this.closing
                || event.connectionId !== this.connectionId || message.targetStreamId !== this.connectionId
                || message.lessonId !== this.room._id || !this.other || this.other.connectionId !== message.streamId
                || !event.sentAt || Date.now() - event.sentAt > 10000 || event.sentAt > Date.now() + 1000
                || Date.now() - this.lastAuthorization > 6500 || Date.now() - this.lastLoginCheck > 6500
                || !this.screenAuthorized(message.publisher, message.screenId)) return;
            if (message.type === 'screen-transport') {
                const session = this.screenSessions[message.publisher as ScreenPublisher];
                if (message.transport !== (session.preview ? 'snapshot' : 'trtc')) return;
                session.reason = message.reason;
                this.send(message);
            } else if (message.uid === this.other._id && this.directScreenAllowed(message.publisher)) {
                this.incomingScreenQueue = this.incomingScreenQueue.then(async () => {
                    const pair = await lesson.currentMediaPair(this.room, this.peer, message.streamId,
                        this.screenSessions[message.publisher as ScreenPublisher]?.preview ? 'preview' : 'screen');
                    if (pair && this.other?.connectionId === message.streamId && this.screenAuthorized(message.publisher, message.screenId)
                        && this.directScreenAllowed(message.publisher) && Date.now() - event.sentAt < 10000
                        && Date.now() - this.lastAuthorization <= 6500 && Date.now() - this.lastLoginCheck <= 6500) this.send(message);
                }).catch(error => this.ctx.logger?.warn?.('Cannot deliver desktop signal: %s', error.code || error.name));
                await this.incomingScreenQueue;
            }
            return;
        }
        if (message.type === 'av-transport') {
            if (this.mediaConfig?.provider === 'trtc' && message.avTransport === 'trtc') this.markCloudAv();
            return;
        }
        if (message.type === 'av-signal') {
            if (!this.peer.p2p || this.cloudAv || this.mediaConfig?.provider !== 'trtc' || event.connectionId !== this.connectionId
                || message.targetStreamId !== this.connectionId || message.lessonId !== this.room._id
                || message.uid !== (this.user._id === this.room.teacherUid ? this.room.studentUid : this.room.teacherUid)
                || !event.sentAt || Date.now() - event.sentAt > 10000 || event.sentAt > Date.now() + 1000) return;
            // A joining peer can send its offer before our presence notification
            // has made the round trip. Order it after our ready and peer events.
            this.incomingAvQueue = this.incomingAvQueue.then(async () => {
                if (!this.announced || Date.now() - event.sentAt > 10000 || !await this.authorizedAvPeer(message.streamId)) return;
                if (this.other?.connectionId !== message.streamId) this.send({ type: 'peer', online: true, streamId: message.streamId });
                this.send(message);
            }).catch((error) => this.stop(knownError(error) ? error.message : '课堂连接已暂停。', knownError(error) ? error.code : 'UNAVAILABLE'));
            await this.incomingAvQueue;
            return;
        }
        if (message.type === 'teacher-screen') {
            if (this.mediaConfig.provider === 'trtc' && this.user._id === this.room.studentUid
                && message.uid === this.room.teacherUid && message.lessonId === this.room._id
                && event.connectionId === this.connectionId && message.targetStreamId === this.connectionId
                && this.other?.connectionId === message.streamId && typeof message.sharing === 'boolean'
                && Number.isSafeInteger(message.version) && message.version > this.otherTeacherScreenVersion
                && event.sentAt && Date.now() - event.sentAt <= 10000 && event.sentAt <= Date.now() + 1000
                && Date.now() - this.lastAuthorization <= 6500 && Date.now() - this.lastLoginCheck <= 6500) {
                this.otherTeacherScreenVersion = message.version;
                this.setScreenSession('teacher', message.sharing, message.screenId);
                this.send(message);
            }
            return;
        }
        if (message.type === 'screen-mark') {
            const now = Date.now();
            if (this.user._id === this.room.studentUid && this.screenSharing && this.otherScreenDetail && this.otherDetailVersion
                && this.otherDetailVersion === message.detailVersion && this.otherScreenRequestId === message.requestId
                && event.connectionId === this.connectionId && message.targetStreamId === this.connectionId && message.lessonId === this.room._id
                && this.other?.connectionId === message.streamId && this.other?._id === message.uid && message.uid === this.room.teacherUid
                && event.sentAt && now - event.sentAt <= 1500 && event.sentAt <= now + 1000
                && now - this.lastLoginCheck <= 6500 && now - this.lastAuthorization <= 6500 && this.conn.bufferedAmount < 128 * 1024) this.send(message);
            return;
        }
        if (['screen-view', 'screen-state'].includes(message.type)) {
            // Consent is a versioned control. An IPC delay that makes a video frame
            // obsolete must not discard a fresh request to show the learner a choice.
            if (event.connectionId !== this.connectionId || !event.sentAt
                || Date.now() - event.sentAt > 10000 || event.sentAt > Date.now() + 1000
                || Date.now() - this.lastAuthorization > 6500 || Date.now() - this.lastLoginCheck > 6500
                || !this.other || message.lessonId !== this.room._id
                || !Number.isSafeInteger(message.controlVersion) || message.controlVersion < 0
                || message.controlVersion <= this.otherScreenControlVersion
                || message.streamId !== this.other.connectionId || message.uid !== this.other._id) return;
            const teacher = this.user._id === this.room.teacherUid;
            if (message.type === 'screen-view') {
                if (teacher || typeof message.watching !== 'boolean' || message.uid !== this.room.teacherUid) return;
                this.otherScreenWatching = message.watching;
                this.otherScreenRequestId = message.watching ? message.requestId || 0 : 0;
                this.otherScreenDetail = message.watching && message.mode === 'detail';
                if (this.mediaConfig.provider === 'trtc') this.setLearnerViewSession(message);
                this.otherDetailVersion = this.otherScreenDetail ? message.detailVersion || 0 : 0;
                this.otherScreenTiles = this.otherScreenDetail && message.tiles === true;
                if (!this.otherScreenTiles) this.remoteScreenVp8 = false;
            } else {
                if (!teacher || !['requested', 'sharing', 'stopped', 'declined'].includes(message.state) || message.uid !== this.room.studentUid
                    || (message.requestId !== undefined && message.requestId !== this.screenRequestId)) return;
                this.otherScreenSharing = message.state === 'sharing';
                this.screenGrantRequest = this.otherScreenSharing ? message.requestId || 0 : 0;
            }
            this.otherScreenControlVersion = message.controlVersion;
            this.remoteSharp = message.sharp === true;
            this.remoteSnapshotVersion = message.snapshots === true && Number.isSafeInteger(message.snapshotVersion)
                && message.snapshotVersion > 0 && message.snapshotVersion <= message.controlVersion ? message.snapshotVersion : null;
            this.send(message);
            const preview = this.screenSessions.student;
            if (preview?.preview && !preview.reason && event.previewFallback?.screenId === preview.id) {
                this.announceScreenFallback('student', preview.id, event.previewFallback.reason, message.streamId, false);
            }
            return;
        }
        if (['video', 'audio', 'screen', 'screen-snapshot', 'camera-window', 'screen-window'].includes(message.type)) {
            const snapshot = message.type === 'screen-snapshot';
            if (snapshot !== (this.mediaConfig.provider === 'trtc')) return;
            if (snapshot && (this.user._id !== this.room.teacherUid || message.uid !== this.room.studentUid
                || this.localSnapshotVersion === null || this.remoteSnapshotVersion === null || event.snapshotAgreement?.view !== this.localSnapshotVersion
                || event.snapshotAgreement?.grant !== this.remoteSnapshotVersion || message.seq <= this.lastReceivedSnapshot)) return;
            // Discard video first on a slow downlink. Old clients still accept their original frame sizes.
            const bufferLimit = snapshot || message.type === 'screen' && message.ticket !== undefined ? 4
                : message.type === 'video' && message.ticket !== undefined ? 8
                    : ['audio', 'camera-window', 'screen-window'].includes(message.type) ? 16 : 96;
            if (event.connectionId !== this.connectionId || message.lessonId !== this.room._id
                || !event.sentAt || event.sentAt > Date.now() + 1000 || Date.now() - event.sentAt > LESSON_MEDIA_MAX_AGE_MS
                || Date.now() - this.lastAuthorization > 6500 || Date.now() - this.lastLoginCheck > 6500
                || !this.other || message.streamId !== this.other.connectionId || message.uid !== this.other._id) return;
            if (message.type === 'screen' && (this.user._id !== this.room.teacherUid || message.uid !== this.room.studentUid
                || !this.screenWatching || !this.otherScreenSharing)) return;
            if (message.type === 'screen-window' && (this.user._id !== this.room.studentUid || message.uid !== this.room.teacherUid
                || !this.screenSharing || !this.otherScreenWatching)) return;
            if (message.tile && !this.screenTiles) return;
            if (message.type === 'screen' && !!message.sharp !== (this.localSharp && this.remoteSharp)) return;
            if (message.type === 'screen' && message.codec === 'vp8' && !this.localScreenVp8) return;
            if (message.type === 'video' && message.codec === 'vp8' && !this.localAcceptsVp8) return;
            const cameraDeltaStream = message.type === 'video' && message.codec === 'vp8';
            const screenDeltaStream = message.type === 'screen' && message.codec === 'vp8';
            if (this.conn.bufferedAmount > bufferLimit * 1024) {
                if (cameraDeltaStream) this.needsCameraKey = true;
                if (screenDeltaStream) this.needsScreenKey = true;
                return;
            }
            if (cameraDeltaStream && this.needsCameraKey || screenDeltaStream && this.needsScreenKey) {
                if (!message.key) return;
                if (cameraDeltaStream) this.needsCameraKey = false;
                else this.needsScreenKey = false;
            }
            if (message.type === 'screen-window') this.remoteScreenVp8 = this.otherScreenTiles && message.codec === 'vp8';
            if (message.type === 'camera-window') this.remoteAcceptsVp8 = message.codec === 'vp8';
            if (snapshot) this.lastReceivedSnapshot = message.seq;
            this.send(message);
            if (['audio', 'video', 'screen'].includes(message.type)) this.lastLegacyMedia = Date.now();
            if (message.type === 'video' && this.sampleStart) this.outgoingCamera++;
            return;
        }
        if (message.type === 'owner') {
            const owner = await lesson.members.findOne({ _id: this.user._id, lessonId: this.room._id });
            if (this.closing || !owner) return;
            // IPC delivery can reorder two bindings of the SAME admission
            // version. Only the owner currently recorded by Mongo may replace
            // this socket; a delayed notification from its predecessor cannot.
            if (Number.isSafeInteger(message.ownerVersion) && message.ownerVersion !== owner.ownerVersion) return;
            if (message.connectionId && message.connectionId !== owner.connectionId) return;
            if (owner.connectionId !== this.connectionId || owner.ownerVersion !== this.peer.ownerVersion) {
                this.stop('课堂已重新连接。', 'REPLACED');
            }
            return;
        }
        if (message.type === 'ended') {
            this.send(message); this.closing = true; this.lastAuthorization = 0; this.other = null; this.resetScreen();
            this.close(4000, 'Ended'); return;
        }
        // Invalidate an in-flight authorization as well as its cached lease.
        // A late heartbeat must not revive media after leave/replacement.
        this.authorizationVersion++; this.lastAuthorization = 0;
        try {
            await this.checkSession();
            if (!this.closing && message.type === 'lesson') this.send(message);
        } catch (error) { this.stop(knownError(error) ? error.message : '课堂连接已暂停。', knownError(error) ? error.code : 'UNAVAILABLE'); }
    }

    @subscribe('user/delcache')
    onUserPermissionsChanged() { this.authorizationVersion++; this.lastAuthorization = 0; this.lastLoginCheck = 0; }

    @subscribe('domain/delete-cache')
    onDomainPermissionsChanged() { this.authorizationVersion++; this.lastAuthorization = 0; }

    async cleanup() {
        const flushReceived = !this.closing && this.lastActivity > +(this.peer?.lastSignalAt || 0);
        this.closing = true; this.lastAuthorization = 0; this.resetScreen();
        if (!this.peer || !this.room) return;
        if (flushReceived) {
            try {
                await this.checkLogin();
                await lesson.pulse(this.peer, this.room.domainId, Date.now(), this.lastActivity);
            } catch (error) {
                if (!knownError(error)) this.ctx.logger.warn('Unable to flush final classroom signal for %s: %o', this.room._id, error);
            }
        }
        const current = await lesson.members.findOne({ _id: this.user._id, lessonId: this.room._id, connectionId: this.connectionId });
        await lesson.disconnect(this.peer, this.room);
        if (current) emitLesson({ uid: this.user._id === this.room.teacherUid ? this.room.studentUid : this.room.teacherUid,
            lessonId: this.room._id, message: { type: 'peer', online: false } });
    }
}

export async function injectLesson(handler: Handler) {
    if (handler.request.method.toUpperCase() !== 'GET' || handler.response.redirect || handler.response.status >= 400
        || !handler.response.template || handler.user?._id <= 1 || !handler.user?.hasPriv(PRIV.PRIV_USER_PROFILE)
        || handler.session.sudoUid) return;
    const path = handler.request.originalPath.replace(/^\/d\/[^/]+(?=\/|$)/, '') || '/';
    if (/^\/(?:login|logout|register|lostpass|oauth)(?:\/|$)/i.test(path)
        || /^\/user\/(?:sudo|tfa|webauthn)(?:\/|$)/i.test(path) || /^\/home\/changeMail(?:\/|$)/i.test(path)) return;
    let domainId = handler.domain._id;
    let access: Awaited<ReturnType<typeof lesson.scope>>;
    try { access = await lesson.scope(handler.user._id, domainId); } catch {
        // Account pages may resolve to system while the learner belongs to a
        // teaching domain. Resolve independently of asynchronous injection order.
        const workspaceDoc = (handler as Handler & { workspaceDoc?: { _id: string } }).workspaceDoc;
        const spaces = [...new Set([workspaceDoc?._id, workspace.resolveDomainWorkspaceId(handler.domain),
            ...await workspace.getAssignedWorkspaceIds(handler.user._id)].filter(Boolean))];
        for (const space of spaces) {
            // eslint-disable-next-line no-await-in-loop
            for (const classroom of await workspace.getDomains(space)) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    access = await lesson.scope(handler.user._id, classroom._id); domainId = classroom._id; break;
                } catch { /* Try another joined classroom. */ }
            }
            if (access) break;
        }
        if (!access) return;
    }
    handler.UiContext.lesson = { enabled: true, uid: handler.user._id, canTeach: access.canTeach,
        apiUrl: handler.url('lesson', { domainId }), socketUrl: handler.url('lesson_conn', { domainId }),
        resumeUrl: handler.url('lesson_resume', { domainId }), inboxUrl: handler.url('lesson_inbox', { domainId }),
        notificationsUrl: handler.url('lesson_notifications', { domainId }) };
}

export function apply(ctx: Context) {
    ctx.Route('lesson', '/lesson', LessonHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('lesson_resume', '/lesson/resume', LessonResumeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('lesson_inbox', '/lesson/inbox', LessonInboxHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Connection('lesson_notifications', '/lesson/notifications', LessonNotificationHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Connection('lesson_conn', '/lesson/conn', LessonConnectionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.on('handler/after', injectLesson);
    if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
        let expiring = false;
        const expire = async () => {
            if (expiring) return;
            expiring = true;
            try { await lesson.expireOverdue(emitLesson); }
            catch (error) { ctx.logger.warn('Classroom expiry failed: %o', error); }
            finally { expiring = false; }
        };
        ctx.interval(expire, 5000);
        void expire();
        ctx.interval(() => lesson.retryAttendance().catch((error) => ctx.logger.warn('Classroom attendance retry failed: %o', error)), 30_000);
    }
}
