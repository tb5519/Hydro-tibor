import moment from 'moment-timezone';
import { ValidationError } from '../error';
import type { DirectSetupEvidence, LessonAudioDiagnostics, LessonEndpointReading, LessonQualityEvidence, ScreenFallbackReason } from '../lib/lesson';
import { REPORT_ZONE } from '../lib/platform_lesson_usage';
import { type Lesson, type LessonAvFallback, rooms } from './lesson';
import {
    type LessonQualityCheckpoint, type LessonScreenFallback, mediaQuality, mediaUsage, screenFallbacks,
} from './lesson_media_usage';

const LESSONS_PER_PAGE = 8;
const CHECKPOINTS_PER_PAGE = 20;
type TraceRoom = Pick<Lesson, '_id' | 'title' | 'teacherName' | 'studentName' | 'teacherUid' | 'studentUid' | 'avFallback'>;

function pageNumber(value: unknown) {
    if (value === undefined) return 1;
    if (typeof value !== 'string' || !/^[1-9]\d{0,5}$/.test(value)) throw new ValidationError('page');
    return Number(value);
}

const reasons: Record<LessonAvFallback['reason'], string> = {
    unsupported: '浏览器不支持课堂直连', timeout: '直连超时', failed: '直连建立或传输失败',
    quality: '直连质量下降', compatibility: '参与端未启用直连', unspecified: '客户端未提供具体原因',
};
const triggers: Record<LessonQualityEvidence['trigger'], string> = {
    sample: '接收端检测到声音异常', 'audio-continuous': '声音持续卡顿', 'audio-intermittent': '声音反复卡顿',
    'audio-stalled': '对方讲话时未收到声音', 'video-continuous': '摄像头画面持续卡顿', 'video-missing': '未收到摄像头画面',
    'connect-timeout': '首次直连超时', disconnected: '直连中断后未及时恢复', 'transport-failed': '直连传输失败',
    'negotiation-failed': '双方未能协商建立直连', unsupported: '浏览器不支持课堂直连',
};
const screenReasons: Record<ScreenFallbackReason, string> = {
    unsupported: '浏览器或课堂版本未启用屏幕直连', 'connect-timeout': '屏幕直连建立超时', disconnected: '屏幕直连中断',
    'negotiation-failed': '未能建立屏幕直连', 'video-missing': '未收到新的屏幕画面', 'video-loss': '持续丢包影响屏幕画面',
    'transport-failed': '屏幕直连传输失败',
};
const localTime = (date: Date) => moment(date).tz(REPORT_ZONE).format('MM-DD HH:mm:ss');

function setupDetails(setup?: DirectSetupEvidence) {
    if (!setup) return [];
    const stages = { 'making-offer': '准备直连请求', 'waiting-offer': '等对方的直连请求', 'making-answer': '准备直连应答',
        'waiting-answer': '等对方应答', 'checking-path': '双方已交换连接信息，正在检查网络路径', 'securing-path': '网络路径已连通，正在建立加密传输' };
    const candidates = { none: '未见候选地址', host: '仅见本机候选地址', mapped: '已发现映射地址' };
    const details = [`建连经过 ${(setup.elapsedMs / 1000).toFixed(1)} 秒 · ${stages[setup.stage]}`,
        `本端${candidates[setup.localCandidates]} · 对端${candidates[setup.remoteCandidates]}`];
    if (setup.checks) {
        const { atMs, measured, sent, answered, received } = setup.checks;
        const incoming = received === undefined ? '' : `，${received} 条收到过对端发来的探测`;
        details.push(`第 ${(atMs / 1000).toFixed(1)} 秒，本端有统计的 ${measured} 条候选路径中，${sent} 条发过探测，${answered} 条收到过应答${incoming}`);
    }
    return details;
}

function endpointDetails(diagnostics?: LessonAudioDiagnostics) {
    if (!diagnostics) return undefined;
    const modes = { pending: '连接中', preview: '直连小窗', detail: '高清直连', trtc: '腾讯高清', snapshot: '低频截图', off: '未共享' };
    function screenText(screen: LessonEndpointReading['teacherScreen'], direction: string) {
        if (!screen || screen.mode === 'off') return undefined;
        return `${direction}（${modes[screen.mode]}）${screen.kbps === undefined ? '未测得' : `${screen.kbps} kbps`}`;
    }
    return (['teacher', 'student'] as const).map(role => {
        const reading = diagnostics[role];
        const label = role === 'teacher' ? '老师端' : '学员端';
        if (!reading) return { label, summary: '未收到同期采样' };
        const screens = [screenText(reading.teacherScreen, role === 'teacher' ? '发送老师屏幕' : '接收老师屏幕'),
            screenText(reading.studentScreen, role === 'student' ? '发送学员屏幕' : '接收学员屏幕')].filter(Boolean);
        if (reading.teacherScreen?.mode === 'off' && reading.studentScreen?.mode === 'off') screens.push('双方未共享屏幕');
        const bitrate = reading.audioSendKbps === undefined ? '未测得' : `${reading.audioSendKbps} kbps`;
        const camera = reading.cameraSendKbps === undefined ? '' : ` · 摄像头发送 ${reading.cameraSendKbps} kbps`;
        const relief = reading.cameraReliefKbps === undefined ? '' : ` · 摄像头保护上限 ${reading.cameraReliefKbps} kbps`;
        const latency = reading.rttMs === undefined ? '未测得' : `${reading.rttMs} 毫秒`;
        const baseline = reading.recentMinRttMs === undefined ? '' : ` · 同一路径近一分钟最低 ${reading.recentMinRttMs} 毫秒`;
        const protocol = reading.pathProtocol ? ` · ${reading.pathProtocol.toUpperCase()}` : '';
        return { label, time: localTime(reading.at), summary: `语音发送 ${bitrate}${camera}${relief} · 往返延迟 ${latency}${baseline}${protocol}`, screens: screens.join(' · ') };
    });
}

function qualityDetails(role: 'teacher' | 'student', evidence?: LessonQualityEvidence) {
    const receive = evidence && /^(?:audio-|video-|sample$)/.test(evidence.trigger);
    const direction = receive ? (role === 'student' ? '老师 → 学员' : '学员 → 老师') : (role === 'student' ? '学员端' : '老师端');
    const metrics = setupDetails(evidence?.setup);
    if (evidence) {
        if (evidence.badMs !== undefined && evidence.windowMs !== undefined) {
            metrics.push(`最近 ${evidence.windowMs / 1000} 秒内异常 ${evidence.badMs / 1000} 秒`);
        }
        if (evidence.audioCodec) metrics.push(`采样时接收编码 ${evidence.audioCodec === 'red' ? 'RED（冗余音频）' : 'Opus'}`);
        if (evidence.lossPct !== undefined) metrics.push(`丢包率峰值 ${evidence.lossPct}%`);
        if (evidence.concealPct !== undefined) metrics.push(`声音补偿率峰值 ${evidence.concealPct}%`);
        if (evidence.jitterMs !== undefined) metrics.push(`抖动峰值 ${evidence.jitterMs} 毫秒`);
        if (evidence.bufferMs !== undefined) metrics.push(`缓冲延迟峰值 ${evidence.bufferMs} 毫秒`);
    }
    return { direction, metrics };
}

type TimelineEvent = { kind: 'audio-video', fallback: LessonAvFallback, at: Date }
    | (LessonQualityCheckpoint & { kind: 'quality' }) | (LessonScreenFallback & { kind: 'screen' });

async function handoffObservation(room: TraceRoom) {
    const decision = room.avFallback.at;
    const peers = [{ uid: room.teacherUid, label: '老师端' }, { uid: room.studentUid, label: '学员端' }];
    // Use the lesson/participant index for the selected lesson only. A span
    // starts at the first observed heartbeat, not at its subsequent DB write.
    const rows = await mediaUsage.aggregate<{ _id: number, first: Date }>([
        { $match: { lessonId: room._id, uid: { $in: peers.map(p => p.uid) }, trtcAv: true, endAt: { $gt: decision } } },
        { $group: { _id: '$uid', first: { $min: '$startAt' } } },
    ]).toArray();
    if (!rows.length) return '尚无腾讯音视频通道上报';
    const firstByUid = new Map(rows.map(row => [row._id, row.first]));
    const reported = peers.filter(p => firstByUid.has(p.uid)).map(p => p.label);
    const delays = peers.map(({ uid, label }) => {
        if (!firstByUid.has(uid)) return `${label}未上报`;
        const first = firstByUid.get(uid);
        if (!first || !Number.isFinite(+first)) return `${label}时差未知`;
        // A merged span straddling the decision contains no individual pulse
        // timestamps. Neither zero nor the next span's start is a valid delay.
        if (first < decision) return `${label}记录跨越切换时刻，时差未知`;
        const ms = +first - +decision;
        return `${label} ${ms > 0 && ms < 100 ? '不足 0.1' : (ms / 1000).toFixed(1)} 秒`;
    });
    return `${reported.join('、')}已上报腾讯音视频通道。首次上报距切换决定的时差 · ${delays.join(' · ')}（含上报间隔，无法据此判断静音时长）`;
}

function describeEvent(event: TimelineEvent) {
    const at = localTime(event.at);
    if (event.kind === 'quality') return { at, label: '音视频直连采样', endpoints: endpointDetails(event.diagnostics), ...qualityDetails(event.role, event.evidence) };
    if (event.kind === 'audio-video') {
        const { role, evidence, reason } = event.fallback;
        return { at, label: '主音视频切换腾讯', endpoints: endpointDetails(event.fallback.diagnostics),
            reason: triggers[evidence?.trigger] || reasons[reason], ...qualityDetails(role, evidence) };
    }
    const metrics = setupDetails(event.setup);
    if (event.badMs !== undefined) metrics.push(`异常 ${event.badMs / 1000} 秒`);
    if (event.lossPct !== undefined) metrics.push(`丢包率 ${event.lossPct}%`);
    if (event.jitterMs !== undefined) metrics.push(`抖动 ${event.jitterMs} 毫秒`);
    if (event.captureWidth && event.captureHeight) metrics.push(`发送端采集 ${event.captureWidth}×${event.captureHeight}`);
    if (event.width && event.height) metrics.push(`发送端编码 ${event.width}×${event.height}`);
    if (event.fps !== undefined) metrics.push(`接收端解码 ${event.fps} 帧/秒`);
    if (event.rttMs !== undefined) metrics.push(`发送端往返延迟 ${event.rttMs} 毫秒`);
    if (event.limitation) {
        const limiting = { none: '未受限', cpu: '受设备处理速度限制', bandwidth: '受带宽限制', other: '受其他因素限制' };
        metrics.push(`发送端报告编码${limiting[event.limitation]}`);
    }
    const teacherScreen = event.publisher === 'teacher';
    return { at, label: teacherScreen ? '老师屏幕切换腾讯' : '学员屏幕切换腾讯', reason: screenReasons[event.reason],
        direction: teacherScreen ? '老师 → 学员' : '学员 → 老师', reporter: event.role === 'teacher' ? '老师端上报' : '学员端上报', metrics };
}

export async function platformLessonDiagnostics(start: number, end: number,
    query: { incidentPage?: unknown, traceLesson?: unknown, samplePage?: unknown } = {}) {
    const page = pageNumber(query.incidentPage);
    const samplePage = pageNumber(query.samplePage);
    const range = { $gte: new Date(start), $lt: new Date(end) };
    // Group before paginating so a reconnect or a noisy direction cannot duplicate a lesson.
    // All three inputs are date-indexed; only one page of identifiers is returned to Hydro.
    const heads = await rooms.aggregate<{ _id: string, at: Date, sampledAt: Date | null, teacherScreens: number, studentScreens: number }>([
        { $match: { 'avFallback.at': range } }, { $project: { at: '$avFallback.at' } },
        { $unionWith: { coll: mediaQuality.collectionName, pipeline: [
            { $match: { at: range } }, { $project: { _id: '$lessonId', at: 1, sampledAt: '$at' } },
        ] } },
        { $unionWith: { coll: screenFallbacks.collectionName, pipeline: [
            { $match: { at: range } }, { $project: { _id: '$lessonId', at: 1, publisher: 1 } },
        ] } },
        { $group: { _id: '$_id', at: { $max: '$at' }, sampledAt: { $max: '$sampledAt' },
            teacherScreens: { $sum: { $cond: [{ $eq: ['$publisher', 'teacher'] }, 1, 0] } },
            studentScreens: { $sum: { $cond: [{ $eq: ['$publisher', 'student'] }, 1, 0] } } } }, { $sort: { at: -1, _id: 1 } },
        { $skip: (page - 1) * LESSONS_PER_PAGE }, { $limit: LESSONS_PER_PAGE + 1 },
    ]).toArray();
    const slice = heads.slice(0, LESSONS_PER_PAGE);
    const ids = slice.map((r) => r._id);
    const pageRooms = ids.length ? await rooms.find({ _id: { $in: ids } }).project<TraceRoom>({
        title: 1, teacherName: 1, studentName: 1, teacherUid: 1, studentUid: 1, avFallback: 1,
    }).toArray() : [];
    const info = new Map(pageRooms.map((r) => [r._id, r]));
    const entries = slice.map(({ _id: id, at, sampledAt, teacherScreens, studentScreens }) => {
        const room = info.get(id);
        const fallback = room?.avFallback;
        const inRange = fallback && +fallback.at >= start && +fallback.at < end;
        return { id, teacher: room?.teacherName, student: room?.studentName, title: room?.title, time: localTime(at),
            sampledAt: sampledAt && localTime(sampledAt), teacherScreens, studentScreens,
            fallback: inRange ? { at: localTime(fallback.at), ...qualityDetails(fallback.role, fallback.evidence),
                reason: triggers[fallback.evidence?.trigger] || reasons[fallback.reason] } : null };
    });
    const selected = entries.find((r) => r.id === query.traceLesson);
    const filter = { lessonId: selected?.id, at: range };
    const checkpoints = selected ? await rooms.aggregate<TimelineEvent>([
        { $match: { _id: selected.id, 'avFallback.at': range } },
        { $project: { _id: 1, at: '$avFallback.at', fallback: '$avFallback', kind: { $literal: 'audio-video' } } },
        { $unionWith: { coll: mediaQuality.collectionName, pipeline: [
            { $match: filter }, { $set: { kind: 'quality' } },
        ] } },
        { $unionWith: { coll: screenFallbacks.collectionName, pipeline: [
            { $match: filter }, { $set: { kind: 'screen' } },
        ] } },
        { $sort: { at: -1, kind: 1, _id: 1 } }, { $skip: (samplePage - 1) * CHECKPOINTS_PER_PAGE }, { $limit: CHECKPOINTS_PER_PAGE + 1 },
    ]).toArray() : [];
    const observation = selected?.fallback ? await handoffObservation(info.get(selected.id)) : '';
    return { page, hasNext: heads.length > LESSONS_PER_PAGE, entries, selected: selected?.id,
        samplePage, sampleHasNext: checkpoints.length > CHECKPOINTS_PER_PAGE, observation,
        samples: checkpoints.slice(0, CHECKPOINTS_PER_PAGE).map(describeEvent) };
}
