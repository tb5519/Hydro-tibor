import { createHash } from 'crypto';
import { hostname } from 'os';
import { BSON } from 'mongodb';
import type { Context } from '../context';
import {
    authorizeRelay, checkShareOrigin, LIVE_SHARE_MAX_BYTES, LiveShareError, ShareRateLimit, ShareSession,
    sessionRole, shareId, sharePage, validateRelayData, validateShareMessage,
} from '../lib/live_share';
import { createDesktopTrtcTicket, readLessonMediaConfig } from '../lib/lesson_trtc';
import {
    BoardMessage, BoardPreview, BoardViewport, isBoardRealtime, validateBoardMessage, validateBoardRealtime,
} from '../lib/share_board';
import { broadcastDrawing, validateBroadcastMessage, validateBroadcastRelay } from '../lib/teacher_broadcast';
import { PERM, PRIV } from '../model/builtin';
import * as share from '../model/live_share';
import domain from '../model/domain';
import { switchDirection } from '../model/live_share_switch';
import {
    boardExpiry, boardImage, boardPermissions, boardPresentation, BoardPresenter, boardReadOnly, boardState,
    desktopBoardPresentation, editBoard, setBoardPermissions, setBoardPresentation, setBoardViewport, setBoardVisibility,
} from '../model/share_board';
import * as broadcast from '../model/teacher_broadcast';
import token from '../model/token';
import workspace from '../model/workspace';
import bus from '../service/bus';
import { ConnectionHandler, Handler, subscribe } from '../service/server';

const cluster = process.env.exec_mode === 'cluster_mode';
const serverId = cluster ? `${hostname()}:${process.env.name || 'hydro'}` : share.opaqueShareId();
const MAX_PENDING_MESSAGES = 160;
const MAX_PENDING_BYTES = 1024 * 1024;
let pendingIPCBytes = 0;

/** Learning payloads must not enter the generic durable Mongo event outbox. */
export function emitLiveShare(event: share.ShareEvent) {
    if (!cluster) {
        void bus.parallel('live-share/event', event);
        return;
    }
    if (!process.send || !process.connected) throw new LiveShareError('UNAVAILABLE', '共享连接暂时不可用，请重新连接。');
    const payload = BSON.EJSON.stringify([event]);
    const bytes = Buffer.byteLength(payload);
    if (pendingIPCBytes + bytes > 4 * 1024 * 1024) throw new LiveShareError('BACKPRESSURE', '共享正在重新同步，请稍候。');
    pendingIPCBytes += bytes;
    try {
        process.send({ type: 'hydro:broadcast', data: { event: 'live-share/event', payload } }, () => { pendingIPCBytes -= bytes; });
    } catch (error) { pendingIPCBytes -= bytes; throw error; }
}

type BoardRoom = ShareSession | broadcast.BroadcastRoom;
const boardEvents = new Set(['board:changed', 'board:preview', 'board:viewport', 'board:presentation', 'board:permissions']);

function emitBoard(room: BoardRoom, message: Record<string, any>) {
    const teacher = { uid: room.teacherUid, tabId: room.teacherTabId };
    const recipients = [teacher, ...('viewers' in room
        ? room.viewers.map(({ uid, tabId }) => ({ uid, tabId })) : [{ uid: room.studentUid, tabId: room.studentTabId }])];
    emitLiveShare({ ...teacher, recipients, message: { ...message, connectionId: share.connectionKey(room), sessionId: room._id } });
}

async function loginAllows(handler: ConnectionHandler, permission: bigint) {
    const login = handler.session._id ? await token.get(handler.session._id, token.TYPE_SESSION) : null;
    try {
        return !!login && login.uid === handler.user._id && !login.sudoUid && +login.expireAt > Date.now()
            && (BigInt(login.scope ?? PERM.PERM_ALL) & permission) === permission;
    } catch { return false; }
}

abstract class BoardConnection extends ConnectionHandler {
    maxMessageBytes = LIVE_SHARE_MAX_BYTES;
    protected disposed = false;
    protected readonly presenter: BoardPresenter = 'primary';
    protected readonly boardSource = share.opaqueShareId();
    private boardLease: { room: BoardRoom, expiresAt: number, permissions: Awaited<ReturnType<typeof boardPermissions>> } | null = null;
    private readonly draftPreviews = new Map<string, BoardPreview>();
    private previewTokens = 8;
    private previewUpdated = Date.now();
    private readonly limiter = new ShareRateLimit();
    private readonly boardDownloads = new ShareRateLimit();
    private pending = 0;
    private pendingBytes = 0;
    protected queue = Promise.resolve();
    protected abstract validateMessage(payload: any): void;
    protected abstract processMessage(payload: any): Promise<void>;
    protected abstract boardRoom(sessionId: string): Promise<BoardRoom>;

    async message(payload: any) {
        if (this.disposed) return;
        const realtime = isBoardRealtime(payload);
        let bytes = 0;
        try {
            this.validateMessage(payload);
            if (realtime && payload.type === 'board:preview' && (this.pending >= 16 || !this.takePreviewToken(payload))) return;
            bytes = this.limiter.accept(payload);
            // WebSocket callbacks can deliver an entire small-frame burst while
            // the first permission lookup is awaiting I/O. Bound actual queued
            // bytes and the existing 160-event burst, not an arbitrary 16 frames.
            if (this.pending >= MAX_PENDING_MESSAGES || this.pendingBytes + bytes > MAX_PENDING_BYTES) {
                throw new LiveShareError('BACKPRESSURE', '共享正在重新同步，请稍候。');
            }
        } catch (error) {
            if (!realtime || !['RATE_LIMIT', 'BACKPRESSURE'].includes(error.code)) {
                this.report(error, payload?.type?.startsWith?.('broadcast:'), payload);
            }
            return;
        }
        this.pending++;
        this.pendingBytes += bytes;
        this.queue = this.queue.then(async () => { if (!this.disposed) await this.processMessage(payload); })
            .catch((error) => this.report(error, payload?.type?.startsWith?.('broadcast:'), payload)).finally(() => {
                this.pending--; this.pendingBytes -= bytes;
            });
        await this.queue;
    }

    protected report(error: any, isBroadcast = false, payload?: any) {
        if (this.disposed) return;
        const known = error instanceof LiveShareError;
        if (typeof payload?.type === 'string' && payload.type.startsWith('board:')) {
            this.send({ type: 'board:error', sessionId: shareId(payload.sessionId) ? payload.sessionId : undefined,
                requestId: shareId(payload.requestId) ? payload.requestId : undefined, imageId: shareId(payload.imageId) ? payload.imageId : undefined,
                ...(shareId(payload.presentationId) && { presentationId: payload.presentationId }),
                ...(shareId(payload.permissionId) && { permissionId: payload.permissionId }),
                operation: payload.type.slice(0, 32), code: known ? error.code : 'UNAVAILABLE', message: known ? error.message : '演示板暂时无法同步，请重试。' });
            return;
        }
        this.send({ type: isBroadcast ? 'broadcast:error' : 'error', code: known ? error.code : 'UNAVAILABLE', message: known ? error.message : '共享暂时不可用，请稍后重新连接。',
            ...(['page', 'switch', 'broadcast:start'].includes(payload?.type) ? { operation: payload.type,
                requestId: typeof payload.requestId === 'string' ? payload.requestId.slice(0, 96) : undefined } : {}) });
    }

    private takePreviewToken(preview: BoardPreview) {
        if ('previewId' in preview ? !preview.item : !preview.points.length) return true;
        const now = Date.now();
        this.previewTokens = Math.min(8, this.previewTokens + (now - this.previewUpdated) * 36 / 1000);
        this.previewUpdated = now;
        if (this.previewTokens < 1) return false;
        this.previewTokens--;
        return true;
    }

    protected revokeBoardLease() { if (this.boardLease) this.boardLease.expiresAt = 0; }

    protected clearDraftPreviews() {
        const lease = this.boardLease;
        const previews = [...this.draftPreviews.values()];
        this.draftPreviews.clear();
        if (!lease || share.transportRetired(lease.room._id)) return;
        for (const preview of previews) {
            const cleared = 'previewId' in preview ? { ...preview, item: null } : { ...preview, points: [] };
            try {
                emitBoard(lease.room, { ...cleared, boardSource: this.boardSource, student: lease.room.teacherUid !== this.user._id,
                    permissionVersion: lease.permissions.permissionVersion });
            } catch { /* The receiving preview expires if its clear cannot be delivered. */ }
        }
    }

    protected async processBoardRealtime(payload: BoardPreview | BoardViewport) {
        if (share.transportRetired(payload.sessionId)) return;
        if (this.boardLease?.room._id !== payload.sessionId || this.boardLease.expiresAt <= Date.now()) {
            const room = await this.boardRoom(payload.sessionId);
            const permissions = await boardPermissions(share.connectionKey(room));
            if (this.boardLease?.room._id !== room._id) this.clearDraftPreviews();
            this.boardLease = { room, permissions, expiresAt: Date.now() + 500 };
        }
        const { room, permissions } = this.boardLease;
        if (this.disposed || share.transportRetired(room._id)) return;
        const student = room.teacherUid !== this.user._id;
        if (student && !permissions.studentCanEdit) return;
        if (payload.type === 'board:viewport') {
            const state = await setBoardViewport(share.connectionKey(room), payload.top, payload.viewportId,
                student ? permissions.permissionVersion : undefined);
            if (!state) {
                this.revokeBoardLease();
                return;
            }
            if (!this.disposed && !share.transportRetired(room._id)) emitBoard(room, { type: payload.type, student, ...state });
            return;
        }
        // Short-lived room leases do not authorize a learner's pen across a permission change.
        if (student) {
            const current = await boardPermissions(share.connectionKey(room));
            if (this.disposed || share.transportRetired(room._id)) return;
            if (!current.studentCanEdit || current.permissionVersion !== permissions.permissionVersion) {
                this.revokeBoardLease(); return;
            }
        }
        const id = 'previewId' in payload ? payload.previewId : payload.strokeId;
        const active = 'previewId' in payload ? !!payload.item : !!payload.points.length;
        if (active && this.draftPreviews.size >= 16 && !this.draftPreviews.has(id)) {
            this.draftPreviews.delete(this.draftPreviews.keys().next().value);
        }
        if (active) this.draftPreviews.set(id, payload);
        else this.draftPreviews.delete(id);
        emitBoard(room, { ...payload, boardSource: this.boardSource, student, permissionVersion: permissions.permissionVersion });
    }

    protected async processBoard(payload: BoardMessage) {
        let room = await this.boardRoom(payload.sessionId);
        const id = share.connectionKey(room);
        const envelope = { sessionId: room._id, connectionId: id };
        if (payload.type === 'board:edit' || payload.type === 'board:presentation'
            || payload.type === 'board:visibility' || payload.type === 'board:permissions') {
            let message: Record<string, any>;
            let changed = true;
            const student = room.teacherUid !== this.user._id;
            let studentVersion: number | undefined;
            if (student && (payload.type === 'board:edit' || payload.type === 'board:visibility')) {
                const permissions = await boardPermissions(id);
                if (!permissions.studentCanEdit) throw boardReadOnly();
                studentVersion = permissions.permissionVersion;
            }
            if (payload.type === 'board:presentation' || payload.type === 'board:visibility') {
                if (payload.type === 'board:presentation' && student) {
                    throw new LiveShareError('FORBIDDEN', '此演示板开关需要老师操作。');
                }
                const result = payload.type === 'board:visibility'
                    ? await setBoardVisibility(id, payload.presentationId, payload.open, studentVersion)
                    : await setBoardPresentation(id, this.presenter, payload.presentationId, payload.open);
                message = { type: 'board:presentation', ...result.state };
                changed = result.changed;
            } else if (payload.type === 'board:permissions') {
                if (student) throw new LiveShareError('FORBIDDEN', '只有老师可以设置演示板的操作权限。');
                const result = await setBoardPermissions(id, payload.permissionId, payload.studentCanEdit);
                message = { type: 'board:permissions', ...result.state };
                changed = result.changed;
            } else if (payload.type === 'board:edit') {
                message = { type: 'board:changed', ...await editBoard(id, payload, studentVersion), requestId: payload.requestId };
                this.draftPreviews.delete(payload.item?.id || payload.removeId);
            }
            // If a direction switch committed during the write, its new audience may have read the previous snapshot.
            const authority = await share.occupancy.findOne({ _id: room.teacherUid, roomId: id, closed: { $ne: true } });
            if (!authority) {
                await Promise.all([share.boards.deleteOne({ _id: id }), share.boardViewports.deleteOne({ _id: id })]);
                throw new LiveShareError('ENDED', '这次共享已经结束。');
            }
            if (authority.transportId && authority.transportId !== room._id) {
                const filter = { _id: authority.transportId, active: true, connectionId: id };
                room = await share.sessions.findOne(filter) || await broadcast.rooms.findOne(filter);
                if (!room) throw new LiveShareError('STALE_SESSION', '共享方向已改变，请重新同步。');
            }
            if (changed) emitBoard(room, message);
            if ((payload.type === 'board:presentation' || payload.type === 'board:visibility') && !this.disposed) {
                this.send({ ...message, sessionId: room._id, connectionId: id,
                    acknowledgedPresentationId: payload.presentationId, acknowledgedOpen: payload.open });
            } else if (payload.type === 'board:permissions' && !this.disposed) {
                this.send({ ...message, sessionId: room._id, connectionId: id, acknowledgedPermissionId: payload.permissionId });
            }
        } else {
            let message: Record<string, any>;
            if (payload.type === 'board:sync') message = { type: 'board:state', ...envelope, ...await boardState(id) };
            else if (payload.type === 'board:presentation-sync') {
                message = { type: 'board:presentation', ...envelope, ...await boardPresentation(id) };
            } else message = { type: 'board:image', ...envelope, imageId: payload.imageId, imageData: await boardImage(id, payload.imageId) };
            if (this.disposed) return;
            if (!await share.currentTransport(room)) throw new LiveShareError('STALE_SESSION', '共享方向已改变，请重新同步。');
            if (this.conn.bufferedAmount > 2 * 1024 * 1024) throw new LiveShareError('BACKPRESSURE', '图片传输中，请稍后重试。');
            this.boardDownloads.accept(message);
            this.send(message);
        }
    }
}

export class LiveShareConnectionHandler extends BoardConnection {
    private peer: share.SharePresence;
    private canTeach = false;
    private readonly connectionId = share.opaqueShareId();
    private lastBoardLease = 0;
    private previewSession = '';
    private previewAuthorizedUntil = 0;
    private outgoing = Promise.resolve();
    private outgoingBytes = 0;
    private currentSession: ShareSession;
    private currentBroadcast: broadcast.BroadcastRoom;
    private lastBroadcastAuthorization = 0;
    private lastBroadcastDiscovery = 0;
    private checkingBroadcast = false;
    private broadcastPaused = false;
    private desktopTicketExpiry = 0;
    private lastAuthorization = 0;
    private lastPeerCheck = 0;
    private lastPresenceCheck = 0;
    private lastLoginCheck = 0;
    private activePageGrant: string;
    private lastGrantRenewal = 0;
    private lastDiscovery = 0;
    private paused = false;
    private announcedAssist = '';
    // A cached learner page can display its code without supporting
    // learner-priority conflict resolution. Track only the current page.
    private editorScope = '';
    private versionedEditors = new Set<string>();
    private sessionCheck: Promise<void>;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.session.sudoUid) throw new LiveShareError('FORBIDDEN', '请退出账号代看后使用共享。');
        checkShareOrigin(this.request.headers.origin, this.request.host);
        await this.limitRate('live_share_connect', 60, 60);
        try { await share.teacherScope(this.user._id, this.domain._id); this.canTeach = true; } catch {
            await share.studentScope(this.user._id, this.domain._id);
        }
        await this.checkLogin();
        this.ctx.setTimeout(() => { if (!this.peer) this.close(4000, 'Hello timeout'); }, 15000);
        this.ctx.interval(() => this.checkSession().catch(() => {}), 5000);
    }

    protected validateMessage(payload: any) {
        if (typeof payload?.type === 'string' && payload.type.startsWith('broadcast:')) validateBroadcastMessage(payload);
        else if (isBoardRealtime(payload) && !('strokeId' in payload)) validateBoardRealtime(payload);
        else if (typeof payload?.type === 'string' && payload.type.startsWith('board:')) validateBoardMessage(payload);
        else validateShareMessage(payload);
    }

    private async checkLogin() {
        if (Date.now() - this.lastLoginCheck < 3000) return;
        const permission = this.canTeach ? PERM.PERM_EDIT_DOMAIN : PERM.PERM_VIEW;
        if (!await loginAllows(this, permission)) {
            if (this.currentSession) await share.endSession(this.currentSession, '账号登录已失效，共享已结束。', emitLiveShare);
            if (this.currentBroadcast && broadcast.role(this.currentBroadcast, this.peer) === 'teacher') {
                await broadcast.end(this.currentBroadcast, '老师登录已失效，分享已结束。', emitLiveShare);
            }
            this.close(4003, 'Login revoked');
            throw new LiveShareError('FORBIDDEN', '登录已失效或权限已改变，请重新登录。');
        }
        this.lastLoginCheck = Date.now();
    }

    protected async processMessage(payload: any) {
        await this.checkLogin();
        if (payload.type === 'hello') {
            if (this.peer && (this.peer.tabId !== payload.tabId || this.peer.pageId !== payload.pageId)) {
                throw new LiveShareError('INVALID_HELLO', '页面已切换，请重新连接。');
            }
            const pageAllowed = await share.verifyPageGrant(this.user._id, this.domain._id, payload.pageGrant, payload.url);
            if (!this.canTeach && !pageAllowed) {
                throw new LiveShareError('UNSUPPORTED_PAGE', '当前页面尚未获准共享，请刷新页面。');
            }
            const scope = this.canTeach ? await share.teacherScope(this.user._id, this.domain._id)
                : await share.studentScope(this.user._id, this.domain._id);
            let desktop = false;
            if (payload.desktop === true) {
                try { desktop = readLessonMediaConfig().provider === 'trtc'; } catch { /* Other assistant features remain available. */ }
            }
            this.peer = await share.connectPresence({ uid: this.user._id, tabId: payload.tabId, pageId: payload.pageId,
                connectionId: this.connectionId, deviceId: payload.deviceId, domainId: this.domain._id, workspaceId: scope.workspaceId,
                url: pageAllowed ? payload.url : '', title: payload.title, visible: payload.visible, canTeach: this.canTeach, desktop, serverId,
                ...(payload.activate === true ? { lastActivatedAt: new Date() } : {}) }, Date.now(), payload.activate === false);
            if (!this.peer) { this.close(4002, 'Tab identity in use'); return; }
            this.activePageGrant = pageAllowed ? payload.pageGrant : undefined;
            this.lastGrantRenewal = Date.now();
            emitLiveShare({ uid: this.peer.uid, tabId: this.peer.tabId,
                message: { type: 'peer-connected', connectionId: this.connectionId } });
            this.lastPeerCheck = Date.now();
            this.send({ type: 'ready', uid: this.user._id, canTeach: this.canTeach, ...(desktop && { desktop: true }) });
            await share.followStudentTab(this.peer, emitLiveShare, Date.now(), payload.activate);
            await broadcast.follow(this.peer, emitLiveShare, Date.now(), payload.activate);
            this.currentSession = await share.sessionFor(this.peer);
            if (!this.currentSession) this.send({ type: 'assist:idle' });
            this.currentBroadcast = await broadcast.roomFor(this.peer);
            await this.checkSession(true);
            return;
        }
        if (!this.peer) throw new LiveShareError('NOT_READY', '共享连接正在准备，请稍候。');
        const realtime = isBoardRealtime(payload);
        if (Date.now() - this.lastPeerCheck > 3000 || (!realtime && !['relay', 'broadcast:relay'].includes(payload.type))) {
            const connected = await share.livePresence(this.peer.uid, this.peer.tabId);
            if (!connected || connected.connectionId !== this.connectionId) {
                if (connected) this.close(4002, 'Tab identity in use');
                else this.close(1013, 'Presence expired, reconnect');
                throw new LiveShareError('REPLACED', '页面已重新连接，正在恢复共享。');
            }
            this.lastPeerCheck = Date.now();
        }
        if (realtime) { await this.processBoardRealtime(payload); return; }
        if (payload.type.startsWith('board:')) { await this.processBoard(payload); return; }
        if (payload.type === 'page') {
            this.peer = await share.updatePresencePage(this.peer, payload);
            this.activePageGrant = payload.url ? payload.pageGrant : undefined;
            this.lastGrantRenewal = Date.now();
            this.lastAuthorization = 0; this.lastBroadcastAuthorization = 0;
            this.send({ type: 'page-ready', pageId: this.peer.pageId, requestId: payload.requestId });
            await this.checkSession(true);
            return;
        }
        if (payload.type === 'pulse') {
            const wasVisible = this.peer.visible;
            await share.pulsePresence(this.peer, payload.visible && (!!this.peer.url || this.canTeach), Date.now(), payload.activate);
            if (this.activePageGrant && Date.now() - this.lastGrantRenewal >= 60 * 60 * 1000) {
                if (!await share.renewPageGrant(this.peer, this.activePageGrant)) this.activePageGrant = undefined;
                this.lastGrantRenewal = Date.now();
            }
            const followed = await broadcast.follow(this.peer, emitLiveShare, Date.now(), payload.activate);
            if (followed) this.currentBroadcast = followed;
            if (!this.canTeach && wasVisible && !this.peer.visible && this.currentSession) {
                for (const [uid, tabId] of [[this.currentSession.teacherUid, this.currentSession.teacherTabId],
                    [this.currentSession.studentUid, this.currentSession.studentTabId]] as [number, string][]) {
                    emitLiveShare({ uid, tabId, message: { type: 'paused', sessionId: this.currentSession._id, pageId: this.currentSession.pageId,
                        reason: '学员已切换标签页，等待当前学习页面。' } });
                }
            }
            if (!this.canTeach && this.currentSession?.studentTabId !== this.peer.tabId) {
                this.currentSession = await share.followStudentTab(this.peer, emitLiveShare, Date.now(), payload.activate) || this.currentSession;
            }
            await this.checkSession();
            const room = this.currentSession || this.currentBroadcast;
            if (room && Date.now() - this.lastBoardLease > 60 * 60 * 1000) {
                this.lastBoardLease = Date.now();
                // An active, idle board survives long lessons. Abandoned boards expire after a server interruption.
                await share.boards.updateOne({ _id: share.connectionKey(room) }, { $set: { expiresAt: boardExpiry() } });
            }
        } else if (payload.type === 'switch') {
            const room = await switchDirection(this.peer, payload, emitLiveShare);
            this.currentSession = 'viewers' in room ? null : room;
            this.currentBroadcast = 'viewers' in room ? room : null;
            this.lastAuthorization = 0; this.lastBroadcastAuthorization = 0;
            this.send({ type: 'switch:ready', requestId: payload.requestId, mode: payload.mode,
                sessionId: room._id, ...share.connectionInfo(room) });
        } else if (payload.type.startsWith('broadcast:')) await this.processBroadcast(payload);
        else if (payload.type === 'list') {
            if (!this.canTeach) throw new LiveShareError('FORBIDDEN', '只有老师可以选择共享学员。');
            this.send({ type: 'students', students: await share.listStudents(this.peer.uid, this.peer.domainId) });
        } else if (payload.type === 'start') {
            if (!this.canTeach) throw new LiveShareError('FORBIDDEN', '只有老师可以发起共享。');
            await share.teacherScope(this.peer.uid, this.peer.domainId);
            this.currentSession = await share.startSession(this.peer, payload.studentUid, payload.tabId, emitLiveShare, undefined, payload.mode);
            this.lastAuthorization = Date.now();
        } else if (payload.type === 'stop') {
            const session = await share.sessions.findOne({ _id: payload.sessionId });
            const role = session && sessionRole(session, this.peer.uid, this.peer.tabId);
            if (!session || role !== 'teacher') {
                throw new LiveShareError('FORBIDDEN', '没有权限结束这个画面连接。');
            }
            if (session.active) await share.endSession(session, '老师已结束共享。', emitLiveShare);
            else this.send({ type: 'ended', sessionId: session._id, ...await share.connectionDeparture(session), reason: '共享已结束。' });
        } else if (payload.type === 'relay') await this.relay(payload);
    }

    protected async boardRoom(sessionId: string) {
        const filter = { _id: sessionId, active: true, expiresAt: { $gt: new Date() } };
        const room = await share.sessions.findOne(filter) || await broadcast.rooms.findOne(filter);
        if (!room || (room.mode && room.mode !== 'assist') || room.workspaceId !== this.peer.workspaceId
            || !await share.currentTransport(room)) throw new LiveShareError('ENDED', '这次共享已经结束。');
        const learner = 'viewers' in room ? room.viewers.find(v => v.uid === this.peer.uid && v.tabId === this.peer.tabId)
            : { uid: room.studentUid, tabId: room.studentTabId, deviceId: room.studentDeviceId, domainId: room.domainId };
        const teacher = room.teacherUid === this.peer.uid && room.teacherTabId === this.peer.tabId;
        if (teacher !== this.canTeach || (teacher ? room.teacherDeviceId && room.teacherDeviceId !== this.peer.deviceId
            : !learner || learner.uid !== this.peer.uid || learner.tabId !== this.peer.tabId || learner.deviceId !== this.peer.deviceId)) {
            throw new LiveShareError('FORBIDDEN', '当前页面没有加入这次共享。');
        }
        const authorized = teacher && 'viewers' in room ? await share.teacherScope(this.peer.uid, this.peer.domainId)
            : (await share.authorizePair(room.teacherUid, learner.uid, learner.domainId)).teacher;
        if (authorized.workspaceId !== room.workspaceId) throw new LiveShareError('FORBIDDEN', '当前课堂的权限已改变。');
        return room;
    }

    private async relay(payload: any) {
        if (share.transportRetired(payload.sessionId)) return;
        let session = this.currentSession?._id === payload.sessionId ? this.currentSession : null;
        if (!session || Date.now() - this.lastAuthorization > 3000) {
            session = await share.sessions.findOne({ _id: payload.sessionId, active: true });
            if (!session || !sessionRole(session, this.peer.uid, this.peer.tabId)
                || !await share.currentTransport(session)) throw new LiveShareError('ENDED', '共享已结束。');
            session = await share.refreshSession(session, emitLiveShare);
            if (!session) throw new LiveShareError('PAUSED', '正在等待对方重新连接。');
            this.currentSession = session;
            this.lastAuthorization = Date.now();
        }
        if (!session) throw new LiveShareError('ENDED', '共享已结束。');
        const role = authorizeRelay(session, this.peer.uid, this.peer.tabId, payload.pageId, payload.kind);
        validateRelayData(role, payload.kind, payload.data, payload.pageId);
        if (role === 'teacher' && payload.kind === 'editor' && payload.data.type === 'edit:update' && !payload.data.document
            && (this.editorScope !== `${session._id}:${session.pageId}` || !this.versionedEditors.has(payload.data.editorId))) {
            throw new LiveShareError('EDITOR_NOT_READY', '请等待学员编辑器同步。如仍为只读，请学员刷新页面。');
        }
        if (this.disposed || share.transportRetired(session._id)) return;
        emitLiveShare({ uid: role === 'teacher' ? session.studentUid : session.teacherUid,
            tabId: role === 'teacher' ? session.studentTabId : session.teacherTabId, message: {
            type: 'relay', sessionId: session._id, pageId: session.pageId, kind: payload.kind, data: payload.data,
        } });
    }

    private async authorizeBroadcast(sessionId: string) {
        if (share.transportRetired(sessionId)) throw new LiveShareError('STALE_SESSION', '共享方向已切换。');
        let room = this.currentBroadcast?._id === sessionId ? this.currentBroadcast : null;
        if (!room || Date.now() - this.lastBroadcastAuthorization > 3000) {
            room = await broadcast.rooms.findOne({ _id: sessionId, active: true });
            if (!room || +room.expiresAt <= Date.now() || !broadcast.role(room, this.peer) || !await share.currentTransport(room)) {
                throw new LiveShareError('ENDED', '分享已结束。');
            }
            const teacher = await share.livePresence(room.teacherUid, room.teacherTabId);
            if (!teacher || (room.mode === 'desktop' ? broadcast.role(room, teacher) !== 'teacher'
                : !teacher.visible || !teacher.url || teacher.pageId !== room.pageId)) {
                throw new LiveShareError('PAUSED', '老师正在切换页面，稍后自动恢复。');
            }
            if (teacher.serverId !== this.peer.serverId || teacher.workspaceId !== room.workspaceId
                || this.peer.workspaceId !== room.workspaceId) throw new LiveShareError('FORBIDDEN', '分享范围已改变。');
            const scope = await share.teacherScope(room.teacherUid, teacher.domainId);
            if (scope.workspaceId !== room.workspaceId) throw new LiveShareError('FORBIDDEN', '分享范围已改变。');
            if (broadcast.role(room, this.peer) === 'student') {
                const viewer = room.viewers.find((v) => v.uid === this.peer.uid);
                await share.authorizePair(room.teacherUid, this.peer.uid, viewer.domainId);
            }
            this.currentBroadcast = room; this.lastBroadcastAuthorization = Date.now();
        }
        if (!room || +room.expiresAt <= Date.now() || !broadcast.role(room, this.peer)) throw new LiveShareError('ENDED', '分享已结束。');
        return room;
    }

    private async desktopTicket(sessionId: string) {
        // Never publish cloud credentials on the shared event bus. Issue for the authenticated socket itself.
        this.lastBroadcastAuthorization = 0;
        await this.checkLogin();
        const room = await this.authorizeBroadcast(sessionId);
        const owner = await share.livePresence(this.peer.uid, this.peer.tabId);
        if (room.mode !== 'desktop' || !room.trtcSdkAppId || room.viewers.length !== 1
            || owner?.connectionId !== this.connectionId || !broadcast.role(room, owner)) {
            throw new LiveShareError('FORBIDDEN', '桌面分享已结束或连接已经更换。');
        }
        const viewer = room.viewers[0];
        await share.authorizePair(room.teacherUid, viewer.uid, viewer.domainId);
        const config = readLessonMediaConfig(undefined, undefined, room.trtcSdkAppId);
        if (config.provider !== 'trtc') throw new LiveShareError('UNAVAILABLE', '桌面分享暂时不可用。');
        const ticket = createDesktopTrtcTicket(config, { ...room, studentUid: viewer.uid }, this.peer.uid);
        this.desktopTicketExpiry = ticket.expiresAt;
        return ticket;
    }

    private async processBroadcast(payload: any) {
        if (payload.type === 'broadcast:start') {
            if (!this.canTeach) throw new LiveShareError('FORBIDDEN', '只有老师可以发起分享。');
            let appId: number;
            if (payload.mode === 'desktop') {
                const config = readLessonMediaConfig();
                if (!this.peer.desktop || config.provider !== 'trtc') throw new LiveShareError('UNAVAILABLE', '桌面分享暂时不可用，请刷新页面后重试。');
                appId = config.sdkAppId;
            }
            this.currentBroadcast = await broadcast.start(this.peer, payload.studentUids, emitLiveShare, Date.now(), appId, payload.requestId,
                appId ? broadcast.desktopLoginHash(String(this.session._id)) : undefined);
            this.lastBroadcastAuthorization = 0;
            return;
        }
        if (payload.type === 'broadcast:stop') {
            const room = await broadcast.rooms.findOne({ _id: payload.sessionId });
            const role = room && broadcast.role(room, this.peer);
            if (!role || (room.mode !== 'desktop' && role !== 'teacher')) throw new LiveShareError('FORBIDDEN', '你不能结束这次分享。');
            if (room.active) await broadcast.end(room, role === 'teacher' ? '老师已结束分享。' : '学员已结束观看。', emitLiveShare);
            else this.send({ type: 'broadcast:ended', sessionId: room._id, ...await share.connectionDeparture(room), reason: '分享已结束。' });
            return;
        }
        if (payload.type === 'broadcast:desktop-ticket') {
            const trtc = await this.desktopTicket(payload.sessionId);
            if (!this.disposed) this.send({ type: 'broadcast:desktop-ticket', sessionId: payload.sessionId, trtc });
            return;
        }
        if (payload.type === 'broadcast:relay' && share.transportRetired(payload.sessionId)) return;
        const room = await this.authorizeBroadcast(payload.sessionId);
        if (room.mode === 'desktop') throw new LiveShareError('INVALID_BROADCAST', '这次分享仅传输老师的桌面。');
        if (payload.type === 'broadcast:viewer-pen') {
            if (!this.canTeach || broadcast.role(room, this.peer) !== 'teacher') throw new LiveShareError('FORBIDDEN', '只有分享的老师可以设置学员画笔。');
            await broadcast.toggleViewerPen(room, payload.viewerPenVersion, emitLiveShare);
            return;
        }
        if (payload.pageId !== room.pageId) throw new LiveShareError('STALE_PAGE', '老师已切换页面，正在重新同步。');
        if (payload.type === 'broadcast:sync') {
            await broadcast.requestSnapshot(room, emitLiveShare);
            return;
        }
        const isTeacher = broadcast.role(room, this.peer) === 'teacher';
        if (isTeacher && (this.peer.pageId !== room.pageId || !this.peer.visible || !this.peer.url)) {
            throw new LiveShareError('STALE_PAGE', '请在当前分享的教学页面继续操作。');
        }
        validateBroadcastRelay(isTeacher, payload.kind, payload.data, room.pageId);
        if (!isTeacher) {
            // A learner may be connected to a different worker. Never authorize ink from the room cache.
            const permission = await broadcast.rooms.findOne({ _id: room._id, active: true, pageId: room.pageId },
                { projection: { viewerPenVersion: 1 } });
            const version = permission?.viewerPenVersion || 0;
            if (!permission || version % 2 || version !== (payload.viewerPenVersion ?? 0)) return;
        }
        const message = { type: 'broadcast:relay', sessionId: room._id, pageId: room.pageId, kind: payload.kind,
            data: payload.kind === 'drawing' ? broadcastDrawing(this.peer.uid, payload.data) : payload.data,
            ...(!isTeacher && { viewerPenVersion: payload.viewerPenVersion || 0 }),
            senderUid: this.peer.uid, senderName: isTeacher ? room.teacherName : room.viewers.find((v) => v.uid === this.peer.uid)?.name };
        // A full DOM snapshot can span many chunks. Fan out after IPC delivery,
        // not before: sending each chunk 30 times exhausts the shared IPC budget
        // and leaves later learners with incomplete snapshots.
        if (share.transportRetired(room._id)) return;
        const recipients = room.viewers.filter((viewer) => viewer.uid !== this.peer.uid)
            .map(({ uid, tabId }) => ({ uid, tabId }));
        if (!isTeacher) recipients.unshift({ uid: room.teacherUid, tabId: room.teacherTabId });
        if (recipients.length) emitLiveShare({ uid: 0, tabId: '', recipients, message });
    }

    private async checkBroadcast(announce = false) {
        if (this.checkingBroadcast || (!this.currentBroadcast && !announce && Date.now() - this.lastBroadcastDiscovery < 10000)) return;
        this.checkingBroadcast = true;
        try {
            this.lastBroadcastDiscovery = Date.now();
            const previous = this.currentBroadcast;
            const stored = previous ? await broadcast.rooms.findOne({ _id: previous._id, active: true })
                : await broadcast.roomFor(this.peer);
            if (this.disposed || previous !== this.currentBroadcast) return;
            if (!stored || !broadcast.role(stored, this.peer)) {
                if (this.currentBroadcast) this.send({ type: 'broadcast:ended', sessionId: this.currentBroadcast._id,
                    ...await share.connectionDeparture(this.currentBroadcast), reason: '分享已结束。' });
                this.currentBroadcast = null; return;
            }
            if (+stored.expiresAt <= Date.now()) { await broadcast.end(stored, '分享连接已超时。', emitLiveShare); this.currentBroadcast = null; return; }
            this.currentBroadcast = stored;
            const refreshed = broadcast.role(stored, this.peer) === 'teacher' ? await broadcast.refresh(stored, emitLiveShare) : stored;
            const teacher = refreshed && await share.livePresence(refreshed.teacherUid, refreshed.teacherTabId);
            if (!refreshed || !teacher || (stored.mode !== 'desktop' && (!teacher.visible || !teacher.url))) {
                if (!this.broadcastPaused) this.send({ type: 'broadcast:paused', sessionId: stored._id, reason: '老师正在切换页面或暂时离线，等待重新连接。' });
                this.broadcastPaused = true; return;
            }
            this.lastBroadcastAuthorization = 0;
            await this.authorizeBroadcast(refreshed._id);
            if (refreshed.mode === 'desktop' && !announce && !this.broadcastPaused && this.desktopTicketExpiry
                && this.desktopTicketExpiry <= Date.now() + 120_000) {
                await this.processBroadcast({ type: 'broadcast:desktop-ticket', sessionId: refreshed._id });
            }
            if (announce || this.broadcastPaused || (refreshed.mode === 'desktop' && !this.desktopTicketExpiry) || stored.pageId !== refreshed.pageId
                || stored.viewers.length !== refreshed.viewers.length) await broadcast.notify(refreshed, emitLiveShare);
            if (previous && refreshed.mode !== 'desktop' && previous.viewerPenVersion !== refreshed.viewerPenVersion) {
                this.send({ type: 'broadcast:viewer-pen', sessionId: refreshed._id, viewerPenVersion: refreshed.viewerPenVersion || 0 });
            }
            this.currentBroadcast = refreshed; this.broadcastPaused = false;
        } catch (error) { this.report(error, true); }
        finally { this.checkingBroadcast = false; }
    }

    private async checkSession(announce = false): Promise<void> {
        if (!this.peer || this.disposed) return;
        if (this.sessionCheck) {
            // A page acknowledgement must publish the new binding even when a
            // periodic check was already reading the previous page.
            if (!announce) return;
            await this.sessionCheck;
            return this.checkSession(true);
        }
        this.sessionCheck = this.refreshConnection(announce);
        try { await this.sessionCheck; } finally { this.sessionCheck = undefined; }
    }

    private async refreshConnection(announce: boolean) {
        await this.checkLogin();
        // Hidden browser tabs can throttle their 20s timer beyond the presence lease.
        // Ask the still-connected teaching tab for a pulse; only its reply renews it.
        const now = Date.now();
        if (this.canTeach && (this.currentBroadcast || this.currentSession)
            && +this.peer.expiresAt - now < 15_000 && now - this.lastPresenceCheck > 10_000) {
            this.lastPresenceCheck = now;
            this.send({ type: 'presence-check' });
        }
        await this.checkBroadcast(announce);
        if (!this.currentSession && !announce && Date.now() - this.lastDiscovery < 30000) return;
        this.lastDiscovery = Date.now();
        const previous = this.currentSession;
        const stored = previous ? await share.sessions.findOne({ _id: previous._id, active: true }) : await share.sessionFor(this.peer);
        if (this.currentSession !== previous || this.disposed) return;
        if (!stored) {
            if (this.currentSession) this.send({ type: 'ended', sessionId: this.currentSession._id,
                ...await share.connectionDeparture(this.currentSession), reason: '共享已结束。' });
            this.currentSession = null;
            return;
        }
        if (!sessionRole(stored, this.peer.uid, this.peer.tabId)) { this.currentSession = null; return; }
        if (+stored.expiresAt <= Date.now()) {
            const reason = '共享连接已超时，请重新选择学员。';
            if (!await share.endSession(stored, reason, emitLiveShare) && this.currentSession?._id === stored._id) {
                // The occupancy lease can already have been removed by Mongo's TTL index.
                this.currentSession = null;
                this.send({ type: 'ended', sessionId: stored._id, ...await share.connectionDeparture(stored), reason });
            }
            return;
        }
        this.currentSession = stored;
        const refreshed = await share.refreshSession(stored, emitLiveShare);
        if (this.currentSession !== stored || this.disposed) return;
        this.lastAuthorization = refreshed ? Date.now() : 0;
        if (!refreshed) {
            if (!this.paused) this.send({ type: 'paused', sessionId: stored._id, reason: '对方正在切换页面或暂时离线，等待重新连接。' });
            this.paused = true;
            return;
        }
        // A concurrent relay can refresh the database page binding before the
        // periodic check runs. Compare against the page actually sent to this tab.
        if (announce || this.paused || this.announcedAssist !== `${refreshed._id}:${refreshed.pageId}`) {
            share.notifySession(refreshed, emitLiveShare);
        }
        this.paused = false;
        this.currentSession = refreshed;
    }

    @subscribe('live-share/event')
    async onShareEvent(event: share.ShareEvent) {
        if (this.disposed || !this.peer) return;
        const addressed = event.recipients
            ? event.recipients.some((recipient) => recipient.uid === this.peer.uid && recipient.tabId === this.peer.tabId)
            : event.uid === this.peer.uid && event.tabId === this.peer.tabId;
        if (!addressed) return;
        if (event.message.type === 'board:preview' && (event.message.boardSource === this.boardSource
            || this.outgoingBytes > 64 * 1024 || this.conn.bufferedAmount > 128 * 1024)) return;
        if (!['relay', 'broadcast:relay'].includes(event.message.type) && !isBoardRealtime(event.message)) this.revokeBoardLease();
        if (event.message.type === 'board:permissions' && !event.message.studentCanEdit && !this.canTeach) this.clearDraftPreviews();
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (this.outgoingBytes + bytes > 2 * 1024 * 1024) { this.close(1013, 'Shared view needs resynchronization'); return; }
        this.outgoingBytes += bytes;
        this.outgoing = this.outgoing.then(() => this.deliver(event)).catch((error) => this.report(error, event.message.type?.startsWith('broadcast:')))
            .finally(() => { this.outgoingBytes -= bytes; });
        await this.outgoing;
    }

    private async deliver(event: share.ShareEvent) {
        if (this.disposed) return;
        if (event.message.type === 'peer-connected') {
            if (event.message.connectionId !== this.connectionId) {
                const current = await share.livePresence(this.peer.uid, this.peer.tabId);
                if (current && current.connectionId !== this.connectionId) this.close(4002, 'Tab identity in use');
            }
            return;
        }
        if (this.conn.bufferedAmount > 2 * 1024 * 1024) {
            this.close(1013, 'Shared view is too far behind');
            return;
        }
        if (boardEvents.has(event.message.type)) {
            const realtime = isBoardRealtime(event.message);
            if (share.transportRetired(event.message.sessionId)) return;
            if (realtime && this.previewSession === event.message.sessionId && Date.now() < this.previewAuthorizedUntil) {
                this.send(event.message); return;
            }
            // A followed tab, retired direction, or removed viewer must also lose the event stream.
            const current = await share.livePresence(this.peer.uid, this.peer.tabId);
            if (current?.connectionId !== this.connectionId) return;
            try { await this.boardRoom(event.message.sessionId); } catch { return; }
            if (!this.disposed) {
                this.previewSession = event.message.sessionId;
                this.previewAuthorizedUntil = Date.now() + 500;
                this.send(event.message);
            }
            return;
        }
        // Presence and mode notifications revoke a short-lived pencil-preview authorization.
        if (!['relay', 'broadcast:relay'].includes(event.message.type)) this.previewAuthorizedUntil = 0;
        if (event.message.type.startsWith('broadcast:')) {
            const message = event.message;
            if (message.type !== 'broadcast:ended' && share.transportRetired(message.sessionId)) return;
            if (message.type === 'broadcast:ended') {
                if (message.followed) {
                    const current = await broadcast.rooms.findOne({ _id: message.sessionId, active: true });
                    if (current && broadcast.role(current, this.peer)) return;
                }
                if (message.switched) share.retireTransport(message.sessionId);
                if (this.currentBroadcast?._id === message.sessionId) { this.currentBroadcast = null; this.desktopTicketExpiry = 0; }
                this.lastBroadcastAuthorization = 0; this.lastBroadcastDiscovery = 0;
            } else if (['broadcast:desktop-started', 'broadcast:desktop-view'].includes(message.type)) {
                const trtc = await this.desktopTicket(message.sessionId);
                if (!this.disposed) this.send({ ...message, trtc });
                return;
            } else if (message.type === 'broadcast:paused') {
                const room = await broadcast.rooms.findOne({ _id: message.sessionId, active: true });
                if (!room || !broadcast.role(room, this.peer)) return;
                this.broadcastPaused = true; this.lastBroadcastAuthorization = 0;
            } else {
                if (['broadcast:started', 'broadcast:view', 'broadcast:resync', 'broadcast:viewer-pen'].includes(message.type)) this.lastBroadcastAuthorization = 0;
                const room = await this.authorizeBroadcast(message.sessionId);
                if (message.pageId && room.pageId !== message.pageId) return;
                if (['broadcast:started', 'broadcast:view', 'broadcast:viewer-pen'].includes(message.type)) {
                    this.send({ ...message, viewerPenVersion: room.viewerPenVersion || 0 }); return;
                }
                if (message.type === 'broadcast:relay' && message.kind === 'drawing' && message.senderUid !== room.teacherUid
                    && ((room.viewerPenVersion || 0) % 2 || (message.viewerPenVersion || 0) !== (room.viewerPenVersion || 0))) return;
            }
            this.send(message); return;
        }
        if (['ended', 'paused'].includes(event.message.type)) {
            if (event.message.followed) {
                const current = await share.sessions.findOne({ _id: event.message.sessionId, active: true });
                if (current && sessionRole(current, this.peer.uid, this.peer.tabId)) return;
            }
            if (event.message.switched) share.retireTransport(event.message.sessionId);
            if (event.message.type === 'paused') {
                if (this.currentSession?._id !== event.message.sessionId
                    || (event.message.pageId && this.currentSession.pageId !== event.message.pageId)) return;
                this.paused = true;
            } else if (this.currentSession?._id === event.message.sessionId) {
                this.currentSession = null;
                this.paused = false;
            }
            this.lastAuthorization = 0; this.lastDiscovery = 0;
        }
        if (['started', 'share-start'].includes(event.message.type)) {
            const current = await share.sessions.findOne({ _id: event.message.sessionId, active: true });
            if (!current || current.pageId !== event.message.pageId || current.studentTabId !== event.message.tabId
                || !sessionRole(current, this.peer.uid, this.peer.tabId) || !await share.currentTransport(current)) return;
            this.currentSession = current;
            this.announcedAssist = `${current._id}:${current.pageId}`;
            this.paused = false;
            this.lastAuthorization = 0;
        }
        if (event.message.type === 'observe:sync') return; // A retiring worker may still have queued this event.
        if (event.message.type === 'relay') {
            if (this.paused || !this.currentSession || this.currentSession._id !== event.message.sessionId
                || this.currentSession.pageId !== event.message.pageId) return;
            const { data, kind } = event.message;
            if (this.canTeach && kind === 'editor' && !data.document) {
                const scope = `${event.message.sessionId}:${event.message.pageId}`;
                if (scope !== this.editorScope) { this.editorScope = scope; this.versionedEditors.clear(); }
                if (data.type === 'edit:init') {
                    if (Number.isSafeInteger(data.studentVersion) && this.versionedEditors.size < 256) this.versionedEditors.add(data.editorId);
                    else if (data.studentVersion === undefined) this.versionedEditors.delete(data.editorId);
                } else if (data.type === 'edit:remove') this.versionedEditors.delete(data.editorId);
                if (['edit:init', 'edit:layout'].includes(data.type) && !this.versionedEditors.has(data.editorId)) {
                    this.send({ ...event.message, data: { ...data, readOnly: true } });
                    return;
                }
            }
        }
        this.send(event.message);
    }

    @subscribe('user/delcache')
    onUserPermissionsChanged() {
        this.revokeBoardLease(); this.previewAuthorizedUntil = 0;
        this.lastAuthorization = 0; this.lastBroadcastAuthorization = 0;
    }

    @subscribe('domain/delete-cache')
    onDomainPermissionsChanged() { this.onUserPermissionsChanged(); }

    async cleanup() {
        this.disposed = true;
        this.clearDraftPreviews();
        if (this.peer) {
            if (!await share.disconnectPresence(this.peer)) return;
            const room = await broadcast.roomFor(this.peer);
            if (room && broadcast.role(room, this.peer) === 'teacher') {
                for (const viewer of room.viewers) emitLiveShare({ uid: viewer.uid, tabId: viewer.tabId, message: {
                    type: 'broadcast:paused', sessionId: room._id, reason: '老师正在切换页面，稍后自动恢复。',
                } });
            }
            const session = await share.sessionFor(this.peer);
            if (session) {
                const teacher = session.teacherUid === this.peer.uid;
                emitLiveShare({ uid: teacher ? session.studentUid : session.teacherUid,
                    tabId: teacher ? session.studentTabId : session.teacherTabId,
                    message: { type: 'paused', sessionId: session._id, pageId: session.pageId, reason: '对方正在切换页面或暂时离线，等待重新连接。' } });
            }
        }
    }
}

/** An iPad can land in a different managed domain than the computer. Its identity,
 * not the landing domain (or the client-supplied device type), owns the board. */
async function canUseBoardCompanion(handler: Handler | ConnectionHandler) {
    const uid = handler.user._id;
    if (uid <= 1 || handler.session.sudoUid || !handler.user.hasPriv(PRIV.PRIV_USER_PROFILE)) return false;
    if (workspace.isPlatformAdmin(uid) || workspace.isLegacyOwner(uid) || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (workspace.isEnabled()) {
        const spaces = await workspace.collMember.distinct('workspaceId', {
            uid, status: 'active', role: { $in: ['owner', 'admin', 'teacher'] },
        });
        if (spaces.length && await workspace.coll.findOne({ _id: { $in: spaces }, status: 'active' }, { projection: { _id: 1 } })) return true;
    }
    // Older installations can grant teaching privileges through a custom domain role.
    const roles = await domain.collUser.find({ uid, join: true, blockedByStudentManagement: { $ne: true },
        role: { $exists: true, $nin: ['default', 'guest', ''] } }, { projection: { domainId: 1 } }).toArray();
    for (const role of roles) {
        // eslint-disable-next-line no-await-in-loop
        try { await share.teacherScope(uid, role.domainId); return true; } catch { /* Try the next assigned role. */ }
    }
    return false;
}

/** A companion never registers classroom presence, follows tabs, or acquires media. */
export class BoardCompanionConnectionHandler extends BoardConnection {
    protected readonly presenter: BoardPresenter = 'companion';
    private joined = '';
    private presentation: { connectionId: string; id: string } | null = null;
    private announced = '';
    private refreshing = false;
    private roomCache: BoardRoom;
    private desktopPresentationId: string | null = null;
    private checkedAt = 0;
    private outgoingBytes = 0;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        checkShareOrigin(this.request.headers.origin, this.request.host);
        await this.limitRate('board_companion_connect', 60, 60);
        if (!await canUseBoardCompanion(this)) throw new LiveShareError('FORBIDDEN', '此入口仅供老师使用。');
        await this.refresh(true, true);
        this.ctx.interval(() => {
            if (this.refreshing || this.disposed) return;
            this.refreshing = true;
            this.queue = this.queue.then(() => this.refresh(false, !this.joined)).catch(error => this.handleRefreshError(error))
                .finally(() => { this.refreshing = false; });
        }, 4000);
    }

    private handleRefreshError(error: unknown) {
        if (!(error instanceof LiveShareError && error.code === 'STALE_SESSION')) this.stopUnavailable();
    }

    private stopUnavailable() {
        if (!this.disposed) this.close(1013, 'Board connection interrupted');
    }

    protected validateMessage(payload: any) {
        if (payload?.type === 'companion:join' && shareId(payload.connectionId) && Object.keys(payload).length === 2) return;
        if (payload?.type === 'companion:leave' && Object.keys(payload).length === 1) return;
        if (isBoardRealtime(payload)) { validateBoardRealtime(payload); return; }
        validateBoardMessage(payload);
    }

    private async lookup(retrySwitch = true): Promise<BoardRoom | null> {
        if (!await loginAllows(this, PERM.PERM_EDIT_DOMAIN)) {
            this.joined = ''; this.roomCache = null; this.close(4003, 'Login revoked');
            throw new LiveShareError('FORBIDDEN', '请重新登录后进入演示板。');
        }
        const teacherUid = this.user._id;
        const now = new Date();
        const slot = await share.occupancy.findOne({ _id: teacherUid, closed: { $ne: true }, expiresAt: { $gt: now } });
        if (!slot) return null;
        const filter = { _id: slot.transportId || slot.roomId, teacherUid, active: true, expiresAt: { $gt: now } };
        const room = slot.kind === 'assist' ? await share.sessions.findOne(filter) : await broadcast.rooms.findOne(filter);
        if (!room || share.transportRetired(room._id)) {
            // A mode switch atomically moves the slot before retiring the old transport.
            if (retrySwitch) return this.lookup(false);
            // A live occupancy for the same board is still the authority. An unresolved
            // transport must not clear consent or permit any edits to the previous one.
            if (slot.roomId === this.joined || (this.roomCache && slot.roomId === share.connectionKey(this.roomCache))) {
                throw new LiveShareError('STALE_SESSION', '正在切换演示板连接。');
            }
            return null;
        }
        if ((room.mode && room.mode !== 'assist') || share.connectionKey(room) !== slot.roomId) return null;
        try {
            const teacher = 'viewers' in room ? await share.teacherScope(teacherUid, room.domainId)
                : (await share.authorizePair(teacherUid, room.studentUid, room.domainId)).teacher;
            if (teacher.workspaceId !== room.workspaceId) return null;
        } catch (error) { if (error instanceof LiveShareError) return null; throw error; }
        return room;
    }

    private async refresh(announce: boolean, checkPresentation = false) {
        const room = await this.lookup();
        if (this.disposed) return;
        if (room?._id !== this.roomCache?._id) this.revokeBoardLease();
        if (!room) this.desktopPresentationId = null;
        else if (checkPresentation || !this.roomCache || share.connectionKey(this.roomCache) !== share.connectionKey(room)) {
            this.desktopPresentationId = await desktopBoardPresentation(share.connectionKey(room));
            if (this.disposed) return;
        }
        this.roomCache = room;
        this.checkedAt = Date.now();
        // Short transport changes retain consent only for the same logical board.
        if (room && this.joined !== share.connectionKey(room)) this.joined = '';
        if (!room) this.joined = '';
        this.announce(announce);
    }

    private announce(force: boolean) {
        const room = this.roomCache;
        const state = { type: 'companion:status', room: room ? { sessionId: room._id, connectionId: share.connectionKey(room),
            desktopPresentationId: this.desktopPresentationId } : null,
            joined: !!this.joined };
        const key = JSON.stringify(state);
        if (force || key !== this.announced) { this.announced = key; this.send(state); }
    }

    protected async boardRoom(sessionId: string) {
        if (!this.joined) throw new LiveShareError('FORBIDDEN', '请先进入当前演示板。');
        const previousStatus = this.announced;
        await this.refresh(false);
        const room = this.roomCache;
        if (!room || room._id !== sessionId || share.connectionKey(room) !== this.joined) {
            if (!this.disposed && this.announced === previousStatus) this.announce(true);
            throw new LiveShareError('STALE_SESSION', '当前演示板已改变，请重新连接。');
        }
        return room;
    }

    protected async processMessage(payload: any) {
        if (payload.type === 'companion:leave') {
            this.clearDraftPreviews(); this.revokeBoardLease();
            const owned = this.presentation;
            if (owned && owned.connectionId === this.joined) {
                await this.refresh(false);
                if (this.roomCache && this.joined === owned.connectionId) {
                    await this.processBoard({ type: 'board:presentation', sessionId: this.roomCache._id, open: false, presentationId: owned.id });
                }
            }
            this.presentation = null; this.joined = ''; this.announce(true); return;
        }
        if (payload.type === 'companion:join') {
            this.revokeBoardLease();
            await this.refresh(false, true);
            if (this.disposed || !this.roomCache || share.connectionKey(this.roomCache) !== payload.connectionId) {
                this.announce(true); return;
            }
            this.joined = payload.connectionId; this.announce(true); return;
        }
        if (isBoardRealtime(payload)) { await this.processBoardRealtime(payload); return; }
        await this.processBoard(payload);
        if (payload.type === 'board:presentation') {
            if (payload.open) this.presentation = { connectionId: this.joined, id: payload.presentationId };
            else if (this.presentation?.id === payload.presentationId) this.presentation = null;
        }
    }

    @subscribe('live-share/event')
    async onBoardEvent({ uid, message }: share.ShareEvent) {
        if (this.disposed || uid !== this.user._id) return;
        if (message.type === 'board:preview' && message.boardSource === this.boardSource) return;
        const starts = ['started', 'broadcast:started'].includes(message.type) && message.sessionId !== this.roomCache?._id;
        const ends = message.type === 'connection:ended' && this.roomCache && message.connectionId === share.connectionKey(this.roomCache);
        const presentation = message.type === 'board:presentation';
        if (starts || ends || (presentation && !this.joined)) {
            this.revokeBoardLease();
            // An idle tablet may discover its teacher's desktop presentation, but board content still requires a join.
            this.queue = this.queue.then(() => this.refresh(false, true)).catch(error => this.handleRefreshError(error));
            await this.queue;
            return;
        }
        if (!this.joined || this.joined !== message.connectionId || !boardEvents.has(message.type)) return;
        if (message.type === 'board:preview' && (this.outgoingBytes > 64 * 1024 || this.conn.bufferedAmount > 128 * 1024)) return;
        if (message.type === 'board:permissions') this.revokeBoardLease();
        const bytes = Buffer.byteLength(JSON.stringify(message));
        if (this.outgoingBytes + bytes > 2 * 1024 * 1024) { this.stopUnavailable(); return; }
        this.outgoingBytes += bytes;
        const send = async () => {
            if (this.disposed || this.joined !== message.connectionId) return;
            if (!isBoardRealtime(message) || Date.now() - this.checkedAt >= 500
                || this.roomCache?._id !== message.sessionId) await this.refresh(false, presentation);
            if (this.disposed || this.joined !== message.connectionId || this.roomCache?._id !== message.sessionId) return;
            if (this.conn.bufferedAmount > 2 * 1024 * 1024) { this.stopUnavailable(); return; }
            this.send(message);
        };
        this.queue = this.queue.then(send).catch(error => this.handleRefreshError(error)).finally(() => { this.outgoingBytes -= bytes; });
        await this.queue;
    }

    async cleanup() {
        this.disposed = true; this.clearDraftPreviews();
        this.joined = ''; this.roomCache = null;
    }
}

export class DesktopPageExitHandler extends Handler {
    async post() {
        this.response.type = 'application/json';
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        checkShareOrigin(this.request.headers.origin, this.request.host);
        const site = this.request.headers['sec-fetch-site'];
        if (site && site !== 'same-origin') throw new LiveShareError('ORIGIN', '请从当前平台结束桌面分享。');
        await this.limitRate('assistant_desktop_exit', 60, 30);
        const uid = this.user._id;
        const login = this.session._id && await token.get(this.session._id, token.TYPE_SESSION);
        if (this.session.sudoUid || !login || login.sudoUid || login.uid !== uid || !(+login.expireAt > Date.now())
            || (BigInt(login.scope ?? PERM.PERM_ALL) & PERM.PERM_EDIT_DOMAIN) !== PERM.PERM_EDIT_DOMAIN) {
            throw new LiveShareError('FORBIDDEN', '当前登录不能结束桌面分享。');
        }
        const body = this.request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body) || !shareId(body.tabId) || !shareId(body.deviceId)
            || Object.keys(body).some(key => !['tabId', 'deviceId', 'sessionId', 'requestId'].includes(key))
            || (Object.hasOwn(body, 'sessionId') === Object.hasOwn(body, 'requestId'))
            || !shareId(body.sessionId ?? body.requestId)) throw new LiveShareError('INVALID_MESSAGE', '桌面分享信息不完整。');
        const scope = await share.teacherScope(uid, this.domain._id);
        await broadcast.leaveDesktopPage(uid, scope.workspaceId, broadcast.desktopLoginHash(String(this.session._id)), body, emitLiveShare);
        this.response.body = { ok: true };
    }

    async onerror(error: any) {
        if (!(error instanceof LiveShareError)) return super.onerror(error);
        this.response.status = error.code === 'INVALID_MESSAGE' ? 400 : 403;
        this.response.type = 'application/json';
        this.response.body = { code: error.code, message: error.message };
    }
}

export async function injectLiveShare(handler: Handler) {
    if (handler.request.method.toUpperCase() !== 'GET' || handler.response.redirect || handler.response.status >= 400 || !handler.response.template
        || handler.user?._id <= 1 || !handler.user?.hasPriv(PRIV.PRIV_USER_PROFILE) || handler.session.sudoUid) return;
    // A shared contest reads and judges in its source domain, but the browser
    // stays in the classroom that admitted the participant. Bind capture to
    // that server-validated classroom, not to the storage domain or a query hint.
    const pageDomain = handler.contestEntryContext?.domain || handler.domain;
    let domainId = pageDomain._id;
    let canTeach = false;
    try { await share.teacherScope(handler.user._id, domainId); canTeach = true; } catch {
        const workspaceDoc = (handler as Handler & { workspaceDoc?: { _id: string } }).workspaceDoc;
        if (workspaceDoc) {
            const domains = await workspace.getDomains(workspaceDoc._id);
            for (const item of domains) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await share.teacherScope(handler.user._id, item._id);
                    canTeach = true; domainId = item._id; break;
                } catch { /* Try the next authorized classroom. */ }
            }
        }
    }
    const tabletLike = /iPad|Macintosh/i.test(handler.request.headers?.['user-agent'] || '');
    if (canTeach || (tabletLike && await canUseBoardCompanion(handler))) {
        handler.UiContext.boardCompanionUrl = handler.url('board_companion_conn', { domainId });
        handler.UiContext.boardCompanionLogin = createHash('sha256').update(`board-invitation:${handler.session._id}`).digest('hex').slice(0, 20);
    }
    let pageGrant: string;
    if (!canTeach) {
        const path = `${handler.request.originalPath}${handler.context.request.querystring ? `?${handler.context.request.querystring}` : ''}`;
        const page = sharePage(path);
        if (!page) return;
        try {
            await share.studentScope(handler.user._id, domainId);
        } catch {
            // Site-wide pages such as /daily-quiz resolve to the system domain,
            // which is not necessarily one of this learner's joined classrooms.
            // The HTTP page has already passed its own authorization. Bind only
            // unqualified pages to a currently permitted classroom; an explicit
            // /d/... page must never fall back to a different domain.
            if (page.domainId) return;
            const workspaceDoc = (handler as Handler & { workspaceDoc?: { _id: string } }).workspaceDoc;
            const spaces = [...new Set([workspaceDoc?._id, workspace.resolveDomainWorkspaceId(pageDomain),
                ...await workspace.getAssignedWorkspaceIds(handler.user._id)].filter(Boolean))];
            let found = false;
            for (const space of spaces) {
                // eslint-disable-next-line no-await-in-loop
                for (const item of await workspace.getDomains(space)) {
                    try {
                        // eslint-disable-next-line no-await-in-loop
                        await share.studentScope(handler.user._id, item._id);
                        domainId = item._id; found = true; break;
                    } catch { /* Only an actually joined, active classroom may provide the grant. */ }
                }
                if (found) break;
            }
            if (!found) return;
        }
        try { pageGrant = await share.issuePageGrant(handler.user._id, domainId, path); } catch { return; }
    } else {
        const path = `${handler.request.originalPath}${handler.context.request.querystring ? `?${handler.context.request.querystring}` : ''}`;
        // Teachers may still assist from a private page, but cannot broadcast it
        // without the same rendered-GET, exact-path grant used by learners.
        try { pageGrant = await share.issuePageGrant(handler.user._id, domainId, path); } catch { /* Assistance remains available. */ }
    }
    handler.UiContext.liveShare = {
        enabled: true, uid: handler.user._id, canTeach, pageGrant, domainId, boardCompanionUrl: handler.UiContext.boardCompanionUrl, socketUrl: handler.url('live_share_conn', { domainId }),
    };
}

export function apply(ctx: Context) {
    ctx.Route('assistant_desktop_stop', '/live-share/desktop-stop', DesktopPageExitHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Connection('board_companion_conn', '/live-share/board-companion', BoardCompanionConnectionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Connection('live_share_conn', '/live-share/conn', LiveShareConnectionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.on('handler/after', injectLiveShare);
}
