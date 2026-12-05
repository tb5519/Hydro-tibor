import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { LessonError } from './lesson';

export type LessonMediaConfig = { provider: 'legacy' } | { provider: 'trtc'; sdkAppId: number; secretKey: string; stunUrls?: string[] };

function validStunUrl(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 264) return false;
    const address = /^stun:(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(value);
    if (!address || address[2] && (+address[2] < 1 || +address[2] > 65535)) return false;
    if (address[1].startsWith('[')) return isIP(address[1].slice(1, -1)) === 6;
    return address[1].split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function lessonIceServers(config: LessonMediaConfig) {
    const urls = config.provider === 'trtc' && config.stunUrls?.length ? config.stunUrls : ['stun:stun.cloudflare.com:3478'];
    return urls.map(url => ({ urls: url }));
}

function configError() {
    return new LessonError('TRTC_CONFIG', '课堂实时音视频配置不完整，请联系管理员检查腾讯云应用和密钥。');
}

// Read from Hydro's existing private persistent volume so activation needs no image rebuild.
export function readLessonMediaConfig(env = process.env, file = join(homedir(), '.hydro', 'trtc.json'), pinnedAppId?: number): LessonMediaConfig {
    if (pinnedAppId === undefined && env.ONEBYONE_LESSON_MEDIA_PROVIDER === 'legacy') return { provider: 'legacy' };
    let settings: { provider?: string; sdkAppId?: number; secretKey?: string; stunUrls?: unknown } = {};
    try {
        settings = JSON.parse(readFileSync(file, 'utf8'));
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw configError();
    } catch (error) {
        if (error.code !== 'ENOENT') throw configError();
    }
    const provider = pinnedAppId === undefined ? env.ONEBYONE_LESSON_MEDIA_PROVIDER || settings.provider || 'legacy' : 'trtc';
    if (provider === 'legacy') return { provider };
    const sdkAppId = Number(env.TRTC_SDK_APP_ID || settings.sdkAppId);
    const secretKey = env.TRTC_SECRET_KEY || settings.secretKey;
    if (provider !== 'trtc' || !Number.isSafeInteger(sdkAppId) || sdkAppId <= 0 || sdkAppId > 0xffffffff
        || (pinnedAppId !== undefined && pinnedAppId !== sdkAppId)
        || typeof secretKey !== 'string' || !secretKey.trim() || secretKey.trim() !== secretKey) throw configError();
    const candidates = env.ONEBYONE_LESSON_STUN_URLS?.split(/[\s,]+/) ?? settings.stunUrls;
    const stunUrls = Array.isArray(candidates) ? [...new Set(candidates.filter(validStunUrl))].slice(0, 4) : [];
    return { provider, sdkAppId, secretKey, stunUrls };
}

const ticketSeconds = 10 * 60;
type TrtcConfig = Extract<LessonMediaConfig, { provider: 'trtc' }>;
type Room = { _id: string; teacherUid: number; studentUid: number };

// Tencent TLS-Sig v2 uses zlib and a Tencent-specific Base64 alphabet.
// https://github.com/Tencent-RTC/tls-sig-api-v2-node/blob/master/TLSSigAPIv2.js
function sign(config: TrtcConfig, userId: string, now: number, roomPermissions?: Buffer) {
    const fields: Record<string, string | number> = {
        'TLS.identifier': userId, 'TLS.sdkappid': config.sdkAppId, 'TLS.time': now, 'TLS.expire': ticketSeconds,
    };
    if (roomPermissions) fields['TLS.userbuf'] = roomPermissions.toString('base64');
    const text = Object.entries(fields).map(([name, value]) => `${name}:${value}\n`).join('');
    const signature = createHmac('sha256', config.secretKey).update(text).digest('base64');
    const json = JSON.stringify({ 'TLS.ver': '2.0', ...fields, 'TLS.sig': signature });
    return deflateSync(json).toString('base64').replace(/\+/g, '*').replace(/\//g, '-').replace(/=/g, '_');
}

function stringRoomPermissions(userId: string, roomId: string, sdkAppId: number, expiry: number, privileges: number) {
    // v1 encodes two length-prefixed ASCII strings around five network-order uint32 fields.
    const buf = Buffer.alloc(25 + userId.length + roomId.length);
    buf[0] = 1;
    buf.writeUInt16BE(userId.length, 1);
    buf.write(userId, 3, 'ascii');
    const pos = 3 + userId.length;
    buf.writeUInt32BE(sdkAppId, pos);
    // Numeric room id (pos+4) and account type (pos+16) are both zero for string rooms.
    buf.writeUInt32BE(expiry, pos + 8);
    buf.writeUInt32BE(privileges, pos + 12);
    buf.writeUInt16BE(roomId.length, pos + 20);
    buf.write(roomId, pos + 22, 'ascii');
    return buf;
}

export function lessonTrtcRoomId(id: string) {
    return `obo_${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

// Both callers validate the current media owner against the live room lease before signing.
function createRoomTicket(config: TrtcConfig, room: Room, uid: number, at: number, privileges: number) {
    if (uid !== room.studentUid && uid !== room.teacherUid) throw new LessonError('FORBIDDEN', '你不在这节课中。');
    const strRoomId = lessonTrtcRoomId(room._id);
    const userIdFor = (id: number) => `o_${createHash('sha256').update(`${strRoomId}:${id}`).digest('hex').slice(0, 28)}`;
    const teacher = uid === room.teacherUid;
    const userId = userIdFor(uid);
    const peerUserId = userIdFor(teacher ? room.studentUid : room.teacherUid);
    const now = Math.floor(at / 1000);
    const expires = now + ticketSeconds;
    const permissions = stringRoomPermissions(userId, strRoomId, config.sdkAppId, expires, privileges);
    return { sdkAppId: config.sdkAppId, strRoomId, userId, peerUserId, expiresAt: expires * 1000,
        userSig: sign(config, userId, now), privateMapKey: sign(config, userId, now, permissions) };
}

export function createLessonTrtcTicket(config: TrtcConfig, room: Room, uid: number, at = Date.now()) {
    return createRoomTicket(config, room, uid, at, 0xff);
}

export function createDesktopTrtcTicket(config: TrtcConfig, room: Room, uid: number, at = Date.now()) {
    // Both endpoints may arrive first. Only the teacher can send a screen and only the learner can receive it.
    // Tencent's secondary video bits: https://trtc.io/document/35157
    return createRoomTicket(config, { ...room, _id: `assistant-desktop:${room._id}` }, uid, at, 3 | (uid === room.teacherUid ? 64 : 128));
}
