import { createDirectPathMeter, createRtpBitrateMeter, directSetupSnapshot, receivedAudioCodec, sampleSetupChecks } from './rtc_telemetry';

type Kind = 'audio' | 'video';
type Connection = 'connecting' | 'connected' | 'disconnected';
type Fallback = 'unsupported' | 'timeout' | 'failed' | 'quality';

export interface DirectQualityEvidence {
  setup?: ReturnType<typeof directSetupSnapshot>;
  audioCodec?: 'red' | 'opus';
  trigger: 'sample' | 'audio-continuous' | 'audio-intermittent' | 'audio-stalled' | 'video-continuous'
    | 'video-missing' | 'connect-timeout' | 'disconnected' | 'transport-failed' | 'negotiation-failed' | 'unsupported';
  lossPct?: number;
  concealPct?: number;
  jitterMs?: number;
  bufferMs?: number;
  badMs?: number;
  windowMs?: number;
}

type SignalData = { kind: 'offer' | 'answer', sdp: string }
  | { kind: 'ice', candidate: RTCIceCandidateInit }
  | { kind: 'media', audio: boolean, video: boolean, speaking?: boolean, speechCheck?: true, protectVoice?: true, checkVoiceUplink?: true, cameraLossRelief?: true };

export type DirectSignal = SignalData & { attempt: string, targetStreamId: string, streamId?: string };

interface DirectOptions {
  teacher: boolean;
  iceServers: RTCIceServer[];
  send: (signal: DirectSignal) => boolean;
  onRemoteTrack: (kind: Kind, track: MediaStreamTrack | null) => void;
  isCameraVisible?: () => boolean;
  diagnostics?: boolean;
  voiceProtection?: boolean;
  checkVoiceUplink?: boolean;
  cameraLossRelief?: boolean;
  pathDiagnostics?: boolean;
  setupCheckDiagnostics?: boolean;
  setupCheckIncoming?: boolean;
  redundantAudio?: boolean;
  onSlowSetup?: () => void;
  onAudioPressure?: () => void;
  onQuality?: (sample: DirectQualityEvidence) => void;
  onConnection?: (state: Connection) => void;
  onFallback: (reason: Fallback, evidence?: DirectQualityEvidence) => void;
}

const kinds: Kind[] = ['audio', 'video'];
const JOIN_TIMEOUT = 12000;
const DISCONNECTED_GRACE = 5500;
const STATS_INTERVAL = 2000;
const MAX_SAMPLE_GAP = STATS_INTERVAL * 2.5;
const BAD_MEDIA_TIME = 6000;
const NO_VIDEO_TIME = 10000;
const AUDIO_WINDOW = 24000;
const REPEATED_BAD_TIME = 10000;
const SPEECH_CHECK_INTERVAL = 6000;
const VOICE_FEEDBACK_INTERVAL = 6000;
const CAMERA_RELIEF_MS = 12000;
const CAMERA_RELIEF_BPS = 220000;
const CANDIDATE_LIMIT = 64;

// AV and both desktops keep separate lifetimes, but share the same deadlines
// and recovery rules. No retry, duplicate offer or delayed stats can extend them.
export function createDirectPathWatch(start: number, onSlowSetup?: () => void) {
  let prepared = false;
  let firstConnected: number | null = null;
  let disconnectedAt: number | null = null;
  return {
    start,
    get connectedOnce() { return firstConnected !== null; },
    get recovering() { return disconnectedAt !== null; },
    check(connection: RTCPeerConnection, now: number) {
      const ice = connection.iceConnectionState;
      const transport = connection.connectionState;
      if (transport === 'failed' || ice === 'failed') return { state: 'failed' } as const;
      const down = ice === 'disconnected' || transport === 'disconnected';
      if (!down && (transport === 'connected' || ((!transport || transport === 'new') && (ice === 'connected' || ice === 'completed')))) {
        firstConnected ??= now;
        disconnectedAt = null;
        return { state: 'connected', since: firstConnected } as const;
      }
      if (firstConnected === null) {
        if (now - start >= JOIN_TIMEOUT) return { state: 'timeout', since: start } as const;
        if (!prepared && now - start >= 4000) {
          prepared = true;
          // Loading a local module must never delay or initiate a transport change.
          try { onSlowSetup?.(); } catch { /* The normal cloud entry path retries the import. */ }
        }
      }
      if (firstConnected !== null || down) {
        disconnectedAt ??= now;
        if (now - disconnectedAt >= DISCONNECTED_GRACE) return { state: 'lost', since: disconnectedAt } as const;
        return { state: 'recovering' } as const;
      }
      return { state: 'connecting' } as const;
    },
  };
}

export function stunOnly(servers: RTCIceServer[]) {
  return (servers || []).map(({ urls }) => ({
    urls: (Array.isArray(urls) ? urls : [urls]).filter((url) => /^stuns?:/i.test(url)),
  })).filter(({ urls }) => urls.length);
}

export function directCandidate(candidate: RTCIceCandidateInit) {
  return typeof candidate?.candidate === 'string' && candidate.candidate.length > 0
    && !/\btyp\s+relay\b/i.test(candidate.candidate);
}

export function candidateKey(candidate: RTCIceCandidateInit) {
  return JSON.stringify([candidate.sdpMid, candidate.sdpMLineIndex, candidate.candidate]);
}

export function createDirectPeer(servers: RTCIceServer[], awaitingOffer: boolean) {
  const config: RTCConfiguration = { iceServers: stunOnly(servers), bundlePolicy: 'max-bundle' };
  if (awaitingOffer) {
    // Discover a route while the other end creates its offer. The room has already authorized this peer.
    try { return new RTCPeerConnection({ ...config, iceCandidatePoolSize: 1 }); } catch { /* Optional on older browsers. */ }
  }
  return new RTCPeerConnection(config);
}

export function gatheredDirectSdp(connection: RTCPeerConnection | null, initial: string) {
  const gathered = connection?.localDescription?.sdp;
  // Trickle messages still carry the candidates if the updated SDP exceeds the signaling limit.
  return gathered && gathered.length <= 65536 ? gathered : initial;
}

function preferRedundantOpus(connection: RTCPeerConnection) {
  const audio = connection.getTransceivers().find(item => item.receiver.track.kind === 'audio');
  if (!audio?.setCodecPreferences) return;
  try {
    const codecs = RTCRtpReceiver.getCapabilities('audio')?.codecs;
    const isRed = (codec: RTCRtpCodec) => codec.mimeType.toLowerCase() === 'audio/red'
      && codec.clockRate === 48000 && codec.channels === 2;
    const red = codecs?.find(isRed);
    if (red && RTCRtpSender.getCapabilities('audio')?.codecs.some(isRed)) {
      audio.setCodecPreferences([red, ...codecs.filter(codec => codec !== red)]);
    }
  } catch { /* Older browsers keep their native audio preferences. */ }
}

// A mapped candidate can arrive several seconds after local interfaces. Give
// each one its own retry window while leaving signaling capacity for SDP.
export function createDirectCandidateQueue(send: (candidate: RTCIceCandidateInit) => boolean) {
  type Entry = { candidate: RTCIceCandidateInit, mapped: boolean, sends: number, attemptedAt: number };
  const entries = new Map<string, Entry>();
  let announced = false;
  let nextBatch = 0;
  function transmit(entry: Entry, now: number) {
    entry.attemptedAt = now;
    if (send(entry.candidate)) entry.sends++;
  }
  return {
    add(candidate: RTCIceCandidateInit) {
      if (!directCandidate(candidate)) return;
      const key = candidateKey(candidate);
      const mapped = /\btyp\s+(?:srflx|prflx)\b/i.test(candidate.candidate);
      // Leave room for public mappings even if many host interfaces report first.
      if (entries.has(key) || entries.size >= (mapped ? CANDIDATE_LIMIT : CANDIDATE_LIMIT - 4)) return;
      const entry = { candidate, mapped, sends: 0, attemptedAt: -Infinity };
      entries.set(key, entry);
      if (announced) transmit(entry, performance.now());
    },
    afterDescription() {
      if (announced) return;
      announced = true;
      const now = performance.now();
      for (const entry of entries.values()) transmit(entry, now);
    },
    retry(now: number, setupStart?: number) {
      if (!announced || now < nextBatch) return;
      // A new route near the setup deadline needs time for ICE and DTLS, too.
      // Bring forward only its first repeat. Keep both batch and total budgets.
      const late = setupStart !== undefined && now - setupStart >= JOIN_TIMEOUT - 5000;
      const due = [...entries.values()].filter(e => e.sends < 3
        && now - e.attemptedAt >= (late && e.sends <= 1 ? 400 : 2000));
      // Cover a newly discovered interface before repeating older paths from the same class.
      due.sort((a, b) => Number(b.mapped) - Number(a.mapped) || a.sends - b.sends || b.attemptedAt - a.attemptedAt);
      if (!due.length) return;
      nextBatch = now + 1000;
      for (const entry of due.slice(0, 2)) transmit(entry, now);
    },
    reset() { entries.clear(); announced = false; nextBatch = 0; },
  };
}

type InboundStats = RTCInboundRtpStreamStats & { mediaType?: string };

function elapsedCounter(current: InboundStats, previous: InboundStats,
  field: 'packetsLost' | 'packetsReceived' | 'totalSamplesReceived' | 'concealedSamples'
    | 'framesDecoded' | 'framesReceived' | 'totalFreezesDuration' | 'silentConcealedSamples'
    | 'jitterBufferDelay' | 'jitterBufferEmittedCount'): number | undefined {
  if (typeof current[field] !== 'number' || typeof previous[field] !== 'number') return undefined;
  const change = current[field] - previous[field];
  return Number.isFinite(change) && change >= 0 ? change : undefined;
}

type QualityMetrics = Pick<DirectQualityEvidence, 'lossPct' | 'concealPct' | 'jitterMs' | 'bufferMs'>;
type CameraLoss = 'high' | 'stalled';

function bounded(value: number, maximum: number) {
  return Math.min(maximum, Math.max(0, Math.round(value)));
}

// Compare counters from the same SSRC, never totals since the start of class.
function measure(current: InboundStats, previous: InboundStats, seconds: number) {
  const lost = elapsedCounter(current, previous, 'packetsLost') || 0;
  const received = elapsedCounter(current, previous, 'packetsReceived') || 0;
  const loss = lost / Math.max(1, lost + received);
  const jitter = Number(current.jitter) || 0;
  const buffered = elapsedCounter(current, previous, 'jitterBufferDelay') || 0;
  const emitted = elapsedCounter(current, previous, 'jitterBufferEmittedCount') || 0;
  const delay = emitted ? buffered / emitted : 0;
  const metrics: QualityMetrics = {};
  if (typeof current.packetsLost === 'number' && received + lost > 0) metrics.lossPct = bounded(loss * 100, 100);
  if (Number.isFinite(current.jitter)) metrics.jitterMs = bounded(jitter * 1000, 60000);
  if (emitted) metrics.bufferMs = bounded(delay * 1000, 60000);
  const highLoss = lost >= 3 && loss >= 0.12;
  let severe = highLoss || (delay > 0.35 && jitter > 0.12);
  const rtcSeconds = Number.isFinite(current.timestamp) && Number.isFinite(previous.timestamp)
    ? (current.timestamp - previous.timestamp) / 1000 : seconds;
  const validWindow = rtcSeconds >= 1.5 && rtcSeconds <= 5;
  if ((current.kind || current.mediaType) === 'audio') {
    const samples = elapsedCounter(current, previous, 'totalSamplesReceived') || 0;
    const concealed = elapsedCounter(current, previous, 'concealedSamples') || 0;
    const silent = elapsedCounter(current, previous, 'silentConcealedSamples');
    // Silence with Opus DTX can legitimately produce almost no packets.
    const conceal = samples ? Math.max(0, concealed - (silent ?? 0)) / samples : 0;
    if (samples && typeof current.concealedSamples === 'number') metrics.concealPct = bounded(conceal * 100, 100);
    severe ||= conceal > 0.18 || (received > 8 && jitter > 0.15 && loss > 0.04);
    const packetLoss = lost >= 3 && loss >= 0.06;
    const impaired = severe || packetLoss || conceal >= 0.08;
    // A receiver can be playing concealed speech out of a long queue even after its network RTT recovers.
    const audibleDamage = received > 0 && validWindow && silent !== undefined && conceal > 0;
    const concealedSpeech = audibleDamage && conceal >= 0.08;
    const queuedSpeech = concealedSpeech && delay >= 0.25;
    const lostSpeech = concealedSpeech && packetLoss;
    // A deep queue can hide the first lost syllables from the severe threshold.
    // Ask for a sender-side check only. A healthy uplink keeps full video.
    const checkUplink = concealedSpeech || (audibleDamage && packetLoss && delay >= 0.25);
    return { severe, impaired, metrics, checkUplink, queuedSpeech, lostSpeech };
  }
  const decoded = elapsedCounter(current, previous, 'framesDecoded');
  const frames = decoded ?? elapsedCounter(current, previous, 'framesReceived');
  const frozen = elapsedCounter(current, previous, 'totalFreezesDuration') || 0;
  severe ||= (frames !== undefined && frames / seconds < 3) || frozen > seconds * 0.65
    || (frames !== undefined && frames / seconds < 5 && (jitter > 0.09 || loss > 0.04));
  // After a severe loss burst, the encoder can slow enough that one more missing packet stalls a whole frame interval.
  let cameraLoss: CameraLoss | undefined;
  if (validWindow && received > 0) {
    if (highLoss) cameraLoss = 'high';
    else if (lost > 0 && decoded === 0) cameraLoss = 'stalled';
  }
  return { severe, impaired: severe, metrics, cameraLoss, checkUplink: false, queuedSpeech: false, lostSpeech: false };
}

function mergePeaks(peaks: QualityMetrics, sample: QualityMetrics) {
  for (const field of ['lossPct', 'concealPct', 'jitterMs', 'bufferMs'] as const) {
    if (sample[field] !== undefined) peaks[field] = Math.max(peaks[field] || 0, sample[field]);
  }
}

export function createLessonDirect(options: DirectOptions) {
  type Tracks = Record<Kind, MediaStreamTrack | null>;
  const emptyTracks = (): Tracks => ({ audio: null, video: null });
  const local = emptyTracks();
  const displayed = emptyTracks();
  let disposed = false;
  let fallbackRequested = false;
  let peerId: string | null = null;
  let pc: RTCPeerConnection | null = null;
  let attempt = '';
  let localDescription: { kind: 'offer' | 'answer', sdp: string } | null = null;
  let remoteDescription = false;
  let pending: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let path = createDirectPathWatch(0);
  let lastOffer = 0;
  let lastState: Connection | null = null;
  let nextSample = 0;
  let sampling: symbol | undefined;
  let sampleAt: number | null = null;
  let previousRows = new Map<string, InboundStats>();
  const audioRate = createRtpBitrateMeter();
  const cameraRate = createRtpBitrateMeter();
  const pathMeter = createDirectPathMeter();
  let latestDiagnostic: { at: number, audioSendKbps?: number, cameraSendKbps?: number, cameraReliefKbps?: number, rttMs?: number, recentMinRttMs?: number, pathProtocol?: 'udp' | 'tcp' } | undefined;
  let badFor = { audio: 0, video: 0 };
  let videoMissingFor = 0;
  let videoPeaks: QualityMetrics = {};
  let previousLossyCameras = new Map<string, CameraLoss>();
  let nextCameraFeedback = 0;
  let audioHistory: { at: number, duration: number, impaired: boolean, metrics: QualityMetrics }[] = [];
  let stalledFor = 0;
  let silentFor = 0;
  let nextSpeechCheck = 0;
  let checkLocalSpeechUntil = -Infinity;
  let remoteSpeechUntil = -Infinity;
  let previousSource: { id: string, energy: number, duration: number, packets: number } | null = null;
  let nextQualityReport = 0;
  let nextVoiceFeedback = 0;
  let nextUplinkCheck = 0;
  let cameraReliefUntil = 0;
  let nextCameraBudgetCheck = 0;
  let cameraBudgetBeforeRelief: { maxBitrate?: number } | null = null;
  let remote = emptyTracks();
  let advertised = { audio: false, video: false };
  const candidates = createDirectCandidateQueue(candidate => send({ kind: 'ice', candidate }));
  let received = new Set<string>();
  let waiting: DirectSignal[] = [];

  function fallback(reason: Fallback, evidence: DirectQualityEvidence) {
    if (disposed || !peerId || fallbackRequested) return;
    fallbackRequested = true;
    if (pc && options.pathDiagnostics && !path.connectedOnce && (reason === 'timeout' || reason === 'failed')) {
      evidence = { ...evidence, setup: directSetupSnapshot(pc, options.teacher, performance.now() - path.start) };
    }
    options.onFallback(reason, evidence);
  }

  function state(next: Connection) {
    if (lastState === next) return;
    lastState = next;
    options.onConnection?.(next);
  }

  function send(data: SignalData) {
    return !disposed && !!peerId && !!attempt && options.send({ ...data, attempt, targetStreamId: peerId });
  }

  function active(track: MediaStreamTrack | null) {
    return !!track && track.enabled && !track.muted && track.readyState === 'live';
  }

  function signalMedia(flags: { speaking?: boolean, speechCheck?: true, protectVoice?: true, checkVoiceUplink?: true, cameraLossRelief?: true } = {}) {
    if (localDescription) send({ kind: 'media', audio: active(local.audio), video: active(local.video), ...flags });
  }

  // A missing switch update leaves even a healthy incoming track detached.
  // Refresh the current state, never transient speech or pressure requests.
  let nextStatus = 0;
  let previousStatus: { audio: boolean, video: boolean } | undefined;
  function publishStatus() {
    if (!localDescription) return;
    const current = { audio: active(local.audio), video: active(local.video) };
    const changed = lastState === 'connected' && previousStatus
      && (previousStatus.audio !== current.audio || previousStatus.video !== current.video);
    const sent = send({ kind: 'media', ...current });
    previousStatus = current;
    // A locally accepted switch can still be lost in transit. Repeat it once
    // before a stopped camera could be mistaken for six seconds of frozen video.
    nextStatus = performance.now() + (!sent ? 1000 : changed ? 2000 : 12000);
  }

  function publishDescription() {
    if (!localDescription) return;
    // A late peer can recover already-gathered candidates in its first delivered SDP.
    if (send({ ...localDescription, sdp: gatheredDirectSdp(pc, localDescription.sdp) })) candidates.afterDescription();
    publishStatus();
    lastOffer = performance.now();
  }

  function reflect(kind: Kind) {
    const track = advertised[kind] && remote[kind]?.readyState === 'live' ? remote[kind] : null;
    if (track === displayed[kind]) return;
    displayed[kind] = track;
    options.onRemoteTrack(kind, track);
  }

  function clearAudioHistory() {
    audioHistory = [];
    stalledFor = 0;
    silentFor = 0;
    nextSpeechCheck = 0;
    remoteSpeechUntil = -Infinity;
    nextQualityReport = 0;
    nextVoiceFeedback = 0;
    nextUplinkCheck = 0;
  }

  function clearHistory() {
    previousRows.clear();
    audioRate.reset();
    cameraRate.reset();
    pathMeter.reset();
    latestDiagnostic = undefined;
    sampleAt = null;
    badFor = { audio: 0, video: 0 };
    videoMissingFor = 0;
    videoPeaks = {};
    previousLossyCameras.clear();
    nextCameraFeedback = 0;
    clearAudioHistory();
    previousSource = null;
    checkLocalSpeechUntil = -Infinity;
  }

  function resetSampling() {
    // A pending getStats() can outlive an ICE interruption on the same peer.
    sampling = undefined;
    nextSample = 0;
    clearHistory();
  }

  function close() {
    const old = pc;
    pc = null;
    cameraBudgetBeforeRelief = null;
    cameraReliefUntil = 0;
    nextCameraBudgetCheck = 0;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    if (old) {
      old.ontrack = null;
      old.onicecandidate = null;
      old.oniceconnectionstatechange = null;
      old.onconnectionstatechange = null;
      old.close();
    }
    remote = emptyTracks();
    advertised = { audio: false, video: false };
    kinds.forEach(reflect);
    attempt = '';
    localDescription = null;
    remoteDescription = false;
    pending = Promise.resolve();
    candidates.reset();
    received = new Set();
    waiting = [];
    lastState = null;
    resetSampling();
    nextStatus = 0;
    previousStatus = undefined;
  }

  function enqueue(connection: RTCPeerConnection, job: () => Promise<void>) {
    pending = pending.then(async () => {
      if (connection === pc) await job();
    }).catch(() => { if (connection === pc) fallback('failed', { trigger: 'negotiation-failed' }); });
    return pending;
  }

  function sender(connection: RTCPeerConnection, kind: Kind) {
    return connection.getTransceivers().find((t) => t.receiver.track.kind === kind)?.sender;
  }

  async function prioritizeMicrophone(output: RTCRtpSender | undefined) {
    if (!output?.track || output.track !== local.audio) return;
    try {
      const parameters = output.getParameters();
      const encoding = parameters.encodings?.[0];
      if (!encoding) return;
      const priority = 'priority' in encoding && encoding.priority !== 'high';
      const network = 'networkPriority' in encoding && encoding.networkPriority !== 'high';
      if (!priority && !network) return;
      if (priority) encoding.priority = 'high';
      if (network) encoding.networkPriority = 'high';
      await output.setParameters(parameters);
    } catch { /* An optional browser setting must not block microphone publication. */ }
  }

  async function applyTrack(connection: RTCPeerConnection, kind: Kind) {
    const output = sender(connection, kind);
    if (!output || output.track === local[kind]) return;
    await output.replaceTrack(local[kind]);
    if (connection !== pc) return;
    if (kind === 'video') await updateCameraBudget(connection, true);
    else await prioritizeMicrophone(output);
  }

  // Feedback from the viewer applies only to the camera sent to that viewer.
  // Retain the negotiated track, and restore the original encoder budget on expiry.
  function cappedCamera(connection: RTCPeerConnection) {
    if (!cameraBudgetBeforeRelief || !active(local.video)) return null;
    const output = sender(connection, 'video');
    try {
      if (output?.track === local.video && output.getParameters().encodings[0]?.maxBitrate === CAMERA_RELIEF_BPS) return output.track;
    } catch { /* No verified encoder budget for this sample. */ }
    return null;
  }

  async function updateCameraBudget(connection: RTCPeerConnection, trackChanged = false) {
    const protect = performance.now() < cameraReliefUntil;
    if (protect === !!cameraBudgetBeforeRelief && !(protect && trackChanged)) return;
    const output = sender(connection, 'video');
    if (!output || (protect && !active(output.track))) return;
    try {
      const parameters = output.getParameters();
      const encoding = parameters.encodings?.[0];
      if (!encoding) return;
      const original = { maxBitrate: encoding.maxBitrate };
      if (protect) {
        if (encoding.maxBitrate === CAMERA_RELIEF_BPS) return;
        cameraBudgetBeforeRelief = null; // A replacement encoder may start with a different budget.
        if (encoding.maxBitrate !== undefined && encoding.maxBitrate < CAMERA_RELIEF_BPS) return;
        encoding.maxBitrate = CAMERA_RELIEF_BPS;
      } else if (encoding.maxBitrate !== CAMERA_RELIEF_BPS) {
        // A later encoder setting owns this budget (e.g. a replacement track with a lower limit).
        cameraBudgetBeforeRelief = null;
        if (latestDiagnostic) delete latestDiagnostic.cameraReliefKbps;
        return;
      } else if (cameraBudgetBeforeRelief?.maxBitrate === undefined) {
        delete encoding.maxBitrate;
      } else {
        encoding.maxBitrate = cameraBudgetBeforeRelief.maxBitrate;
      }
      await output.setParameters(parameters);
      if (connection === pc) {
        cameraBudgetBeforeRelief = protect ? original : null;
        if (!protect && latestDiagnostic) delete latestDiagnostic.cameraReliefKbps;
      }
    } catch { /* Unsupported encoders keep their browser-managed quality. */ }
  }

  async function initDescription(connection: RTCPeerConnection, kind: 'offer' | 'answer') {
    await Promise.all(kinds.map((key) => applyTrack(connection, key)));
    if (pc !== connection) return;
    if (options.redundantAudio) preferRedundantOpus(connection);
    const description = kind === 'offer' ? await connection.createOffer() : await connection.createAnswer();
    if (pc !== connection) return;
    await connection.setLocalDescription(description);
    if (pc !== connection) return;
    localDescription = { kind, sdp: connection.localDescription!.sdp };
    publishDescription();
  }

  async function addCandidate(connection: RTCPeerConnection, candidate: RTCIceCandidateInit) {
    if (!directCandidate(candidate)) return;
    const key = candidateKey(candidate);
    if (received.has(key) || received.size >= CANDIDATE_LIMIT) return;
    // Other interfaces or address families may still produce a valid pair.
    try {
      await connection.addIceCandidate(candidate);
      if (connection === pc) received.add(key);
    } catch { /* A later replay may succeed. */ }
  }

  // The receiver can hear concealment before it observes a long playout queue.
  // Only the speaker can corroborate that report with their own outbound camera and ICE path.
  function congestedCameraUplink() {
    if (!active(local.audio) || !active(local.video) || lastState !== 'connected' || sampleAt === null
      || performance.now() - sampleAt > 5000 || !latestDiagnostic) return false;
    const { rttMs, recentMinRttMs, cameraSendKbps } = latestDiagnostic;
    return cameraSendKbps >= 700 && recentMinRttMs > 0 && rttMs >= 120
      && rttMs - recentMinRttMs >= 80 && rttMs >= 2 * recentMinRttMs;
  }

  async function applySignal(connection: RTCPeerConnection, msg: DirectSignal) {
    if (msg.attempt !== attempt) return;
    if (msg.kind === 'ice') {
      await addCandidate(connection, msg.candidate);
    } else if (msg.kind === 'media') {
      for (const kind of kinds) {
        if (advertised[kind] !== msg[kind]) {
          advertised[kind] = msg[kind];
          badFor[kind] = 0;
          if (kind === 'video') {
            videoMissingFor = 0;
            videoPeaks = {};
            previousLossyCameras.clear();
            nextCameraFeedback = 0;
          }
          if (kind === 'audio') clearAudioHistory();
          for (const [id, row] of previousRows) {
            if ((row.kind || row.mediaType) === kind) previousRows.delete(id);
          }
        }
        reflect(kind);
      }
      if (options.diagnostics && msg.speechCheck === true && active(local.audio)) {
        checkLocalSpeechUntil = performance.now() + SPEECH_CHECK_INTERVAL + STATS_INTERVAL;
      }
      if (options.diagnostics && msg.speaking === true && msg.audio && silentFor > 0) {
        remoteSpeechUntil = performance.now() + 3000;
      }
      if ((options.voiceProtection && msg.protectVoice && active(local.audio))
        || (options.checkVoiceUplink && msg.checkVoiceUplink && congestedCameraUplink())
        || (options.cameraLossRelief && msg.cameraLossRelief && active(local.video))) {
        cameraReliefUntil = performance.now() + CAMERA_RELIEF_MS;
        await updateCameraBudget(connection);
      }
    }
  }

  function receive(msg: DirectSignal) {
    const connection = pc;
    if (!connection || msg.streamId !== peerId || !msg.attempt) return;
    enqueue(connection, async () => {
      if (msg.kind !== 'offer' && msg.kind !== 'answer') {
        if (!remoteDescription) {
          if ((!attempt || attempt === msg.attempt) && waiting.length < CANDIDATE_LIMIT + 2) waiting.push(msg);
        } else await applySignal(connection, msg);
        return;
      }
      if ((msg.kind === 'offer') === options.teacher || (attempt && msg.attempt !== attempt)) return;
      if (remoteDescription) {
        if (msg.kind === 'offer') publishDescription();
        return;
      }
      attempt = msg.attempt;
      // Do not accept a relayed candidate embedded in the initial SDP either.
      const sdp = msg.sdp.replace(/^a=candidate:.*\btyp\s+relay\b[^\r\n]*(?:\r?\n|$)/gim, '');
      await connection.setRemoteDescription({ type: msg.kind, sdp });
      if (connection !== pc) return;
      remoteDescription = true;
      if (msg.kind === 'offer') {
        for (const transceiver of connection.getTransceivers()) transceiver.direction = 'sendrecv';
        await initDescription(connection, 'answer');
      }
      if (connection !== pc) return;
      const queued = waiting;
      waiting = [];
      for (const item of queued) {
        if (connection !== pc) return;
        await applySignal(connection, item);
      }
    });
  }

  function answerSpeechCheck(report: RTCStatsReport, outbound: RTCOutboundRtpStreamStats | undefined, now: number) {
    if (!options.diagnostics || now > checkLocalSpeechUntil || !active(local.audio) || !outbound?.mediaSourceId) {
      previousSource = null;
      return;
    }
    const source = report.get(outbound.mediaSourceId);
    const packets = outbound.packetsSent;
    if (source?.type !== 'media-source' || !Number.isFinite(packets)) return;
    const energy = source.totalAudioEnergy;
    const duration = source.totalSamplesDuration;
    const previous = previousSource;
    previousSource = { id: source.id, energy, duration, packets };
    if (previous?.id !== source.id || packets - previous.packets < 5) return;
    // Mean-square level over the interval, with instantaneous level as a fallback for older browsers.
    const rmsSquared = duration > previous.duration ? (energy - previous.energy) / (duration - previous.duration) : Number.NaN;
    if (Number.isFinite(rmsSquared) ? rmsSquared > 0.0001 : source.audioLevel > 0.02) {
      signalMedia({ speaking: true });
    }
  }

  function recordAudio(now: number, interval: number, impaired: boolean, metrics: QualityMetrics) {
    audioHistory = audioHistory.filter((item) => item.at > now - AUDIO_WINDOW);
    audioHistory.push({ at: now, duration: interval, impaired, metrics });
    const evidence: DirectQualityEvidence = { trigger: 'sample', badMs: 0, windowMs: 0 };
    for (const item of audioHistory) {
      const duration = Math.min(item.duration, item.at - (now - AUDIO_WINDOW));
      evidence.windowMs += duration;
      if (item.impaired) {
        evidence.badMs += duration;
        mergePeaks(evidence, item.metrics);
      }
    }
    evidence.windowMs = Math.round(evidence.windowMs);
    evidence.badMs = Math.round(evidence.badMs);
    return evidence;
  }

  async function sample(connection: RTCPeerConnection) {
    if (sampling || !connection.getStats) return;
    const request = Symbol();
    sampling = request;
    try {
      const cappedAtStart = options.diagnostics && cappedCamera(connection);
      const report = await connection.getStats();
      if (sampling !== request || pc !== connection || fallbackRequested || lastState !== 'connected') return;
      const now = performance.now();
      const dt = sampleAt === null ? 0 : now - sampleAt;
      // Sleeping Macs and throttled background tabs can skip entire sample windows.
      if (!dt || dt > MAX_SAMPLE_GAP) clearHistory();
      const interval = sampleAt === null ? 0 : dt;
      sampleAt = now;
      if (options.diagnostics) {
        const audioSendKbps = audioRate.sample(report, 'outbound-rtp', 'audio');
        const cameraSendKbps = cameraRate.sample(report, 'outbound-rtp', 'video');
        const path = pathMeter.sample(report, now);
        const cameraCapped = cappedAtStart && cappedAtStart === cappedCamera(connection);
        latestDiagnostic = audioSendKbps === undefined && cameraSendKbps === undefined && path.rttMs === undefined && !cameraCapped ? undefined : {
          at: Date.now(), ...(audioSendKbps !== undefined && { audioSendKbps }), ...(cameraSendKbps !== undefined && { cameraSendKbps }),
          ...(cameraCapped && { cameraReliefKbps: CAMERA_RELIEF_BPS / 1000 }), ...path,
        };
      }
      const rows = new Map<string, InboundStats>();
      const seen = { audio: false, video: false };
      const bad = { audio: false, video: false };
      const healthy = { audio: false, video: false };
      const lossyCameras = new Map<string, CameraLoss>();
      let audioImpaired = false;
      let checkUplink = false;
      let queuedSpeech = false;
      let lostSpeech = false;
      let audioArrived = false;
      let audioObserved = false;
      let outboundAudio: RTCOutboundRtpStreamStats | undefined;
      const metrics: Record<Kind, QualityMetrics> = { audio: {}, video: {} };
      const visible = options.isCameraVisible?.() ?? (typeof document === 'undefined' || document.visibilityState !== 'hidden');
      report.forEach((row) => {
        const kind: Kind = row.kind || row.mediaType;
        if (row.type === 'outbound-rtp' && kind === 'audio' && row.active !== false) outboundAudio = row;
        if (row.type !== 'inbound-rtp' || row.isRemote) return;
        if (!advertised[kind] || (kind === 'video' && !visible)) return;
        rows.set(row.id, row);
        seen[kind] = true;
        const past = previousRows.get(row.id);
        if (past && past.ssrc === row.ssrc && interval) {
          // Browser stats may repeat while the JS clock advances. Fresh reports
          // with unchanged counters still count as real stalls, as do legacy
          // reports without a timestamp when the same SSRC is observed.
          if (Number.isFinite(row.timestamp) && Number.isFinite(past.timestamp)
            && (row.timestamp <= past.timestamp || row.timestamp - past.timestamp > MAX_SAMPLE_GAP)) return;
          const measured = measure(row, past, interval / 1000);
          if (measured.cameraLoss) {
            lossyCameras.set(`${row.id}:${row.ssrc ?? ''}`, measured.cameraLoss);
          }
          if (measured.severe) bad[kind] = true;
          // WebKit and Chromium can retain an idle SSRC after a camera or microphone switch.
          if (!measured.impaired && row.packetsReceived > past.packetsReceived) healthy[kind] = true;
          if (kind === 'audio') {
            audioImpaired ||= measured.impaired;
            checkUplink ||= measured.checkUplink;
            queuedSpeech ||= measured.queuedSpeech;
            lostSpeech ||= measured.lostSpeech;
            const packets = elapsedCounter(row, past, 'packetsReceived');
            audioObserved ||= packets !== undefined;
            audioArrived ||= packets > 0;
          }
          if (measured.impaired) mergePeaks(metrics[kind], measured.metrics);
        }
      });
      for (const kind of kinds) badFor[kind] = bad[kind] && !healthy[kind] ? badFor[kind] + interval : 0;
      if (badFor.video) mergePeaks(videoPeaks, metrics.video);
      else videoPeaks = {};
      if (healthy.video) lossyCameras.clear();
      const repeatedCameraLoss = [...lossyCameras].some(([id, loss]) => {
        const previous = previousLossyCameras.get(id);
        return previous && (previous === 'high' || loss === 'high');
      });
      previousLossyCameras = lossyCameras;
      videoMissingFor = advertised.video && visible && !seen.video ? videoMissingFor + interval : 0;
      const priorRows = previousRows;
      previousRows = rows;
      answerSpeechCheck(report, outboundAudio, now);
      if (advertised.audio && interval > 0) {
        // Missing statistics alone cannot establish loss on WebKit. Check a real counter or a muted/missing receiver.
        const noAudio = !audioArrived && (audioObserved || (!seen.audio && (!remote.audio || remote.audio.muted)));
        silentFor = noAudio ? silentFor + interval : 0;
        if (options.diagnostics && silentFor >= 4000 && now >= nextSpeechCheck) {
          nextSpeechCheck = now + SPEECH_CHECK_INTERVAL;
          signalMedia({ speechCheck: true });
        }
        if (!noAudio) remoteSpeechUntil = -Infinity;
        const stalled = noAudio && now <= remoteSpeechUntil;
        stalledFor = stalled ? stalledFor + interval : 0;
        const impaired = (audioImpaired && !healthy.audio) || stalled;
        if (impaired) {
          // Refresh screen protection from the latest damage, including the sample that triggers a handoff.
          try { options.onAudioPressure?.(); } catch { /* A disappearing screen must not interrupt the AV fallback. */ }
        }
        const evidence = recordAudio(now, interval, impaired, metrics.audio);
        if (impaired && options.diagnostics && options.redundantAudio) {
          const codec = receivedAudioCodec(report, priorRows);
          if (codec) evidence.audioCodec = codec;
        }
        if (stalledFor >= BAD_MEDIA_TIME) evidence.trigger = 'audio-stalled';
        else if (badFor.audio >= BAD_MEDIA_TIME) evidence.trigger = 'audio-continuous';
        else if (impaired && evidence.badMs >= REPEATED_BAD_TIME) evidence.trigger = 'audio-intermittent';
        if (evidence.trigger !== 'sample') {
          fallback('quality', evidence);
          return;
        }
        // Corroborated speech damage can precede the camera's first publication at lesson start.
        const cameraCompeting = advertised.video && (bad.audio || stalled || evidence.badMs >= 4000
          || (visible && queuedSpeech) || (latestDiagnostic?.rttMs ?? 0) >= 350);
        if (options.voiceProtection && impaired) {
          if (lostSpeech || cameraCompeting) {
            if (now >= nextVoiceFeedback) {
              nextVoiceFeedback = now + VOICE_FEEDBACK_INTERVAL;
              signalMedia({ protectVoice: true });
            }
          } else if (options.checkVoiceUplink && checkUplink && visible && advertised.video && now >= nextUplinkCheck) {
            nextUplinkCheck = now + VOICE_FEEDBACK_INTERVAL;
            signalMedia({ checkVoiceUplink: true });
          }
        }
        if (options.diagnostics && impaired && now >= nextQualityReport) {
          nextQualityReport = now + 10000;
          options.onQuality?.(evidence);
        }
      }
      if (badFor.video >= BAD_MEDIA_TIME || videoMissingFor >= NO_VIDEO_TIME) {
        const missing = videoMissingFor >= NO_VIDEO_TIME;
        const duration = Math.round(missing ? videoMissingFor : badFor.video);
        fallback('quality', { trigger: missing ? 'video-missing' : 'video-continuous',
          ...videoPeaks, badMs: duration, windowMs: duration });
      } else if (options.cameraLossRelief && repeatedCameraLoss && now >= nextCameraFeedback) {
        nextCameraFeedback = now + VOICE_FEEDBACK_INTERVAL;
        signalMedia({ cameraLossRelief: true });
      }
    } catch { /* Some Safari versions omit stats while the document is being suspended. */ } finally {
      if (sampling === request) sampling = undefined;
    }
  }

  function check(connection: RTCPeerConnection) {
    if (connection !== pc || fallbackRequested) return;
    const now = performance.now();
    if (options.setupCheckDiagnostics && !path.connectedOnce) void sampleSetupChecks(connection, now - path.start, options.setupCheckIncoming);
    const status = path.check(connection, now);
    if (status.state === 'failed') {
      fallback('failed', { trigger: 'transport-failed' });
      return;
    }
    if (status.state === 'connected') {
      if (lastState !== 'connected') {
        // Some browsers only expose writable encodings after negotiation.
        enqueue(connection, () => prioritizeMicrophone(sender(connection, 'audio')));
        publishStatus();
      } else if (now >= nextStatus) publishStatus();
      state('connected');
      const needsBudgetUpdate = now < cameraReliefUntil ? !cameraBudgetBeforeRelief && active(local.video) : !!cameraBudgetBeforeRelief;
      if (needsBudgetUpdate && now >= nextCameraBudgetCheck) {
        nextCameraBudgetCheck = now + STATS_INTERVAL;
        enqueue(connection, () => updateCameraBudget(connection));
      }
      if (now >= nextSample) {
        nextSample = now + STATS_INTERVAL;
        void sample(connection);
      }
    } else if (status.state === 'timeout' || status.state === 'lost') {
      fallback('timeout', { trigger: status.state === 'lost' ? 'disconnected' : 'connect-timeout' });
    } else if (status.state === 'recovering') {
      if (lastState !== 'disconnected') {
        resetSampling();
        state('disconnected');
      }
      candidates.retry(now);
    } else {
      if (options.teacher && localDescription && !remoteDescription && now - lastOffer >= 2000) publishDescription();
      candidates.retry(now, path.start);
    }
  }

  function setPeer(id: string | null) {
    if (disposed || id === peerId) return;
    close();
    peerId = id;
    fallbackRequested = false; // The room locks an acknowledged switch; an old pair cannot poison the next lease.
    if (!id) return;
    path = createDirectPathWatch(performance.now(), options.onSlowSetup);
    state('connecting');
    try {
      const connection = createDirectPeer(options.iceServers, !options.teacher);
      pc = connection;
      if (typeof connection.addTransceiver !== 'function') {
        fallback('unsupported', { trigger: 'unsupported' });
        return;
      }
      connection.ontrack = ({ track }) => {
        if (connection !== pc || !kinds.includes(track.kind as Kind)) return;
        const kind = track.kind as Kind;
        remote[kind] = track;
        track.addEventListener('ended', () => { if (connection === pc) reflect(kind); }, { once: true });
        reflect(kind);
      };
      connection.onicecandidate = ({ candidate }) => {
        if (connection === pc && candidate) candidates.add(candidate.toJSON());
      };
      connection.onconnectionstatechange = connection.oniceconnectionstatechange = () => check(connection);
      timer = setInterval(() => check(connection), 1000);
      if (options.teacher) {
        const token = new Uint32Array(4);
        crypto.getRandomValues(token);
        attempt = Array.from(token, (n) => n.toString(16).padStart(8, '0')).join('');
        for (const kind of kinds) connection.addTransceiver(kind, { direction: 'sendrecv' });
        enqueue(connection, () => initDescription(connection, 'offer'));
      }
    } catch { fallback('unsupported', { trigger: 'unsupported' }); }
  }

  function cameraStateChanged() {
    publishStatus();
    if (latestDiagnostic) delete latestDiagnostic.cameraReliefKbps;
    const connection = pc;
    if (connection && active(local.video) && performance.now() < cameraReliefUntil) {
      enqueue(connection, () => updateCameraBudget(connection, true));
    }
  }

  function watchCapture(kind: Kind, track: MediaStreamTrack | null) {
    if (local[kind] === track) return;
    if (kind === 'video') {
      cameraRate.reset();
      if (latestDiagnostic) {
        delete latestDiagnostic.cameraSendKbps;
        delete latestDiagnostic.cameraReliefKbps;
      }
    }
    const changed = kind === 'video' ? cameraStateChanged : publishStatus;
    for (const event of ['mute', 'unmute', 'ended']) {
      local[kind]?.removeEventListener(event, changed);
      track?.addEventListener(event, changed);
    }
    local[kind] = track;
  }

  function setTrack(kind: Kind, track: MediaStreamTrack | null) {
    if (disposed) return Promise.resolve();
    watchCapture(kind, track);
    const connection = pc;
    if (!connection) return Promise.resolve();
    return enqueue(connection, async () => {
      await applyTrack(connection, kind);
      if (connection === pc) publishStatus();
    });
  }

  return {
    setPeer, receive,
    diagnosticSample() {
      if (latestDiagnostic?.cameraReliefKbps && (!pc || !cappedCamera(pc))) delete latestDiagnostic.cameraReliefKbps;
      return latestDiagnostic && sampleAt !== null && lastState === 'connected' && performance.now() - sampleAt <= 5000
        ? latestDiagnostic : undefined;
    },
    activeMedia() {
      return !!pc && !disposed && lastState === 'connected' && kinds.some((kind) =>
        active(sender(pc, kind)?.track) || active(displayed[kind]));
    },
    setAudio: (track: MediaStreamTrack | null) => setTrack('audio', track),
    setCamera: (track: MediaStreamTrack | null) => setTrack('video', track),
    dispose() {
      disposed = true;
      peerId = null;
      close();
      kinds.forEach((kind) => watchCapture(kind, null));
    },
  };
}
