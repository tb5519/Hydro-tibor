import db from '../service/db';
import type { LessonAudioDiagnostics, LessonEndpointReading, LessonEndpointReport, LessonQualityEvidence, ScreenDiagnostics,
    ScreenFallbackReason, ScreenPublisher } from '../lib/lesson';
import type { Lesson } from './lesson';

export interface LessonMediaState {
    directAv: boolean;
    directTeacherScreen?: boolean;
    directStudentScreen?: boolean;
    trtcAv: boolean;
    trtcScreen: boolean;
    trtcJoined: boolean;
    trtcCameraPixels: number;
    trtcScreenPixels: number;
    legacyAv: boolean;
}

interface MediaSpan extends LessonMediaState {
    _id: string;
    lessonId: string;
    domainId: string;
    workspaceId: string;
    teacherUid: number;
    studentUid: number;
    uid: number;
    connectionId: string;
    startAt: Date;
    endAt: Date;
}

export interface LessonQualityCheckpoint {
    _id: string;
    lessonId: string;
    at: Date;
    uid: number;
    role: 'teacher' | 'student';
    evidence: LessonQualityEvidence;
    severity: number;
    diagnostics?: LessonAudioDiagnostics;
}

export interface LessonScreenFallback extends ScreenDiagnostics {
    _id: string;
    lessonId: string;
    teacherUid: number;
    studentUid: number;
    uid: number;
    role: ScreenPublisher;
    publisher: ScreenPublisher;
    screenId: string;
    at: Date;
    reason: ScreenFallbackReason;
}

declare module '../service/db' {
    interface Collections {
        'lesson.media.usage': MediaSpan; 'lesson.media.quality': LessonQualityCheckpoint; 'lesson.screen.fallback': LessonScreenFallback;
    }
}

export const mediaUsage = db.collection('lesson.media.usage');
export const mediaQuality = db.collection('lesson.media.quality');
export const screenFallbacks = db.collection('lesson.screen.fallback');

export async function recordScreenFallback(row: LessonScreenFallback) {
    // Racing reports from the viewer and presenter extend the same decision. Keep
    // the first cause and timestamp even if the IPC notification needs a retry.
    try {
        return await screenFallbacks.findOneAndUpdate({ _id: row._id }, { $setOnInsert: row }, { upsert: true, returnDocument: 'after' });
    } catch (error) {
        if (error.code !== 11000) throw error;
        return await screenFallbacks.findOne({ _id: row._id });
    }
}

// Keep one representative report per direction per half minute, including across socket replacements.
// Prioritize impaired duration, then the worse of loss/concealment, then latency.
export async function recordQuality(room: Lesson, uid: number, at: number, evidence: LessonQualityEvidence, diagnostics?: LessonAudioDiagnostics) {
    const severity = (evidence.badMs || 0) * 100000000 + Math.max(evidence.lossPct || 0, evidence.concealPct || 0) * 100000
        + Math.max(evidence.jitterMs || 0, evidence.bufferMs || 0);
    const _id = `${room._id}:${uid}:${Math.floor(at / 30000)}`;
    const row: LessonQualityCheckpoint = { _id, lessonId: room._id, uid, role: uid === room.teacherUid ? 'teacher' : 'student',
        at: new Date(at), evidence, severity, ...(diagnostics && { diagnostics }) };
    const result = await mediaQuality.updateOne({ _id }, [{ $replaceWith: {
        $cond: [{ $gt: [severity, { $ifNull: ['$severity', -1] }] }, { $literal: row }, '$$ROOT'],
    } }], { upsert: true });
    return result.modifiedCount || result.upsertedCount ? _id : null;
}

export interface DiagnosticRequest {
    recordId: string;
    fallback: boolean;
    diagnosticId: string;
    eventAt: number;
    streamId: string;
}

async function attachEndpoint(request: DiagnosticRequest, role: ScreenPublisher, reading: LessonEndpointReading) {
    const { recordId, diagnosticId, eventAt, fallback } = request;
    const path = fallback ? 'avFallback.diagnostics' : 'diagnostics';
    const field = `${path}.${role}`;
    const stamp = `${field}.at`;
    const delta = Math.abs(+reading.at - eventAt);
    // A worse incident may replace the bucket while an answer is in flight. A
    // later pulse can also win before a slower write of an older reading.
    const filter = { _id: recordId, [`${path}.id`]: diagnosticId, $or: [
        { [stamp]: { $exists: false } }, { [stamp]: { $lt: new Date(eventAt - delta) } }, { [stamp]: { $gt: new Date(eventAt + delta) } },
    ] };
    const update = { $set: { [field]: reading } };
    if (fallback) await db.collection('lesson.room').updateOne(filter, update);
    else await mediaQuality.updateOne(filter, update);
}

// A normal five-second heartbeat stays in this socket's memory. Only a real
// receiver incident asks the matching socket/worker to attach a nearby sample.
export class LessonEndpointHistory {
    private readings: { peer: string, value: LessonEndpointReading }[] = [];
    private requested: { request: DiagnosticRequest, best: number }[] = [];

    closest(peer: string, eventAt: number) {
        let nearest: LessonEndpointReading;
        for (const { peer: owner, value } of this.readings) {
            const delta = Math.abs(+value.at - eventAt);
            if (owner === peer && delta <= 6000 && (!nearest || delta < Math.abs(+nearest.at - eventAt))) nearest = value;
        }
        return nearest;
    }

    async observe(report: LessonEndpointReport, receivedAt: number, role: ScreenPublisher) {
        const { ageMs, targetStreamId, ...metrics } = report;
        const value = { at: new Date(receivedAt - ageMs), ...metrics };
        this.readings = this.readings.filter(r => receivedAt - +r.value.at <= 26000).slice(-11);
        this.readings.push({ peer: targetStreamId, value });
        this.requested = this.requested.filter(p => receivedAt - p.request.eventAt <= 21000);
        for (const item of this.requested) {
            if (item.request.streamId !== targetStreamId) continue;
            const delta = Math.abs(+value.at - item.request.eventAt);
            if (delta > 6000 || delta >= item.best) continue;
            item.best = delta;
            await attachEndpoint(item.request, role, value);
        }
    }

    async attach(request: DiagnosticRequest, role: ScreenPublisher) {
        const reading = this.closest(request.streamId, request.eventAt);
        this.requested = this.requested.filter(p => Date.now() - p.request.eventAt <= 21000).slice(-7);
        this.requested.push({ request, best: reading ? Math.abs(+reading.at - request.eventAt) : Infinity });
        if (reading) await attachEndpoint(request, role, reading);
    }
}

// Regular heartbeats are five seconds apart. Do not extrapolate through a sleep,
// lost socket or backend restart, even when the new report describes the same media.
const MAX_SAMPLE_GAP = 15_000;

export class LessonMediaMeter {
    private last?: { at: number, start: number, peerId: string, state: LessonMediaState };

    async sample(room: Lesson, uid: number, connectionId: string, peerId: string, at: number, state: LessonMediaState) {
        const last = this.last;
        if (last && at <= last.at) return;
        let start = at;
        if (last && last.peerId === peerId && at - last.at <= MAX_SAMPLE_GAP) {
            // Timestamps are generated by the authenticated socket server. Retries
            // extend one stable span rather than incrementing a duration counter.
            const _id = `${connectionId}:${last.start}`;
            await mediaUsage.updateOne({ _id }, {
                $setOnInsert: { lessonId: room._id, domainId: room.domainId, workspaceId: room.workspaceId,
                    teacherUid: room.teacherUid, studentUid: room.studentUid, uid, connectionId, startAt: new Date(last.start), ...last.state },
                $max: { endAt: new Date(at) },
            }, { upsert: true });
            if ((Object.keys(state) as (keyof LessonMediaState)[]).every((key) => state[key] === last.state[key])) start = last.start;
        }
        this.last = { at, start, peerId, state };
    }
}

export function apply() {
    return Promise.all([mediaUsage.createIndexes([
        { key: { workspaceId: 1, teacherUid: 1, endAt: 1 }, name: 'lesson_media_workspace_teacher_time' },
        { key: { lessonId: 1, uid: 1, startAt: 1 }, name: 'lesson_media_participant' },
        { key: { endAt: 1 }, name: 'lesson_media_time' },
    ]), mediaQuality.createIndexes([
        { key: { lessonId: 1, at: -1 }, name: 'lesson_quality_timeline' },
        { key: { at: -1 }, name: 'lesson_quality_recent', expireAfterSeconds: 90 * 86400 },
    ]), screenFallbacks.createIndexes([
        { key: { lessonId: 1, at: -1 }, name: 'lesson_screen_timeline' },
        { key: { at: -1 }, name: 'lesson_screen_recent' },
    ])]);
}
