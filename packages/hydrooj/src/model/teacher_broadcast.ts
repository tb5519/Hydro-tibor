import { createHash } from 'node:crypto';
import { clearTimeout, setTimeout } from 'timers';
import { setTimeout as delay } from 'node:timers/promises';
import { LIVE_SHARE_RECONNECT_MS, LiveShareError, ShareConnection } from '../lib/live_share';
import { BROADCAST_MAX_STUDENTS } from '../lib/teacher_broadcast';
import db from '../service/db';
import * as share from './live_share';

export interface BroadcastViewer { uid: number; tabId: string; deviceId: string; domainId: string; name: string }
export interface BroadcastRoom extends ShareConnection {
    _id: string; teacherUid: number; teacherTabId: string; teacherDeviceId: string; teacherName: string;
    workspaceId: string; domainId: string; pageId: string; viewers: BroadcastViewer[]; studentUids: number[];
    mode?: 'desktop'; requestId?: string; trtcSdkAppId?: number; teacherLoginHash?: string; starting?: boolean;
    active: boolean; revision: number; lastSnapshotAt?: Date; createdAt: Date; expiresAt: Date;
}
declare module '../service/db' { interface Collections { 'live.broadcast.room': BroadcastRoom } }
export const rooms = db.collection('live.broadcast.room');
type Emit = (event: share.ShareEvent) => void;
const pendingSnapshots = new Map<string, ReturnType<typeof setTimeout>>();

export function role(room: BroadcastRoom, peer: share.SharePresence) {
    if (room.mode === 'desktop' && !peer.desktop) return null;
    if (room.teacherUid === peer.uid && room.teacherTabId === peer.tabId
        && (room.mode !== 'desktop' || room.teacherDeviceId === peer.deviceId)) return 'teacher';
    return room.viewers.some((v) => v.uid === peer.uid && v.tabId === peer.tabId
        && (room.mode !== 'desktop' || v.deviceId === peer.deviceId)) ? 'student' : null;
}
export async function roomFor(peer: share.SharePresence, now = Date.now()) {
    const room = await rooms.findOne({ active: true, expiresAt: { $gt: new Date(now) }, $or: [
        { teacherUid: peer.uid, teacherTabId: peer.tabId }, { viewers: { $elemMatch: { uid: peer.uid, tabId: peer.tabId } } },
    ] });
    return room && role(room, peer) && await share.currentTransport(room) ? room : null;
}
export async function notify(room: BroadcastRoom, emit: Emit, now = Date.now()) {
    const online = await share.presence.find({ uid: { $in: room.studentUids }, connected: true,
        expiresAt: { $gt: new Date(now) } }).project({ uid: 1, tabId: 1 }).toArray();
    const desktop = room.mode === 'desktop';
    const info = { sessionId: room._id, ...share.connectionInfo(room), teacherUid: room.teacherUid, teacherName: room.teacherName,
        ...(desktop ? { mode: 'desktop' } : { viewerPenVersion: room.viewerPenVersion || 0 }), ...(room.requestId && { requestId: room.requestId }),
        pageId: room.pageId, studentUids: room.studentUids, viewers: room.viewers.map((v) => ({
            uid: v.uid, name: v.name, online: online.some((p) => p.uid === v.uid && p.tabId === v.tabId),
        })) };
    emit({ uid: room.teacherUid, tabId: room.teacherTabId, message: { type: desktop ? 'broadcast:desktop-started' : 'broadcast:started', ...info } });
    for (const viewer of room.viewers) emit({ uid: viewer.uid, tabId: viewer.tabId, message: { type: desktop ? 'broadcast:desktop-view' : 'broadcast:view', ...info } });
    if (!desktop) emit({ uid: room.teacherUid, tabId: room.teacherTabId, message: { type: 'broadcast:resync', sessionId: room._id, pageId: room.pageId } });
}
/** Toggle only the version the teacher actually saw. Duplicate clicks and retries are idempotent. */
export async function toggleViewerPen(room: BroadcastRoom, version: number, emit: Emit) {
    const filter = { _id: room._id, active: true, mode: { $ne: 'desktop' as const }, teacherTabId: room.teacherTabId };
    const updated = await rooms.findOneAndUpdate({ ...filter,
        $or: [{ viewerPenVersion: version }, ...(version === 0 ? [{ viewerPenVersion: { $exists: false } }] : [])],
    }, { $inc: { viewerPenVersion: 1 } }, { returnDocument: 'after' });
    const current = updated || await rooms.findOne(filter);
    if (!current) return;
    const recipients = [{ uid: current.teacherUid, tabId: current.teacherTabId },
        ...current.viewers.map(({ uid, tabId }) => ({ uid, tabId }))];
    emit({ uid: 0, tabId: '', recipients, message: { type: 'broadcast:viewer-pen', sessionId: current._id,
        viewerPenVersion: current.viewerPenVersion || 0 } });
}
export async function end(room: BroadcastRoom, reason: string, emit: Emit) {
    if (!await share.closeConnection(room, room.viewers, emit)) return;
    const result = await rooms.updateOne({ _id: room._id, active: true },
        { $set: { active: false, expiresAt: new Date(Date.now() + LIVE_SHARE_RECONNECT_MS) } });
    if (!result.modifiedCount) return;
    clearTimeout(pendingSnapshots.get(room._id));
    pendingSnapshots.delete(room._id);
    for (const [uid, tabId] of [[room.teacherUid, room.teacherTabId], ...room.viewers.map((v) => [v.uid, v.tabId])] as [number, string][]) {
        emit({ uid, tabId, message: { type: 'broadcast:ended', sessionId: room._id, reason, ...share.connectionInfo(room) } });
    }
}
export async function requestSnapshot(room: BroadcastRoom, emit: Emit, now = Date.now()) {
    if (room.mode === 'desktop' || !await share.currentTransport(room)) return;
    // Thirty reconnecting viewers still cause at most one full-source capture a
    // second, rather than thirty snapshots competing with ordinary updates.
    const requested = await rooms.updateOne({ _id: room._id, active: true, pageId: room.pageId, $or: [
        { lastSnapshotAt: { $exists: false } }, { lastSnapshotAt: { $lte: new Date(now - 1000) } },
    ] }, { $set: { lastSnapshotAt: new Date(now) } });
    if (requested.modifiedCount) {
        emit({ uid: room.teacherUid, tabId: room.teacherTabId,
            message: { type: 'broadcast:resync', sessionId: room._id, pageId: room.pageId } });
    } else if (!pendingSnapshots.has(room._id)) {
        // A late-loading viewer may have missed the first capture. Coalesce its
        // request rather than discard it, and re-read the active page at delivery.
        const timer = setTimeout(async () => {
            pendingSnapshots.delete(room._id);
            try {
                const current = await rooms.findOne({ _id: room._id, active: true, expiresAt: { $gt: new Date() } });
                // Another worker may have used the rate-limit slot meanwhile.
                // Keep this single coalesced retry until a capture can be sent;
                // otherwise late-ready viewers can lose their only request.
                if (current) await requestSnapshot(current, emit);
            } catch { /* Reconnecting clients request another capture. */ }
        }, 1100);
        timer.unref();
        pendingSnapshots.set(room._id, timer);
    }
}
export function desktopLoginHash(sessionId: string) {
    return createHash('sha256').update(sessionId).digest('hex');
}

function desktopSessionId(teacherUid: number, tabId: string, deviceId: string, loginHash: string, requestId: string) {
    return createHash('sha256').update(JSON.stringify(['teacher-desktop', teacherUid, tabId, deviceId, loginHash, requestId])).digest('hex').slice(0, 48);
}

/** Browser exit can reach a different worker before its start WebSocket frame commits. Reserving the
 * same unguessable id as an already-ended room makes either arrival order safe, using the existing TTL. */
export async function leaveDesktopPage(uid: number, workspaceId: string, loginHash: string,
    body: { tabId: string; deviceId: string; sessionId?: string; requestId?: string }, emit: Emit) {
    const id = body.sessionId || desktopSessionId(uid, body.tabId, body.deviceId, loginHash, body.requestId);
    if (body.requestId) {
        const now = Date.now();
        try {
            await rooms.updateOne({ _id: id }, { $setOnInsert: { teacherUid: uid, teacherTabId: body.tabId, teacherDeviceId: body.deviceId,
                mode: 'desktop', teacherLoginHash: loginHash, workspaceId, requestId: body.requestId, active: false,
                createdAt: new Date(now), expiresAt: new Date(now + LIVE_SHARE_RECONNECT_MS) } }, { upsert: true });
        } catch (error) {
            if (error.code !== 11000) throw error; // A simultaneous start reserved the same id.
        }
        // If a start already owns the id but hasn't acquired its participant slots, revoke its activation.
        await rooms.updateOne({ _id: id, starting: true }, { $unset: { starting: '' } });
    }
    const room = await rooms.findOne({ _id: id, active: true, mode: 'desktop', teacherUid: uid, teacherTabId: body.tabId,
        teacherDeviceId: body.deviceId, teacherLoginHash: loginHash, workspaceId });
    if (room) await end(room, '老师已关闭桌面分享页面。', emit);
}

export async function start(teacher: share.SharePresence, uids: number[], emit: Emit, now = Date.now(), desktopAppId?: number, requestId?: string, loginHash?: string) {
    await apply();
    if (!teacher.canTeach || (desktopAppId ? !teacher.desktop : !teacher.url)) throw new LiveShareError('UNSUPPORTED_PAGE', '请在可分享的教学页面开启分享模式。');
    if ((desktopAppId && uids?.length !== 1) || !Array.isArray(uids) || !uids.length || uids.length > BROADCAST_MAX_STUDENTS
        || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 1 || uid === teacher.uid)
        || new Set(uids).size !== uids.length) throw new LiveShareError('INVALID_STUDENT', '请选择 1 至 30 位学员。');
    const scope = await share.teacherScope(teacher.uid, teacher.domainId);
    if (scope.workspaceId !== teacher.workspaceId) throw new LiveShareError('FORBIDDEN', '不能跨工作区分享。');
    const viewers: BroadcastViewer[] = [];
    for (const uid of uids) {
        // eslint-disable-next-line no-await-in-loop
        const student = await share.presence.find({ uid, canTeach: false, connected: true, workspaceId: teacher.workspaceId, ...(desktopAppId && { desktop: true }),
            expiresAt: { $gt: new Date(now) } }).sort(share.preferredTabOrder).limit(1).next();
        if (!student) throw new LiveShareError('OFFLINE', desktopAppId ? '学员暂时离线或需要刷新 OneByOne 页面。' : '所选学员有暂时离线的，请刷新列表后重试。');
        if (student.serverId !== teacher.serverId) throw new LiveShareError('DIFFERENT_SERVER', '当前分享仅支持同一服务实例。');
        // eslint-disable-next-line no-await-in-loop
        const pair = await share.authorizePair(teacher.uid, uid, student.domainId);
        if (pair.teacher.workspaceId !== teacher.workspaceId) throw new LiveShareError('FORBIDDEN', '不能跨工作区分享。');
        viewers.push({ uid, tabId: student.tabId, deviceId: student.deviceId, domainId: student.domainId, name: pair.student.name });
    }
    await rooms.updateMany({ active: true, expiresAt: { $lte: new Date(now) } }, { $set: { active: false } });
    const id = desktopAppId && requestId
        ? desktopSessionId(teacher.uid, teacher.tabId, teacher.deviceId, loginHash, requestId) : share.opaqueShareId();
    const old = await rooms.findOne({ teacherUid: teacher.uid, active: true });
    if (old && old._id !== id) throw new LiveShareError('BUSY', '你已在分享中，请先结束当前分享。');
    // Rooms created before the shared occupancy table was introduced still count.
    if (await share.sessions.findOne({ active: true, expiresAt: { $gt: new Date(now) }, $or: [
        { teacherUid: { $in: [teacher.uid, ...uids] } }, { studentUid: { $in: [teacher.uid, ...uids] } },
    ] })) throw new LiveShareError('BUSY', '老师或学员正在共享中，请先结束当前连接。');
    const room: BroadcastRoom = { _id: id, teacherUid: teacher.uid, teacherTabId: teacher.tabId,
        ...(desktopAppId && { mode: 'desktop', trtcSdkAppId: desktopAppId, teacherLoginHash: loginHash }), ...(requestId && { requestId }),
        teacherDeviceId: teacher.deviceId, teacherName: scope.name, workspaceId: teacher.workspaceId,
        domainId: teacher.domainId, pageId: teacher.pageId, viewers, studentUids: [...uids], active: true, revision: 0,
        createdAt: new Date(now), expiresAt: new Date(now + LIVE_SHARE_RECONNECT_MS) };
    room.connectionId = room._id; room.connectionVersion = 0;
    const reserve = !!(desktopAppId && requestId);
    if (reserve) {
        // Only one worker may acquire or release this request's participant slots. Duplicates follow its result.
        let claimed = false;
        try {
            const result = await rooms.updateOne({ _id: id }, { $setOnInsert: { ...room, active: false, starting: true } }, { upsert: true });
            claimed = !!result.upsertedCount;
        } catch (error) { if (error.code !== 11000) throw error; }
        if (!claimed) {
            for (let attempt = 0; attempt < 40; attempt++) {
                const previous = await rooms.findOne({ _id: id });
                if (!previous || role(previous, teacher) !== 'teacher' || previous.studentUids?.[0] !== uids[0]) break;
                if (previous.active && await share.currentTransport(previous)) {
                    await notify(previous, emit, now);
                    return previous;
                }
                if (!previous.starting) break;
                await delay(50);
            }
            throw new LiveShareError('STALE_SESSION', '上一次桌面分享已结束或正在重连。');
        }
    }
    try {
        await share.claimParticipants('broadcast', room._id, [teacher.uid, ...uids], now);
        await share.bindTransport(room);
        if (reserve) {
            const result = await rooms.updateOne({ _id: id, starting: true }, { $set: { active: true }, $unset: { starting: '' } });
            if (!result.modifiedCount) throw new LiveShareError('STALE_SESSION', '桌面分享页面已关闭。');
        } else await rooms.insertOne(room);
    } catch (error) {
        await share.releaseParticipants(room._id);
        if (reserve) await rooms.updateOne({ _id: id, starting: true }, { $unset: { starting: '' } });
        if (error.code === 11000) throw new LiveShareError('BUSY', '老师或学员已经在分享中。');
        throw error;
    }
    await notify(room, emit, now);
    return room;
}

/** Revalidate membership and source page; only the source extends the room lease. */
export async function refresh(room: BroadcastRoom, emit: Emit, now = Date.now()) {
    if (!await share.currentTransport(room)) return null;
    if (!room.active || +room.expiresAt <= now) { await end(room, '分享连接已结束。', emit); return null; }
    const teacher = await share.livePresence(room.teacherUid, room.teacherTabId, now);
    if (!teacher || !role(room, teacher) || (room.mode !== 'desktop' && (!teacher.visible || !teacher.url))) return null;
    if (room.mode === 'desktop') {
        const viewer = room.viewers[0];
        const selected = viewer && await share.livePresence(viewer.uid, viewer.tabId, now);
        if (!selected || role(room, selected) !== 'student') return null; // Stop renewing if the selected browser leaves.
    }
    try {
        const scope = await share.teacherScope(teacher.uid, teacher.domainId);
        if (scope.workspaceId !== room.workspaceId || teacher.workspaceId !== room.workspaceId) throw new LiveShareError('FORBIDDEN', '老师已离开当前工作区。');
        const viewers: BroadcastViewer[] = [];
        for (const viewer of room.viewers) {
            try {
                // eslint-disable-next-line no-await-in-loop
                const pair = await share.authorizePair(room.teacherUid, viewer.uid, viewer.domainId);
                if (pair.teacher.workspaceId === room.workspaceId) { viewers.push(viewer); continue; }
            } catch { /* Revoked learners leave immediately; keep the other learners' lesson running. */ }
            // eslint-disable-next-line no-await-in-loop
            await share.releaseParticipants(share.connectionKey(room), [viewer.uid]);
            emit({ uid: viewer.uid, tabId: viewer.tabId, message: { type: 'broadcast:ended', sessionId: room._id,
                ...share.connectionInfo(room), reason: '你已不在本次分享的课堂范围。' } });
        }
        if (!viewers.length) { await end(room, '分享学员已全部离开。', emit); return null; }
        await share.pulseParticipants(room, 'broadcast', [room.teacherUid, ...viewers.map((v) => v.uid)], now);
        const updated = await rooms.findOneAndUpdate({ _id: room._id, active: true, revision: room.revision }, { $set: {
            pageId: room.mode === 'desktop' ? room.pageId : teacher.pageId, domainId: teacher.domainId, viewers, studentUids: viewers.map((v) => v.uid),
            expiresAt: new Date(now + LIVE_SHARE_RECONNECT_MS),
        }, $inc: { revision: 1 } }, { returnDocument: 'after' });
        const current = updated || await rooms.findOne({ _id: room._id, active: true });
        return current;
    } catch (error) {
        if (error instanceof LiveShareError && error.code === 'STALE_SESSION') return null;
        if (error instanceof LiveShareError) await end(room, error.message, emit);
        throw error;
    }
}

/** Follow navigation only on the browser/device explicitly selected at start. */
export async function follow(peer: share.SharePresence, emit: Emit, now = Date.now(), activate?: boolean) {
    if (!peer.visible) return null;
    const room = await rooms.findOne({ active: true, expiresAt: { $gt: new Date(now) }, ...(peer.canTeach
        ? { teacherUid: peer.uid, teacherDeviceId: peer.deviceId }
        : { viewers: { $elemMatch: { uid: peer.uid, deviceId: peer.deviceId } } }) });
    if (!room || room.mode === 'desktop') return null;
    if (!await share.currentTransport(room)) return null;
    const oldTab = peer.canTeach ? room.teacherTabId : room.viewers.find((v) => v.uid === peer.uid)?.tabId;
    if (oldTab !== peer.tabId && !await share.mayTakeOverTab(peer.uid, oldTab, activate, now)) return null;
    if (peer.workspaceId !== room.workspaceId) throw new LiveShareError('FORBIDDEN', '不能跟随到其他工作区。');
    if (peer.canTeach) {
        await share.teacherScope(peer.uid, peer.domainId);
        if (!peer.url) return null;
    } else await share.authorizePair(room.teacherUid, peer.uid, peer.domainId);
    const teacher = peer.canTeach ? peer : await share.livePresence(room.teacherUid, room.teacherTabId, now);
    if (!teacher || teacher.serverId !== peer.serverId) return null;
    if (oldTab === peer.tabId && (!peer.canTeach || room.pageId === peer.pageId)) return room;
    // Other participants' focus and the teacher's lease refresh must not discard this activation.
    const updated = await rooms.findOneAndUpdate({ _id: room._id, active: true, expiresAt: { $gt: new Date(now) },
        ...(peer.canTeach ? { teacherTabId: oldTab, pageId: room.pageId }
            : { viewers: { $elemMatch: { uid: peer.uid, deviceId: peer.deviceId, tabId: oldTab } } }) }, {
        $set: peer.canTeach ? { teacherTabId: peer.tabId, pageId: peer.pageId, domainId: peer.domainId }
            : { 'viewers.$.tabId': peer.tabId, 'viewers.$.domainId': peer.domainId }, $inc: { revision: 1 },
    }, { returnDocument: 'after' });
    if (!updated) return null;
    if (oldTab !== peer.tabId) emit({ uid: peer.uid, tabId: oldTab, message: {
        type: 'broadcast:ended', sessionId: room._id, reason: '分享已跟随到当前页面。', followed: true,
        ...share.connectionInfo(room),
    } });
    await notify(updated, emit, now);
    return updated;
}

let ready: Promise<any>;
export function apply() {
    ready ||= Promise.all([share.apply(), rooms.createIndexes([
        { key: { expiresAt: 1 }, name: 'live_broadcast_expiry', expireAfterSeconds: 0 },
        { key: { teacherUid: 1 }, name: 'live_broadcast_teacher', unique: true, partialFilterExpression: { active: true } },
        { key: { studentUids: 1 }, name: 'live_broadcast_viewers', unique: true, partialFilterExpression: { active: true } },
    ])]).catch((error) => { ready = undefined; throw error; });
    return ready;
}
