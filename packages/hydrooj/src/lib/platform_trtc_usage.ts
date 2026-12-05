import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Collection } from 'mongodb';

const dayMs = 86400000;
const limitMs = 15000;
const hostname = 'trtc.tencentcloudapi.com';
const action = 'DescribeTrtcRoomUsage';
const keys = { audio: 'audio', sd: 'sd', hd: 'hd', fullhd: 'fullHd', '2k': 'twoK', '4k': 'fourK' } as const;
export type RoomUsageSeconds = Record<typeof keys[keyof typeof keys], number>;
type Rooms = Record<string, RoomUsageSeconds>;
interface Credentials { secretId: string, secretKey: string, token?: string }
interface Settings { sdkAppId?: number, credentials?: Credentials }
export type PlatformTrtcUsage = { status: 'ok', sdkAppId: number, rooms: Rooms, asOf: Date }
    | { status: 'unavailable', reason: string };
interface UsageRow {
    _id: string; day?: string; sdkAppId?: number; dueAt?: Date; refreshAfter?: Date;
    purgeAt?: Date; asOf?: Date; rooms?: [string, RoomUsageSeconds][]; reason?: string;
}
declare module '../service/db' { interface Collections { 'platform.trtc.usage': UsageRow } }

const unavailable = (reason: string): PlatformTrtcUsage => ({ status: 'unavailable', reason });
const waiting = '已排队查询腾讯用量，请稍后刷新。';
const missing = '未配置腾讯云用量查询凭证。';
const expired = '该日期超出腾讯近三个月的房间用量查询范围。';
const throttled = '腾讯云正在限频，请稍后刷新。';
const localStamp = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');

export function trtcUsageSettings(env = process.env, file = join(homedir(), '.hydro', 'trtc.json')): Settings {
    let local: { sdkAppId?: number, cloudApi?: Credentials } = {};
    try { local = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { /* Env-only installations do not need this file. */ }
    const sdkAppId = Number(env.TRTC_SDK_APP_ID || local.sdkAppId);
    const api = env.TENCENTCLOUD_SECRET_ID || env.TENCENTCLOUD_SECRET_KEY
        ? { secretId: env.TENCENTCLOUD_SECRET_ID, secretKey: env.TENCENTCLOUD_SECRET_KEY, token: env.TENCENTCLOUD_SESSION_TOKEN }
        : local.cloudApi;
    const credentials = typeof api?.secretId === 'string' && api.secretId.trim() && typeof api.secretKey === 'string' && api.secretKey.trim()
        ? { secretId: api.secretId.trim(), secretKey: api.secretKey.trim(), ...(api.token && { token: api.token }) } : undefined;
    return { sdkAppId, credentials };
}

function dayBounds(day: string, now: number) {
    const time = Date.parse(`${day}T00:00:00+08:00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(time) || localStamp(time).slice(0, 10) !== day) return null;
    const stamp = localStamp(now); const today = stamp.slice(0, 10);
    const [year, month, date] = today.split('-').map(Number);
    const oldestMonth = month - 1 - 3;
    const oldest = new Date(Date.UTC(year, oldestMonth, Math.min(date, new Date(Date.UTC(year, oldestMonth + 1, 0)).getUTCDate())));
    if (day < oldest.toISOString().slice(0, 10) || day < '2023-04-01') return { reason: expired };
    if (day > today || (day === today && stamp.endsWith('00:00'))) return { reason: '该日期尚无可查询的腾讯用量。' };
    return { start: `${day} 00:00`, end: day === today ? stamp : localStamp(time + dayMs) };
}

// RoomId and six duration columns (seconds), returned inline rather than as a download URL.
// https://cloud.tencent.com/document/api/647/89181
export function parseTrtcRoomUsage(csv: string): Rooms {
    const records: string[][] = [];
    const source = csv.replace(/^\uFEFF/, '');
    const token = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/gy;
    let index = 0; let fields: string[] = [];
    while (index < source.length) {
        const match = token.exec(source);
        if (!match || token.lastIndex <= index) throw new Error('CSV');
        index = token.lastIndex;
        fields.push(match[1] === undefined ? match[2] : match[1].replace(/""/g, '"'));
        if (match[3] !== ',') {
            if (fields.length > 1 || fields[0]) records.push(fields);
            fields = [];
        }
    }
    if (!records.length || fields.length) throw new Error('CSV');
    const [header, ...rows] = records;
    const cols = header.map((field) => field.trim().toLowerCase());
    if (cols.length !== 7 || !['roomid', ...Object.keys(keys)].every((key) => cols.includes(key))) throw new Error('CSV');
    const rooms: Rooms = Object.create(null);
    for (const row of rows) {
        const roomId = row[cols.indexOf('roomid')];
        if (row.length !== cols.length || !roomId) throw new Error('CSV');
        const result = rooms[roomId] ||= { audio: 0, sd: 0, hd: 0, fullHd: 0, twoK: 0, fourK: 0 };
        for (const [key, metric] of Object.entries(keys)) {
            const raw = row[cols.indexOf(key)].trim();
            if (!/^\d+$/.test(raw) || !Number.isSafeInteger(result[metric] + Number(raw))) throw new Error('CSV');
            result[metric] += Number(raw);
        }
    }
    return rooms;
}

function signedHeaders(credentials: Credentials, body: string, now: number) {
    const timestamp = String(Math.floor(now / 1000));
    const date = new Date(now).toISOString().slice(0, 10);
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
    const signed = 'content-type;host';
    const scope = `${date}/trtc/tc3_request`;
    const headers = `content-type:application/json\nhost:${hostname}\n`;
    const canonical = ['POST', '/', '', headers, signed, hash(body)].join('\n');
    const signingKey = hmac(hmac(hmac(`TC3${credentials.secretKey}`, date), 'trtc'), 'tc3_request');
    const signature = hmac(signingKey, ['TC3-HMAC-SHA256', timestamp, scope, hash(canonical)].join('\n')).toString('hex');
    return {
        'Content-Type': 'application/json', 'X-TC-Action': action, 'X-TC-Version': '2019-07-22', 'X-TC-Region': 'ap-guangzhou',
        'X-TC-Timestamp': timestamp, ...(credentials.token && { 'X-TC-Token': credentials.token }),
        Authorization: `TC3-HMAC-SHA256 Credential=${credentials.secretId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    };
}

function failureMessage(code: string) {
    if (/AuthFailure|UnauthorizedOperation|NoPermission/.test(code)) return '腾讯云查询凭证无效或缺少房间用量查询权限。';
    if (/LimitExceeded|FreqOverLimit|Throttl/.test(code)) return throttled;
    if (/Unsupported|SdkAppIdNotExist|ResourceNotFound/.test(code)) return '腾讯云未提供该应用的房间用量。';
    return '腾讯云房间用量暂不可用，请稍后刷新。';
}

function roomsById(entries: [string, RoomUsageSeconds][]): Rooms {
    const rooms: Rooms = Object.create(null);
    for (const [rawId, seconds] of entries) {
        // Tencent's production CSV pads string room IDs with a tab. Normalize
        // on read so existing daily reports and new responses match identically.
        const id = rawId.replace(/\t+$/, '');
        if (!rooms[id]) rooms[id] = { ...seconds };
        else for (const field of Object.values(keys)) rooms[id][field] += seconds[field];
    }
    return rooms;
}

export class TrtcUsageQueue {
    constructor(private coll: Collection<UsageRow>, private settings = trtcUsageSettings, private request = fetch, private clock = Date.now) {}

    async get(day: string, pinnedAppId?: number): Promise<PlatformTrtcUsage> {
        const now = this.clock();
        const bounds = dayBounds(day, now);
        if (!bounds) return unavailable('查询日期无效。');
        const config = this.settings();
        const sdkAppId = pinnedAppId ?? config.sdkAppId;
        if (!Number.isSafeInteger(sdkAppId) || sdkAppId <= 0 || sdkAppId > 0xFFFFFFFF) return unavailable('没有有效的腾讯云应用编号。');
        const _id = `${sdkAppId}:${day}`;
        const row = await this.coll.findOne({ _id });
        const cached: PlatformTrtcUsage = row?.rooms ? { status: 'ok', sdkAppId, rooms: roomsById(row.rooms), asOf: row.asOf } : undefined;
        if (bounds.reason) return cached || unavailable(bounds.reason);
        if (row?.refreshAfter > new Date(now) && (cached || row.reason)) return cached || unavailable(row.reason);
        if (!config.credentials) return cached || unavailable(missing);
        // Preserve pending jobs and active worker leases when multiple pages request the same date.
        if (!row?.dueAt) {
            try {
                await this.coll.updateOne({ _id, dueAt: { $exists: false },
                    $or: [{ refreshAfter: { $lte: new Date(now) } }, { refreshAfter: { $exists: false } }] },
                { $set: { day, sdkAppId, dueAt: new Date(now), ...(!cached && { purgeAt: new Date(now + 95 * dayMs) }) } }, { upsert: true });
            } catch (error) { if (error.code !== 11000) throw error; }
        }
        return cached || unavailable(waiting);
    }

    async processNext() {
        const now = this.clock();
        const config = this.settings();
        if (!config.credentials) return;
        const pending = await this.coll.findOne({ day: { $exists: true }, dueAt: { $lte: new Date(now) } }, { sort: { dueAt: 1, day: -1 } });
        if (!pending) return;
        // Mongo enforces the *account-wide* cadence across applications, processes and restarts.
        try {
            await this.coll.updateOne({ _id: 'rate-limit', $or: [{ refreshAfter: { $lte: new Date(now) } }, { refreshAfter: { $exists: false } }] },
                { $set: { refreshAfter: new Date(now + limitMs) } }, { upsert: true });
        } catch (error) { if (error.code === 11000) return; throw error; }
        const lease = new Date(now + 60000);
        const job = await this.coll.findOneAndUpdate({ _id: pending._id, dueAt: pending.dueAt }, { $set: { dueAt: lease } });
        if (!job) return;
        const bounds = dayBounds(job.day, now);
        const owned = { _id: job._id, dueAt: lease };
        let reason = bounds?.reason;
        if (bounds?.start && bounds.end) {
            const body = JSON.stringify({ SdkAppid: job.sdkAppId, StartTime: bounds.start, EndTime: bounds.end });
            try {
                const response = await this.request(`https://${hostname}/`, {
                    method: 'POST', body, headers: signedHeaders(config.credentials, body, now),
                    signal: AbortSignal.timeout(6000), redirect: 'error' });
                const result = (await response.json())?.Response;
                if (!response.ok || result?.Error) reason = failureMessage(String(result?.Error?.Code || ''));
                else {
                    const rooms = parseTrtcRoomUsage(result?.Data);
                    const age = now - Date.parse(`${job.day}T00:00:00+08:00`);
                    const cacheMs = age < dayMs ? 300000 : age < 2 * dayMs ? 3600000 : dayMs;
                    await this.coll.updateOne(owned, {
                        $set: { rooms: Object.entries(rooms), asOf: new Date(now), refreshAfter: new Date(now + cacheMs) },
                        $unset: { dueAt: '', reason: '', purgeAt: '' } });
                    return;
                }
            } catch { reason = '腾讯云房间用量暂不可用，请稍后刷新。'; }
        }
        const retryAt = new Date(now + 60000);
        await this.coll.updateOne(owned, { $set: { reason: reason || '查询日期无效。', refreshAfter: retryAt,
            ...(reason === throttled && { dueAt: retryAt }) }, ...(reason !== throttled && { $unset: { dueAt: '' } }) });
    }
}

let queue: TrtcUsageQueue;
let timer: NodeJS.Timeout;
export async function startPlatformTrtcUsage() {
    if (timer) return;
    const db: typeof import('../service/db').default = require('../service/db').default;
    const coll = db.collection('platform.trtc.usage');
    queue = new TrtcUsageQueue(coll);
    timer = setInterval(() => { void queue.processNext().catch(() => {}); }, limitMs);
    timer.unref();
    await db.ensureIndexes(coll, { key: { purgeAt: 1 }, name: 'trtc_usage_expiry', expireAfterSeconds: 0 },
        { key: { dueAt: 1, day: -1 }, name: 'trtc_usage_queue', sparse: true });
    void queue.processNext().catch(() => {});
}

export async function getPlatformTrtcUsage(day: string, pinnedAppId?: number): Promise<PlatformTrtcUsage> {
    try {
        await startPlatformTrtcUsage();
        return await queue.get(day, pinnedAppId);
    } catch {
        return unavailable('用量统计暂不可用，请稍后刷新。');
    }
}
