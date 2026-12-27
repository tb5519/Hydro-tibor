/** Classroom media is live-only: bounded JPEG camera/screen frames and 16 kHz μ-law audio. */
export const LESSON_LEASE_MS = 45_000;
export const LESSON_JOIN_MS = 120_000;
export const LESSON_MAX_MESSAGE_BYTES = 258 * 1024;
export const LESSON_VIDEO_MAX_LENGTH = 262144;
export const LESSON_MEDIA_MAX_AGE_MS = 600;
export const LESSON_NOTIFICATION_MAX_MESSAGE_BYTES = 1024;

export class LessonError extends Error {
    constructor(public code: string, message: string) { super(message); }
}

export function lessonId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,96}$/.test(value);
}

export function jpegDimensions(value: string, maxLength = LESSON_VIDEO_MAX_LENGTH) {
    const prefix = 'data:image/jpeg;base64,';
    if (!value.startsWith(prefix) || value.length > maxLength) return false;
    const encoded = value.slice(prefix.length);
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return false;
    const data = Buffer.from(encoded, 'base64');
    if (data.toString('base64') !== encoded || data.length < 12 || data[0] !== 0xff || data[1] !== 0xd8
        || data[data.length - 2] !== 0xff || data[data.length - 1] !== 0xd9) return false;
    // Bound decoded dimensions as well as compressed bytes; never forward image bombs.
    let offset = 2;
    while (offset + 3 < data.length) {
        if (data[offset++] !== 0xff) return false;
        while (data[offset] === 0xff) offset++;
        const marker = data[offset++];
        if (marker === 0xda || marker === 0xd9) return false;
        if (marker >= 0xd0 && marker <= 0xd7) continue;
        if (offset + 2 > data.length) return false;
        const length = data.readUInt16BE(offset);
        if (length < 2 || offset + length > data.length) return false;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (length < 8) return false;
            const height = data.readUInt16BE(offset + 3); const width = data.readUInt16BE(offset + 5);
            return width > 0 && height > 0 && { width, height };
        }
        offset += length;
    }
    return false;
}

function validVideoChunk(value: any, maxWidth: number, maxHeight: number) {
    if (value.codec !== 'vp8' || typeof value.key !== 'boolean' || !Number.isSafeInteger(value.frame) || value.frame < 0
        || value.ticket === undefined || value.data.length < 4 || value.data.length > (value.type === 'screen' && value.key ? 128 : 64) * 1024
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) return false;
    const data = Buffer.from(value.data, 'base64');
    if (data.length < 3 || data.toString('base64') !== value.data || value.key !== ((data[0] & 1) === 0)) return false;
    if (!value.key) return true;
    if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return false;
    const width = data.readUInt16LE(6) & 0x3fff;
    const height = data.readUInt16LE(8) & 0x3fff;
    return width > 0 && height > 0 && width <= maxWidth && height <= maxHeight;
}

// Only bounded, single-image PNG tiles from the negotiated sharp stream.
export function pngTileDimensions(value: string, maxLength = 48 * 1024, maxWidth = 1920, maxHeight = 1080) {
    const prefix = 'data:image/png;base64,';
    if (!value.startsWith(prefix) || value.length > maxLength) return false;
    const encoded = value.slice(prefix.length);
    const data = Buffer.from(encoded, 'base64');
    if (data.length < 57 || data.toString('base64') !== encoded || data.readUInt32BE(0) !== 0x89504e47
        || data.readUInt32BE(4) !== 0x0d0a1a0a || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') return false;
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (!width || !height || width > maxWidth || height > maxHeight || data[26] || data[27] || data[28] > 1) return false;
    let hasPixels = false;
    for (let offset = 33; offset + 12 <= data.length;) {
        const length = data.readUInt32BE(offset), kind = data.toString('ascii', offset + 4, offset + 8);
        offset += length + 12;
        if (offset > data.length || ['IHDR', 'acTL', 'fcTL', 'fdAT'].includes(kind)) return false;
        if (kind === 'IDAT' && length > 0) hasPixels = true;
        if (kind === 'IEND') return length === 0 && offset === data.length && hasPixels && { width, height };
    }
    return false;
}

// Permit one lossless image, optionally preceded by the colour profile that
// Chrome includes for a canvas. Validate both advertised image sizes.
export function webpDimensions(value: string, maxLength = 48 * 1024, maxWidth = 1920, maxHeight = 1080, allowLossy = false) {
    const prefix = 'data:image/webp;base64,';
    if (!value.startsWith(prefix) || value.length > maxLength) return false;
    const encoded = value.slice(prefix.length), data = Buffer.from(encoded, 'base64');
    if (data.length < 26 || data.toString('base64') !== encoded || data.toString('ascii', 0, 4) !== 'RIFF'
        || data.readUInt32LE(4) !== data.length - 8 || data.toString('ascii', 8, 12) !== 'WEBP') return false;
    let width = 0, height = 0, hasProfile = false, hasAlpha = false;
    for (let offset = 12; offset + 8 <= data.length;) {
        const kind = data.toString('ascii', offset, offset + 4), length = data.readUInt32LE(offset + 4);
        const start = offset + 8, end = start + length + (length % 2);
        if (end > data.length) return false;
        if (kind === 'VP8X' && offset === 12 && length === 10 && !(data[start] & ~0x30)) {
            width = data.readUIntLE(start + 4, 3) + 1; height = data.readUIntLE(start + 7, 3) + 1;
        } else if (kind === 'ICCP' && width && !hasProfile) {
            hasProfile = true;
        } else if (allowLossy && kind === 'ALPH' && width && !hasAlpha && length) {
            hasAlpha = true;
        } else if (allowLossy && kind === 'VP8 ' && length >= 10 && end === data.length && !(data[start] & 1)
            && data.readUIntBE(start + 3, 3) === 0x9d012a) {
            const w = data.readUInt16LE(start + 6) & 0x3fff, h = data.readUInt16LE(start + 8) & 0x3fff;
            return w > 0 && h > 0 && w <= maxWidth && h <= maxHeight && (!width || (w === width && h === height)) && { width: w, height: h };
        } else if (kind === 'VP8L' && !hasAlpha && length >= 6 && end === data.length && data[start] === 0x2f) {
            const bits = data.readUInt32LE(start + 1), w = (bits & 0x3fff) + 1, h = ((bits >>> 14) & 0x3fff) + 1;
            return !(bits >>> 29) && (!width || (w === width && h === height))
                && w <= maxWidth && h <= maxHeight && { width: w, height: h };
        } else return false;
        offset = end;
    }
    return false;
}

function validScrollTile(tile: any, image: { width: number; height: number }) {
    const { scroll, extras = [] } = tile;
    const inside = (rect: any) => rect && ['x', 'y', 'w', 'h'].every(k => Number.isSafeInteger(rect[k]))
        && rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0
        && rect.x + rect.w <= tile.width && rect.y + rect.h <= tile.height;
    if (!inside(scroll) || Object.keys(scroll).length !== 5 || !Number.isSafeInteger(scroll.dy)
        || !scroll.dy || Math.abs(scroll.dy) >= scroll.h || tile.base === undefined) return false;
    if (!Array.isArray(extras) || extras.length > 16 || extras.some(r => !inside(r) || Object.keys(r).length !== 4)) return false;
    const exposed = Math.abs(scroll.dy);
    return tile.x === scroll.x && tile.y === scroll.y + (scroll.dy < 0 ? scroll.h - exposed : 0)
        && image.width === Math.max(scroll.w, ...extras.map(r => r.w)) && image.height === extras.reduce((h, r) => h + r.h, exposed);
}

function validTileImage(tile: any, image: { width: number; height: number }, sharp: boolean) {
    const part = tile.piece;
    if (part !== undefined) {
        if (!sharp || tile.base === undefined || !part || typeof part !== 'object'
            || Object.keys(part).length !== 3 || ![part.y, part.w, part.h].every(Number.isSafeInteger)
            || part.y < 0 || part.w !== image.width || part.h > 1080 || part.y + image.height > part.h) return false;
        image = { width: part.w, height: part.h };
    }
    if (tile.scroll !== undefined) return sharp && validScrollTile(tile, image);
    return tile.extras === undefined && tile.x + image.width <= tile.width && tile.y + image.height <= tile.height;
}

const qualityTriggers = ['sample', 'audio-continuous', 'audio-intermittent', 'audio-stalled', 'video-continuous',
    'video-missing', 'connect-timeout', 'disconnected', 'transport-failed', 'negotiation-failed', 'unsupported'] as const;
const metricLimits = { lossPct: 100, concealPct: 100, jitterMs: 60000, bufferMs: 60000, badMs: 30000, windowMs: 30000 };
const screenReasons = ['unsupported', 'connect-timeout', 'disconnected', 'negotiation-failed', 'video-missing', 'video-loss', 'transport-failed'] as const;
export type ScreenPublisher = 'teacher' | 'student';
export type ScreenFallbackReason = typeof screenReasons[number];
const screenDimensionKeys = ['width', 'height', 'captureWidth', 'captureHeight'] as const;
const screenMetricBounds = { width: 16384, height: 16384, captureWidth: 16384, captureHeight: 16384,
    rttMs: 60000, fps: 240, lossPct: 100, jitterMs: 60000, badMs: 30000 };
const screenLimitReasons = ['none', 'cpu', 'bandwidth', 'other'] as const;
const setupStages = ['waiting-offer', 'making-offer', 'waiting-answer', 'making-answer', 'checking-path', 'securing-path'] as const;
const candidateScopes = ['none', 'host', 'mapped'] as const;
export interface DirectSetupEvidence {
    stage: typeof setupStages[number];
    localCandidates: typeof candidateScopes[number];
    remoteCandidates: typeof candidateScopes[number];
    elapsedMs: number;
    checks?: { atMs: number; measured: number; sent: number; answered: number; received?: number };
}
function validSetup(v: any) {
    const checks = v?.checks;
    return v && typeof v === 'object' && !Array.isArray(v)
        && Object.keys(v).every(key => ['stage', 'localCandidates', 'remoteCandidates', 'elapsedMs', 'checks'].includes(key))
        && setupStages.includes(v.stage) && candidateScopes.includes(v.localCandidates) && candidateScopes.includes(v.remoteCandidates)
        && boundedInteger(v.elapsedMs, 86400000)
        && (checks === undefined || (checks && typeof checks === 'object' && !Array.isArray(checks)
            && Object.keys(checks).every(key => ['atMs', 'measured', 'sent', 'answered', 'received'].includes(key))
            && boundedInteger(checks.atMs, v.elapsedMs) && boundedInteger(checks.measured, 65535) && checks.measured > 0
            && boundedInteger(checks.sent, checks.measured) && boundedInteger(checks.answered, checks.measured)
            && (checks.received === undefined || boundedInteger(checks.received, checks.measured))));
}
export type ScreenDiagnostics = Partial<Record<keyof typeof screenMetricBounds, number>> & {
    limitation?: typeof screenLimitReasons[number]; setup?: DirectSetupEvidence;
};
const progressFields = [...screenDimensionKeys, 'rttMs', 'limitation'];
const fallbackFields = [...progressFields, 'fps', 'lossPct', 'jitterMs', 'badMs', 'setup'];

function validScreenDiagnostics(value: any) {
    return Object.entries(screenMetricBounds).every(([key, maximum]) => value[key] === undefined
        || Number.isSafeInteger(value[key]) && value[key] <= maximum && value[key] >= (screenDimensionKeys.some(k => k === key) ? 1 : 0))
        && (value.limitation === undefined || screenLimitReasons.includes(value.limitation))
        && (value.setup === undefined || validSetup(value.setup));
}

export function screenFallbackDiagnostics(value: ScreenDiagnostics): ScreenDiagnostics {
    return Object.fromEntries(fallbackFields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}
export type LessonQualityEvidence = {
    trigger: typeof qualityTriggers[number]; setup?: DirectSetupEvidence; audioCodec?: 'red' | 'opus';
} & Partial<Record<keyof typeof metricLimits, number>>;
const diagnosticScreenModes = ['off', 'pending', 'preview', 'detail', 'trtc', 'snapshot'] as const;
type DiagnosticScreen = { mode: typeof diagnosticScreenModes[number], kbps?: number };
interface EndpointMetrics {
    audioSendKbps?: number; cameraSendKbps?: number; cameraReliefKbps?: number; rttMs?: number; recentMinRttMs?: number; pathProtocol?: 'udp' | 'tcp';
    teacherScreen?: DiagnosticScreen; studentScreen?: DiagnosticScreen;
}
export type LessonEndpointReport = EndpointMetrics & { targetStreamId: string, ageMs: number };
export type LessonEndpointReading = EndpointMetrics & { at: Date };
export interface LessonAudioDiagnostics {
    id: string;
    at: Date;
    teacher?: LessonEndpointReading;
    student?: LessonEndpointReading;
}

function boundedInteger(value: unknown, max: number) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function validDiagnosticScreen(s: any) {
    return s && typeof s === 'object' && !Array.isArray(s) && diagnosticScreenModes.includes(s.mode)
        && Object.keys(s).every(k => ['mode', 'kbps'].includes(k))
        && (s.kbps === undefined || boundedInteger(s.kbps, 1000000) && (s.mode !== 'off' || s.kbps === 0));
}

function validEndpointReport(v: any) {
    return v && typeof v === 'object' && !Array.isArray(v) && lessonId(v.targetStreamId) && boundedInteger(v.ageMs, 15000)
        && Object.keys(v).every(k => ['targetStreamId', 'ageMs', 'audioSendKbps', 'cameraSendKbps', 'cameraReliefKbps', 'rttMs', 'recentMinRttMs', 'pathProtocol', 'teacherScreen', 'studentScreen'].includes(k))
        && [v.audioSendKbps, v.cameraSendKbps, v.cameraReliefKbps, v.rttMs, v.teacherScreen, v.studentScreen].some(item => item !== undefined)
        && (v.audioSendKbps === undefined || boundedInteger(v.audioSendKbps, 1000000))
        && (v.cameraSendKbps === undefined || boundedInteger(v.cameraSendKbps, 1000000))
        && (v.cameraReliefKbps === undefined || boundedInteger(v.cameraReliefKbps, 1000000) && v.cameraReliefKbps > 0)
        && (v.rttMs === undefined || boundedInteger(v.rttMs, 60000))
        && (v.recentMinRttMs === undefined || boundedInteger(v.recentMinRttMs, 60000) && v.recentMinRttMs <= v.rttMs)
        && (v.pathProtocol === undefined || ['tcp', 'udp'].includes(v.pathProtocol))
        && (v.teacherScreen === undefined || validDiagnosticScreen(v.teacherScreen))
        && (v.studentScreen === undefined || validDiagnosticScreen(v.studentScreen));
}

function validEvidence(value: any): value is LessonQualityEvidence {
    return !!value && typeof value === 'object' && !Array.isArray(value) && qualityTriggers.includes(value.trigger)
        && (value.setup === undefined || (['connect-timeout', 'negotiation-failed', 'transport-failed', 'disconnected'].includes(value.trigger) && validSetup(value.setup)))
        && (value.audioCodec === undefined || ((value.trigger === 'sample' || value.trigger.startsWith('audio-'))
            && ['red', 'opus'].includes(value.audioCodec)))
        && Object.keys(value).every(key => key === 'trigger' || key === 'setup' || key === 'audioCodec' || (Object.hasOwn(metricLimits, key)
            && Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= metricLimits[key as keyof typeof metricLimits]))
        && !(value.badMs > value.windowMs);
}

function validAvSignal(value: any) {
    if (typeof value.attempt !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(value.attempt)) return false;
    if (value.kind !== 'media' && ('speaking' in value || 'speechCheck' in value || 'protectVoice' in value || 'checkVoiceUplink' in value || 'cameraLossRelief' in value)) return false;
    if (value.kind === 'offer' || value.kind === 'answer') {
        return typeof value.sdp === 'string' && /^v=0\r?\n/.test(value.sdp) && value.sdp.length <= 65536
            && !('candidate' in value || 'audio' in value || 'video' in value);
    }
    if (value.kind === 'media') return typeof value.audio === 'boolean' && typeof value.video === 'boolean'
        && (value.protectVoice === undefined || value.protectVoice === true)
        && (value.checkVoiceUplink === undefined || value.checkVoiceUplink === true && value.protectVoice === undefined)
        && (value.cameraLossRelief === undefined || value.cameraLossRelief === true)
        && (value.speaking === undefined || typeof value.speaking === 'boolean')
        && (value.speechCheck === undefined || value.speechCheck === true && value.speaking === undefined)
        && !('candidate' in value || 'sdp' in value);
    const c = value.candidate;
    return value.kind === 'ice' && !('sdp' in value || 'audio' in value || 'video' in value)
        && c && typeof c === 'object' && !Array.isArray(c)
        && Object.keys(c).every(k => ['candidate', 'sdpMLineIndex', 'sdpMid', 'usernameFragment'].includes(k))
        && typeof c.candidate === 'string' && c.candidate.length <= 2048
        && (c.sdpMid == null || typeof c.sdpMid === 'string' && c.sdpMid.length <= 128)
        && (c.sdpMLineIndex == null || Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 65535)
        && (c.usernameFragment == null || typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 256);
}

/** Desktop ink is image space only. No DOM locators, CSS, or navigation commands. */
function validScreenMark(mark: any) {
    if (!mark || Object.keys(mark).some(k => !['width', 'height', 'packet'].includes(k))
        || ![mark.width, mark.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1280)) return false;
    const p = mark.packet;
    const coordinate = (n: number, max: number) => Number.isFinite(n) && n >= 0 && n <= max;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['strokeId', 'sequence', 'phase', 'points', 'note'].includes(k))
        || !lessonId(p.strokeId) || !Number.isSafeInteger(p.sequence) || p.sequence < 0 || p.sequence > 4096
        || !['start', 'move', 'end', 'note', 'delete'].includes(p.phase) || (p.phase === 'start' && p.sequence !== 0)
        || !Array.isArray(p.points) || p.points.length > 32 || (['start', 'move'].includes(p.phase) && !p.points.length)
        || !p.points.every(a => Array.isArray(a) && a.length === 2 && coordinate(a[0], mark.width) && coordinate(a[1], mark.height))) return false;
    if (p.phase !== 'note') return p.note === undefined && (p.phase !== 'delete' || p.points.length === 0);
    const n = p.note;
    return p.points.length === 0 && !!n && !Object.keys(n).some(k => !['text', 'x', 'y', 'width', 'height'].includes(k))
        && typeof n.text === 'string' && n.text.length <= 1000 && coordinate(n.x, mark.width) && coordinate(n.y, mark.height)
        && Number.isFinite(n.width) && n.width >= 36 && n.width <= 960 && Number.isFinite(n.height) && n.height >= 36 && n.height <= 800;
}

export function validateLessonMessage(value: any) {
    const invalid = () => { throw new LessonError('INVALID_MESSAGE', '课堂消息格式不正确。'); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    const fields: Record<string, string[]> = {
        join: ['type', 'lessonId', 'tabId', 'trtc', 'p2p'], pulse: ['type', 'display', 'usage', 'quality', 'screenDirect', 'screenPreviewDirect', 'endpoint'],
        'av-signal': ['type', 'lessonId', 'targetStreamId', 'attempt', 'kind', 'sdp', 'candidate', 'audio', 'video', 'speaking', 'speechCheck', 'protectVoice', 'checkVoiceUplink', 'cameraLossRelief'],
        'av-fallback': ['type', 'lessonId', 'targetStreamId', 'reason', 'evidence', 'ageMs', 'endpoint'],
        'screen-signal': ['type', 'lessonId', 'targetStreamId', 'publisher', 'screenId', 'attempt', 'kind', 'sdp', 'candidate', 'frames', 'stressed', ...progressFields],
        'screen-fallback': ['type', 'lessonId', 'targetStreamId', 'publisher', 'screenId', 'reason', ...fallbackFields],
        'teacher-screen': ['type', 'lessonId', 'targetStreamId', 'sharing', 'screenId'],
        video: ['type', 'lessonId', 'seq', 'data', 'ticket', 'codec', 'key', 'frame'],
        'camera-window': ['type', 'lessonId', 'seq', 'level', 'seen', 'codec', 'key'], audio: ['type', 'lessonId', 'seq', 'data', 'ticket'],
        'screen-window': ['type', 'lessonId', 'seq', 'level', 'seen', 'codec', 'key', 'repair'],
        screen: ['type', 'lessonId', 'seq', 'data', 'ticket', 'tile', 'codec', 'key', 'frame', 'sharp'],
        'screen-snapshot': ['type', 'lessonId', 'seq', 'data'],
        'screen-mark': ['type', 'lessonId', 'targetStreamId', 'requestId', 'mark'],
        'screen-view': ['type', 'lessonId', 'watching', 'flow', 'mode', 'tiles', 'sharp', 'snapshots', 'screenId'],
        'screen-state': ['type', 'lessonId', 'state', 'flow', 'sharp', 'snapshots', 'requestId'],
    };
    if (!Object.hasOwn(fields, value.type) || Object.keys(value).some((key) => !fields[value.type].includes(key))) invalid();
    if (value.screenDirect !== undefined && value.screenDirect !== true) invalid();
    if (value.screenPreviewDirect !== undefined && (value.screenPreviewDirect !== true || value.screenDirect !== true)) invalid();
    if (value.screenId !== undefined && (!lessonId(value.screenId) || value.type === 'teacher-screen' && !value.sharing
        || value.type === 'screen-view' && (!value.watching || !(value.mode === 'detail' || value.mode === 'preview' && value.snapshots === true)))) invalid();
    if (['screen-signal', 'screen-fallback'].includes(value.type)) {
        if (!lessonId(value.lessonId) || !lessonId(value.targetStreamId) || !lessonId(value.screenId)
            || !['teacher', 'student'].includes(value.publisher) || !validScreenDiagnostics(value)) invalid();
        if (value.type === 'screen-fallback') {
            if (!screenReasons.includes(value.reason)) invalid();
        } else if (value.kind !== 'progress' && progressFields.some(key => value[key] !== undefined)) {
            invalid();
        } else if (value.kind === 'progress' || value.kind === 'pressure') {
            if (typeof value.attempt !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(value.attempt) || 'sdp' in value || 'candidate' in value
                || (value.kind === 'progress' ? !Number.isSafeInteger(value.frames) || value.frames < 0 || 'stressed' in value
                    : typeof value.stressed !== 'boolean' || 'frames' in value)) invalid();
        } else if (!['offer', 'answer', 'ice'].includes(value.kind) || !validAvSignal(value) || 'frames' in value || 'stressed' in value
            || value.sdp && /^m=(?!video )/m.test(value.sdp)) invalid();
    }
    if (value.quality !== undefined) {
        const q = value.quality;
        if (!q || typeof q !== 'object' || Array.isArray(q) || Object.keys(q).some(k => !['targetStreamId', 'evidence', 'ageMs', 'endpoint'].includes(k))
            || !lessonId(q.targetStreamId) || (q.ageMs !== undefined && !boundedInteger(q.ageMs, 86400000))
            || (q.endpoint !== undefined && (!validEndpointReport(q.endpoint) || q.endpoint.targetStreamId !== q.targetStreamId))
            || !validEvidence(q.evidence) || q.evidence.trigger !== 'sample') invalid();
    }
    if (value.endpoint !== undefined && (!validEndpointReport(value.endpoint)
        || value.type === 'av-fallback' && value.endpoint.targetStreamId !== value.targetStreamId)) invalid();
    if (value.ageMs !== undefined && !boundedInteger(value.ageMs, 86400000)) invalid();
    if (value.evidence !== undefined && (!validEvidence(value.evidence) || value.evidence.trigger === 'sample')) invalid();
    if (value.usage !== undefined) {
        const u = value.usage;
        if (!u || typeof u !== 'object' || Array.isArray(u)
            || Object.keys(u).some(k => !['directAv', 'trtcAv', 'trtcScreen', 'trtcJoined', 'trtcCameraPixels', 'trtcScreenPixels',
                'directTeacherScreen', 'directStudentScreen'].includes(k))
            || ['directTeacherScreen', 'directStudentScreen'].some(k => u[k] !== undefined && typeof u[k] !== 'boolean')
            || ![u.directAv, u.trtcAv, u.trtcScreen, u.trtcJoined].every((flag) => typeof flag === 'boolean')
            || ![u.trtcCameraPixels, u.trtcScreenPixels].every((pixels) => Number.isSafeInteger(pixels) && pixels >= -1 && pixels <= 134217728)
            || (!u.trtcJoined && (u.trtcAv || u.trtcScreen))
            || (!u.trtcAv && u.trtcCameraPixels !== 0) || (!u.trtcScreen && u.trtcScreenPixels !== 0)) invalid();
    }
    if (value.display !== undefined) {
        const d = value.display;
        if (!d || typeof d !== 'object' || Object.keys(d).length !== 4
            || ![d.duration, d.frames, d.stalls, d.longest].every(n => Number.isSafeInteger(n) && n >= 0)
            || d.duration < 25000 || d.duration > 90000 || d.longest > d.duration
            || d.frames > d.duration / 4 || d.stalls > d.duration / 250 + 1) invalid();
    }
    if (value.type === 'teacher-screen' && (!lessonId(value.lessonId) || !lessonId(value.targetStreamId) || typeof value.sharing !== 'boolean')) invalid();
    if (value.type === 'screen-mark' && (!lessonId(value.lessonId) || !lessonId(value.targetStreamId)
        || !Number.isSafeInteger(value.requestId) || value.requestId <= 0 || !validScreenMark(value.mark))) invalid();
    if (value.type === 'join' && (!lessonId(value.lessonId) || !lessonId(value.tabId)
        || (value.trtc !== undefined && typeof value.trtc !== 'boolean')
        || (value.p2p !== undefined && typeof value.p2p !== 'boolean') || (value.p2p && !value.trtc))) invalid();
    if (['av-signal', 'av-fallback'].includes(value.type) && (!lessonId(value.lessonId) || !lessonId(value.targetStreamId))) invalid();
    if (value.type === 'av-signal' && !validAvSignal(value)) invalid();
    if (value.type === 'av-fallback' && value.reason !== undefined
        && (typeof value.reason !== 'string' || value.reason.length > 128)) invalid();
    if (['camera-window', 'screen-window'].includes(value.type) && (!lessonId(value.lessonId) || !Number.isSafeInteger(value.seq) || value.seq <= 0
        || !Number.isInteger(value.level) || value.level < 0 || value.level > 3
        || (value.seen !== undefined && (!Number.isSafeInteger(value.seen) || value.seen < 0)))) invalid();
    if (value.ticket !== undefined && (!Number.isSafeInteger(value.ticket) || value.ticket <= 0)) invalid();
    if (value.flow !== undefined && (value.flow !== true || !(value.watching === true || value.state === 'sharing'))) invalid();
    if (['screen-view', 'screen-state'].includes(value.type) && !lessonId(value.lessonId)) invalid();
    if (value.mode !== undefined && (value.type !== 'screen-view' || value.watching !== true || !['preview', 'detail'].includes(value.mode))) invalid();
    if (value.type === 'screen-view' && typeof value.watching !== 'boolean') invalid();
    if (value.type === 'screen-state' && (!['requested', 'sharing', 'stopped', 'declined'].includes(value.state)
        || (value.state === 'requested' && value.requestId === undefined)
        || (value.requestId !== undefined && (!Number.isSafeInteger(value.requestId) || value.requestId < 1)))) invalid();
    if (value.snapshots !== undefined && (value.snapshots !== true || (value.type === 'screen-view'
        ? !value.watching || value.mode !== 'preview' : value.state !== 'sharing'))) invalid();
    if (['video', 'audio', 'screen', 'screen-snapshot'].includes(value.type) && (!lessonId(value.lessonId) || !Number.isSafeInteger(value.seq)
        || value.seq < 0 || typeof value.data !== 'string')) invalid();
    if (value.type === 'screen-snapshot') {
        const image = value.data.length <= 64 * 1024 && jpegDimensions(value.data);
        if (!image || image.width > 640 || image.height > 400) invalid();
        return image;
    }
    if (['camera-window', 'screen-window'].includes(value.type) && ((value.codec !== undefined && value.codec !== 'vp8')
        || (value.key !== undefined && (value.key !== true || value.codec !== 'vp8')))) invalid();
    if (value.repair !== undefined && typeof value.repair !== 'boolean') invalid();
    if (value.tiles !== undefined && (value.tiles !== true || value.mode !== 'detail' || value.flow !== true)) invalid();
    if (value.sharp !== undefined && (value.sharp !== true
        || (value.type === 'screen-view' && value.tiles !== true)
        || (value.type === 'screen-state' && (value.state !== 'sharing' || value.flow !== true))
        || (value.type === 'screen' && !value.tile))) invalid();
    if (['video', 'screen'].includes(value.type) && value.codec !== undefined) {
        const screen = value.type === 'screen';
        if (value.tile !== undefined || !validVideoChunk(value, screen ? 1920 : 960, screen ? 1080 : 540)) invalid();
    } else if (value.type === 'video' || value.type === 'screen') {
        const size = (value.sharp && (pngTileDimensions(value.data) || webpDimensions(value.data))) || jpegDimensions(value.data);
        const screen = value.type === 'screen';
        if (!size || size.width > (screen ? 1920 : 1280) || size.height > (screen ? 1080 : 720)
            || value.key !== undefined || value.frame !== undefined) invalid();
        if (value.tile !== undefined) {
            const tile = value.tile;
            if (!tile || typeof tile !== 'object' || Array.isArray(tile) || Object.keys(tile).some(k => !['x', 'y', 'width', 'height', 'base', 'scroll', 'extras', 'piece'].includes(k))
                || (tile.base !== undefined && (!Number.isSafeInteger(tile.base) || tile.base < 0 || tile.base >= value.seq))
                || !['x', 'y', 'width', 'height'].every(k => Number.isSafeInteger(tile[k]))
                || value.ticket === undefined || value.data.length > 48 * 1024 || tile.x < 0 || tile.y < 0
                || tile.width > 1920 || tile.height > 1080 || !size || !validTileImage(tile, size, value.sharp === true)) invalid();
        }
        return size;
    }
    if (value.type === 'audio' && (value.data.length !== 856 || !/^[A-Za-z0-9+/]{854}==$/.test(value.data)
        || Buffer.from(value.data, 'base64').length !== 640 || Buffer.from(value.data, 'base64').toString('base64') !== value.data)) invalid();
}

/** Account notifications never accept a media join, recipient or room ID. */
export function validateLessonNotificationMessage(value: any) {
    const invalid = () => { throw new LessonError('INVALID_MESSAGE', '课堂通知消息格式不正确。'); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    const fields = value.type === 'subscribe' ? ['type', 'expectedUid'] : value.type === 'pulse' ? ['type'] : null;
    if (!fields || Object.keys(value).some((key) => !fields.includes(key))) invalid();
    if (value.type === 'subscribe' && (!Number.isSafeInteger(value.expectedUid) || value.expectedUid <= 1)) invalid();
}

/** Separate budgets keep a camera burst from delaying audio and heartbeat. */
export class LessonRateLimit {
    private audio = { tokens: 8, at: 0 };
    private video = { tokens: 3, at: 0 };
    private bytes = { tokens: 512 * 1024, at: 0 };
    private screen = { tokens: 3, at: 0 };
    private screenBytes = { tokens: 512 * 1024, at: 0 };
    private lastWindow = { 'camera-window': -Infinity, 'screen-window': -Infinity };
    private lastSnapshot = -Infinity;
    private ink = { tokens: 45, at: 0 };
    private controls: number[] = [];
    private signals: Record<string, { at: number; length: number }[]> = { 'av-signal': [], 'screen-signal': [] };
    accept(type: string, length = 0, now = Date.now(), detailedScreen = false) {
        if (type === 'av-signal' || type === 'screen-signal') {
            const recent = this.signals[type].filter(signal => now - signal.at < 10000);
            this.signals[type] = recent;
            // Trickle ICE delivers a burst of candidates on multihomed devices.
            const lanes = type === 'screen-signal' ? 2 : 1;
            if (recent.length >= 96 * lanes || recent.reduce((sum, signal) => sum + signal.length, length) > 256 * 1024 * lanes) return false;
            recent.push({ at: now, length });
            return true;
        }
        if (type === 'screen-mark') {
            // Pointer moves are batched per animation frame. Keep a separate budget from lesson controls.
            this.ink.tokens = Math.min(45, this.ink.tokens + Math.max(0, now - this.ink.at) * .12);
            this.ink.at = now;
            if (this.ink.tokens < 1) return false;
            this.ink.tokens--;
            return true;
        }
        if (type === 'screen-snapshot') {
            // The sender captures every five seconds. Allow small network/timer variations.
            if (now - this.lastSnapshot < 4500) return false;
            this.lastSnapshot = now;
            return true;
        }
        if (type === 'camera-window' || type === 'screen-window') {
            if (now - this.lastWindow[type] < 125) return false;
            this.lastWindow[type] = now; return true;
        }
        if (type === 'audio' || type === 'video' || type === 'screen') {
            const bucket = this[type]; const rate = type === 'audio' ? .03 : type === 'screen' ? (detailedScreen ? .03 : .012) : .04;
            bucket.tokens = Math.min(type === 'audio' ? 8 : 3, bucket.tokens + Math.max(0, now - bucket.at) * rate);
            bucket.at = now;
            if (bucket.tokens < 1) return false;
            if (type === 'video' || type === 'screen') {
                const bytes = type === 'screen' ? this.screenBytes : this.bytes;
                const byteRate = type === 'screen' ? (detailedScreen ? 1152 : 768) * 1024 : 3 * 1024 * 1024;
                bytes.tokens = Math.min(512 * 1024, bytes.tokens + Math.max(0, now - bytes.at) * byteRate / 1000);
                bytes.at = now;
                if (bytes.tokens < length) return false;
                bytes.tokens -= length;
            }
            bucket.tokens--;
            return true;
        }
        this.controls = this.controls.filter((at) => now - at < 10000);
        if (this.controls.length >= 35) throw new LessonError('RATE_LIMIT', '操作太快，请稍后重试。');
        this.controls.push(now); return true;
    }
}
