import moment from 'moment-timezone';
import { LESSON_JOIN_MS } from '../lib/lesson';
import { lessonTrtcRoomId } from '../lib/lesson_trtc';
import { combineUsage, emptyUsage, platformUsageRange, REPORT_ZONE, roomUsage } from '../lib/platform_lesson_usage';
import { getPlatformTrtcUsage } from '../lib/platform_trtc_usage';
import { classes } from './class_time';
import { LESSON_OVERTIME_MS, rooms } from './lesson';
import { mediaUsage } from './lesson_media_usage';
import { platformTeacherRoster } from './platform_teacher_roster';

function byLesson<T extends { lessonId?: string }>(spans: T[]) {
    const groups = new Map<string, T[]>();
    for (const span of spans) {
        if (!span.lessonId) continue;
        if (!groups.has(span.lessonId)) groups.set(span.lessonId, []);
        groups.get(span.lessonId).push(span);
    }
    return groups;
}

export async function platformLessonReport(range: ReturnType<typeof platformUsageRange>) {
    const { start, end } = range;
    const bounds = { startAt: { $lt: new Date(end) }, endAt: { $gt: new Date(start) } };
    const [roster, attendance, media, recentRooms] = await Promise.all([
        platformTeacherRoster(),
        classes.find({ source: 'lesson', ...bounds }).project<{ lessonId: string; teacherUid: number; startAt: Date; endAt: Date }>(
            { lessonId: 1, teacherUid: 1, startAt: 1, endAt: 1 }).toArray(),
        mediaUsage.find(bounds).toArray(),
        rooms.find({ status: { $in: ['active', 'ended'] }, startAt: { $lt: new Date(end + LESSON_JOIN_MS) },
            endAt: { $gt: new Date(start - LESSON_OVERTIME_MS) } }).toArray(),
    ]);
    const roomInfo = new Map(recentRooms.map(room => [room._id, room]));
    const classroom = byLesson(attendance);
    const observations = byLesson(media);
    const ids = new Set([...classroom.keys(), ...observations.keys(), ...roomInfo.keys()]);
    // Unscheduled early joins and a changed booking can place an attendance span
    // outside its original timetable. Look up those rooms by their actual identifiers.
    const missing = [...ids].filter(id => !roomInfo.has(id));
    if (missing.length) {
        for (const room of await rooms.find({ _id: { $in: missing } }).toArray()) roomInfo.set(room._id, room);
    }
    const teachers = new Map(Array.from(roster, ([uid, name]) => [uid, { uid, name, ...emptyUsage() }]));
    const observed = new Set<number>();
    const touched = new Set<number>();
    const verification = new Map<string, { day: string; appId?: number; rooms: Map<string, number> }>();
    let cloudReferenceMissing = false;
    for (const id of ids) {
        const room = roomInfo.get(id);
        const intervals = classroom.get(id) || [];
        const signals = observations.get(id) || [];
        const uid = room?.teacherUid || intervals[0]?.teacherUid || signals[0]?.teacherUid;
        if (!uid) continue;
        if (!teachers.has(uid)) teachers.set(uid, { uid, name: room?.teacherName || `UID ${uid}`, ...emptyUsage() });
        const teacher = teachers.get(uid);
        const usage = roomUsage(intervals, signals, start, end);
        if (room?.mediaProvider === 'trtc' && !signals.length) {
            usage.tencentResourceMinutes = null;
            usage.localEstimatePartial = true;
        }
        touched.add(uid);
        if (usage.tencentResourceMinutes !== null) observed.add(uid);
        combineUsage(teacher, usage);
        if (!room) {
            teacher.cloudVerifiedMinutes = null;
            cloudReferenceMissing = true;
            continue;
        }
        if (room.mediaProvider !== 'trtc' && !signals.some(state => state.trtcJoined)) continue;
        const spans = [...intervals, ...signals];
        let first = +room.startAt - LESSON_JOIN_MS;
        let last = +room.endAt + LESSON_OVERTIME_MS;
        for (const span of spans) { first = Math.min(first, +span.startAt); last = Math.max(last, +span.endAt); }
        const day = moment(Math.max(start, first)).tz(REPORT_ZONE).startOf('day');
        for (; +day < Math.min(end, last); day.add(1, 'day')) {
            const date = day.format('YYYY-MM-DD');
            const key = date + ':' + (room.trtcSdkAppId || '');
            if (!verification.has(key)) verification.set(key, { day: date, appId: room.trtcSdkAppId, rooms: new Map() });
            verification.get(key).rooms.set(lessonTrtcRoomId(id), uid);
        }
    }
    for (const uid of touched) if (!observed.has(uid)) teachers.get(uid).tencentResourceMinutes = null;
    const reasons = new Set<string>();
    if (cloudReferenceMissing) reasons.add('部分历史课堂缺少腾讯房间标识。');
    // Limit concurrent cache reads on a long date range. Cache misses enqueue a
    // rate-limited reconciliation, independent of this page request.
    const jobs = [...verification.values()];
    for (let i = 0; i < jobs.length; i += 8) {
        await Promise.all(jobs.slice(i, i + 8).map(async job => {
            const check = await getPlatformTrtcUsage(job.day, job.appId);
            if (check.status !== 'ok') reasons.add(check.reason);
            for (const [key, uid] of job.rooms) {
                const teacher = teachers.get(uid);
                if (check.status !== 'ok') { teacher.cloudVerifiedMinutes = null; continue; }
                const r = check.rooms[key];
                if (r && teacher.cloudVerifiedMinutes !== null) {
                    teacher.cloudVerifiedMinutes += (r.audio + 2 * r.sd + 4 * r.hd + 9 * r.fullHd + 16 * r.twoK + 36 * r.fourK) / 60;
                }
            }
        }));
    }
    const rows = [...teachers.values()].sort((a, b) => b.classMinutes - a.classMinutes || a.uid - b.uid);
    const totals = emptyUsage();
    for (const row of rows) combineUsage(totals, row);
    if (touched.size && !observed.size) totals.tencentResourceMinutes = null;
    return { dateFrom: range.dateFrom, dateTo: range.dateTo, rows, totals, cloudNote: [...reasons].join(' ') };
}
