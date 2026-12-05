import moment from 'moment-timezone';
import { ValidationError } from '../error';
import type { LessonMediaState } from '../model/lesson_media_usage';

const MINUTE = 60000;
export const REPORT_ZONE = 'Asia/Shanghai';
export function platformUsageRange(from?: unknown, to?: unknown, now = Date.now()) {
    const today = moment(now).tz(REPORT_ZONE);
    function date(value: unknown, fallback: string) {
        if (value === undefined) return moment.tz(fallback, 'YYYY-MM-DD', true, REPORT_ZONE);
        if (typeof value !== 'string') throw new ValidationError('date');
        const parsed = moment.tz(value, 'YYYY-MM-DD', true, REPORT_ZONE);
        if (!parsed.isValid()) throw new ValidationError('date');
        return parsed;
    }
    const start = date(from, today.clone().startOf('month').format('YYYY-MM-DD'));
    const last = date(to, today.format('YYYY-MM-DD'));
    if (last.isBefore(start) || last.isAfter(today, 'day') || last.diff(start, 'days') > 365) throw new ValidationError('date');
    return { dateFrom: start.format('YYYY-MM-DD'), dateTo: last.format('YYYY-MM-DD'),
        start: +start, end: Math.min(+last.clone().add(1, 'day'), now) };
}

interface Span { startAt: Date; endAt: Date }
export interface MediaObservation extends Span, LessonMediaState { uid: number }
export interface UsageAmounts {
    classCount: number; classMinutes: number; directMinutes: number; tencentMinutes: number; unknownMinutes: number;
    tencentResourceMinutes: number | null; localEstimatePartial: boolean; cloudVerifiedMinutes: number | null;
}

export function emptyUsage(): UsageAmounts {
    return { classCount: 0, classMinutes: 0, directMinutes: 0, tencentMinutes: 0, unknownMinutes: 0,
        tencentResourceMinutes: 0, localEstimatePartial: false, cloudVerifiedMinutes: 0 };
}

// Tencent's domestic audio/video supplement pack charges each received video track by
// resolution. Audio-only occupancy is counted once per participant when no video is received.
function trackWeight(pixels: number) {
    if (pixels <= 0) return 0;
    if (pixels <= 640 * 480) return 2;
    if (pixels <= 1280 * 720) return 4;
    if (pixels <= 1920 * 1080) return 9;
    if (pixels <= 2560 * 1440) return 16;
    return 36;
}
export function roomUsage(attendance: Span[], media: MediaObservation[], from: number, until: number): UsageAmounts {
    const events: { at: number; change: number; observation?: MediaObservation }[] = [];
    function interval(span: Span, observation?: MediaObservation) {
        const start = Math.max(from, +span.startAt);
        const end = Math.min(until, +span.endAt);
        if (!(end > start)) return;
        events.push({ at: start, change: 1, observation }, { at: end, change: -1, observation });
    }
    for (const span of attendance) interval(span);
    for (const span of media) interval(span, span);
    events.sort((a, b) => a.at - b.at);
    let attending = 0;
    let previous = from;
    let measurable = false;
    const active = new Set<MediaObservation>();
    const result = emptyUsage();
    for (const event of events) {
        const minutes = (event.at - previous) / MINUTE;
        if (minutes > 0 && (attending || active.size)) {
            // During a reconnect reports from two sockets can briefly overlap. Use just
            // the freshest report for each participant instead of charging both sockets.
            const peers = new Map<number, MediaObservation>();
            for (const state of active) {
                const prior = peers.get(state.uid);
                if (!prior || prior.startAt <= state.startAt) peers.set(state.uid, state);
            }
            const states = [...peers.values()];
            if (attending) {
                result.classMinutes += minutes;
                if (states.some(s => s.trtcAv)) result.tencentMinutes += minutes;
                else if (states.some(s => s.directAv)) result.directMinutes += minutes;
                else result.unknownMinutes += minutes;
                if (peers.size < 2) result.localEstimatePartial = true;
            }
            for (const state of states) {
                if (!state.trtcJoined) { measurable = true; continue; }
                const pixels = [state.trtcCameraPixels, state.trtcScreenPixels];
                const weight = pixels.reduce((sum, n) => sum + trackWeight(n), 0);
                const known = pixels.every(n => n >= 0);
                if (!known) result.localEstimatePartial = true;
                if (known || weight) {
                    measurable = true;
                    result.tencentResourceMinutes += (weight || 1) * minutes;
                }
            }
        }
        if (event.observation) {
            if (event.change === 1) active.add(event.observation);
            else active.delete(event.observation);
        } else attending += event.change;
        previous = event.at;
    }
    if (!measurable && result.localEstimatePartial) result.tencentResourceMinutes = null;
    result.classCount = Number(result.classMinutes > 0);
    return result;
}

export function combineUsage(target: UsageAmounts, value: UsageAmounts) {
    for (const key of ['classCount', 'classMinutes', 'directMinutes', 'tencentMinutes', 'unknownMinutes'] as const) {
        target[key] += value[key];
    }
    target.localEstimatePartial ||= value.localEstimatePartial;
    if (value.tencentResourceMinutes !== null) target.tencentResourceMinutes = (target.tencentResourceMinutes ?? 0) + value.tencentResourceMinutes;
    if (value.cloudVerifiedMinutes === null) target.cloudVerifiedMinutes = null;
    else if (target.cloudVerifiedMinutes !== null) target.cloudVerifiedMinutes += value.cloudVerifiedMinutes;
}
