import { candidateKey, createDirectCandidateQueue, createDirectPathWatch, createDirectPeer, directCandidate, gatheredDirectSdp } from './direct';
import { createRtpBitrateMeter, directSetupSnapshot, sampleSetupChecks } from './rtc_telemetry';

interface ScreenSourceStats {
  width?: number;
  height?: number;
  captureWidth?: number;
  captureHeight?: number;
  rttMs?: number;
  limitation?: 'none' | 'cpu' | 'bandwidth' | 'other';
}

type ScreenPayload = { kind: 'offer' | 'answer', sdp: string }
  | { kind: 'ice', candidate: RTCIceCandidateInit }
  | ({ kind: 'progress', frames: number } & ScreenSourceStats) | { kind: 'pressure', stressed: boolean };
export type ScreenDirectSignal = ScreenPayload & { attempt: string, targetStreamId: string, streamId?: string };
export type ScreenFallbackReason = 'unsupported' | 'connect-timeout' | 'disconnected' | 'negotiation-failed'
  | 'video-missing' | 'video-loss' | 'transport-failed';
export interface ScreenEvidence extends ScreenSourceStats {
  lossPct?: number, jitterMs?: number, badMs?: number, fps?: number, setup?: ReturnType<typeof directSetupSnapshot>
}
export type ScreenProfile = 'detail' | 'preview';
interface ScreenOptions {
  publisher: boolean;
  pathDiagnostics?: boolean;
  setupCheckDiagnostics?: boolean;
  setupCheckIncoming?: boolean;
  profile?: ScreenProfile;
  iceServers: RTCIceServer[];
  send: (signal: ScreenDirectSignal) => boolean;
  onRemoteTrack: (track: MediaStreamTrack | null) => void;
  onFallback: (reason: ScreenFallbackReason, evidence?: ScreenEvidence) => void;
  onReady?: () => void;
  onSlowSetup?: () => void;
}

const FIRST_FRAME_MS = 12000;
const QUALITY_MS = 10000;
const SAMPLE_MS = 1500;
const VOICE_RECOVERY_MS = 5000;
const CANDIDATE_LIMIT = 64;
const normal = { maxBitrate: 3600000, maxFramerate: 30 };
const constrained = { maxBitrate: 1100000, maxFramerate: 12 };
const voiceFirst = { maxBitrate: 450000, maxFramerate: 5 };
export const SCREEN_PREVIEW = { width: 640, height: 400, fps: 15 } as const;
export const DIRECT_SCREEN_BOUNDS = { width: 3840, height: 2160, fps: 30 } as const;
const previewNormal = { maxBitrate: 420000, maxFramerate: SCREEN_PREVIEW.fps };
const previewConstrained = { maxBitrate: 180000, maxFramerate: 7 };
const previewVoiceFirst = { maxBitrate: 64000, maxFramerate: 2 };

// These are ceilings, not bandwidth reservations. Preserve text at the source
// size and send fewer updates on a pressured path, particularly for 4K screens.
const directProfiles = [
  { pixels: 640 * 480, normal: { maxBitrate: 1400000, maxFramerate: 30 }, constrained: { maxBitrate: 750000, maxFramerate: 12 }, voiceFirst },
  { pixels: 1280 * 720, normal: { maxBitrate: 3000000, maxFramerate: 30 }, constrained: { maxBitrate: 1100000, maxFramerate: 12 }, voiceFirst },
  { pixels: 1920 * 1080, normal: { maxBitrate: 5500000, maxFramerate: 30 }, constrained: { maxBitrate: 1800000, maxFramerate: 10 }, voiceFirst },
  { pixels: 2560 * 1440, normal: { maxBitrate: 8500000, maxFramerate: 30 }, constrained: { maxBitrate: 2400000, maxFramerate: 8 },
    voiceFirst: { maxBitrate: 450000, maxFramerate: 3 } },
  { pixels: Infinity, normal: { maxBitrate: 14000000, maxFramerate: 30 }, constrained: { maxBitrate: 3000000, maxFramerate: 6 },
    voiceFirst: { maxBitrate: 450000, maxFramerate: 2 } },
];
const unknownSourceProfile = { normal, constrained, voiceFirst };
const previewProfile = { normal: previewNormal, constrained: previewConstrained, voiceFirst: previewVoiceFirst };

export function directScreenSize(width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return { width: 0, height: 0, scale: 1 };
  const scale = Math.max(1, Math.max(width, height) / DIRECT_SCREEN_BOUNDS.width, Math.min(width, height) / DIRECT_SCREEN_BOUNDS.height);
  return { width: Math.floor(width / scale), height: Math.floor(height / scale), scale };
}

// Only used for browsers whose encoder and capture both ignore the requested
// frame cap. Draw the authorized desktop into a small canvas at our own pace.
// No image is serialized or relayed, and the upstream capture is never stopped.
function createPreviewPacer(source: MediaStreamTrack, fps: number) {
  const video = document.createElement('video');
  video.muted = true; video.defaultMuted = true; video.playsInline = true;
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
  const canvas = document.createElement('canvas');
  canvas.width = SCREEN_PREVIEW.width; canvas.height = SCREEN_PREVIEW.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context || !canvas.captureStream) throw Error('Screen sampling unavailable');
  const sampled = canvas.captureStream(SCREEN_PREVIEW.fps).getVideoTracks()[0];
  if (!sampled) throw Error('Screen sampling unavailable');
  let firstFrame: (ok: boolean) => void;
  const ready = new Promise<boolean>((resolve) => { firstFrame = resolve; });
  const timeout = setTimeout(() => firstFrame(false), 4000);
  let interval: ReturnType<typeof setInterval>;
  let rate = 0;
  let closed = false;
  function draw() {
    if (closed || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    const scale = Math.min(1, SCREEN_PREVIEW.width / video.videoWidth, SCREEN_PREVIEW.height / video.videoHeight);
    const width = Math.max(1, Math.floor(video.videoWidth * scale)), height = Math.max(1, Math.floor(video.videoHeight * scale));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    try {
      context.drawImage(video, 0, 0, width, height);
      clearTimeout(timeout);
      firstFrame(true);
    } catch { firstFrame(false); }
  }
  function setRate(next: number) {
    if (closed || rate === next) return;
    rate = next;
    clearInterval(interval);
    interval = setInterval(draw, Math.ceil(1000 / rate));
  }
  function dispose() {
    closed = true;
    clearTimeout(timeout); clearInterval(interval);
    firstFrame(false); video.pause(); video.srcObject = null;
    video.remove(); sampled.stop();
  }
  try {
    video.srcObject = new MediaStream([source]);
    document.body.append(video);
    void video.play().catch(() => firstFrame(false));
    setRate(fps);
  } catch (err) { dispose(); throw err; }
  return { ready, sampled, setRate, dispose, active: false };
}

function bounded(value: unknown, max: number, min = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) return undefined;
  return Math.min(max, Math.round(value));
}

function sourceStats(source: ScreenSourceStats) {
  return {
    width: bounded(source.width, 16384, 1), height: bounded(source.height, 16384, 1),
    captureWidth: bounded(source.captureWidth, 16384, 1), captureHeight: bounded(source.captureHeight, 16384, 1),
    rttMs: bounded(source.rttMs, 60000),
    limitation: ['none', 'cpu', 'bandwidth', 'other'].includes(source.limitation || '') ? source.limitation : undefined,
  };
}

/** A single, authorized screen and a single peer. Only the screen publisher offers. */
export function createDirectScreen(options: ScreenOptions) {
  let pc: RTCPeerConnection | null = null;
  let peerId: string | null = null;
  let capture: MediaStreamTrack | null = null;
  let track: MediaStreamTrack | null = null;
  let remote: MediaStreamTrack | null = null;
  let sender: RTCRtpSender | null = null;
  let disposed = false;
  let switching = false;
  let ready = false;
  let path = createDirectPathWatch(0);
  let sampling: symbol | undefined;
  let attempt = '';
  let haveRemote = false;
  let description: { kind: 'offer' | 'answer', sdp: string } | null = null;
  const candidates = createDirectCandidateQueue(candidate => send({ kind: 'ice', candidate }));
  let waiting: ScreenDirectSignal[] = [];
  const seen = new Set<string>();
  let jobs: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastOffer = 0;
  let nextSample = 0;
  let localPressure = false;
  let localPressureReleasedAt = -Infinity;
  let remotePressureUntil = -Infinity;
  let pathPressureUntil = 0;
  let limitsExpireAt = Infinity;
  let profile: typeof normal | null = null;
  let appliedScale = 0;
  let captureFps = 0;
  let previewSample: { at: number, frames: number, cap: number } | null = null;
  let overCapMs = 0;
  let pacer: ReturnType<typeof createPreviewPacer> | null = null;
  let reportedFrames = 0;
  let lastProgress = -Infinity;
  let remoteFrames = 0;
  let lastRemoteProgress = -Infinity;
  let previous: RTCInboundRtpStreamStats | null = null;
  let lastSample: number | undefined;
  let frozenMs = 0;
  let damageMs = 0;
  let pressureRefresh = 0;
  let source: ScreenSourceStats = {};
  let sourceAt = -Infinity;
  let receiverFps: number | undefined;
  let receiverAt = -Infinity;
  const bitrate = createRtpBitrateMeter();
  let measuredKbps: number | undefined;
  let measuredAt = -Infinity;

  // A recovered peer keeps its picture and pressure signals. Only measurements
  // taken on the same uninterrupted path are comparable, including async reads.
  function resetSamples() {
    sampling = undefined;
    nextSample = 0;
    lastSample = undefined;
    previous = null;
    frozenMs = 0;
    damageMs = 0;
    previewSample = null;
    overCapMs = 0;
    lastRemoteProgress = -Infinity;
    source = {};
    sourceAt = -Infinity;
    receiverAt = -Infinity;
    receiverFps = undefined;
    bitrate.reset();
    measuredKbps = undefined;
    measuredAt = -Infinity;
  }

  function fail(reason: ScreenFallbackReason, evidence?: ScreenEvidence) {
    if (disposed || !peerId || switching) return;
    switching = true;
    const now = performance.now();
    options.onFallback(reason, {
      ...(pc && options.pathDiagnostics && !path.connectedOnce && reason !== 'unsupported' && { setup: directSetupSnapshot(pc, options.publisher, now - path.start) }),
      ...(now - sourceAt <= 10000 && source), fps: now - receiverAt <= 6000 ? receiverFps : undefined,
      lossPct: bounded(evidence?.lossPct, 100), jitterMs: bounded(evidence?.jitterMs, 60000), badMs: bounded(evidence?.badMs, 30000),
    });
  }
  function confirmFrame() {
    if (!pc || disposed || ready || (!options.publisher && !remote)) return;
    ready = true;
    options.onReady?.();
  }
  function send(payload: ScreenPayload) {
    return !!peerId && !!attempt && options.send({ ...payload, attempt, targetStreamId: peerId });
  }
  function announce() {
    if (!description) return;
    if (send({ ...description, sdp: gatheredDirectSdp(pc, description.sdp) })) candidates.afterDescription();
    if (!options.publisher && localPressure) send({ kind: 'pressure', stressed: true });
    lastOffer = performance.now();
  }
  function queue(connection: RTCPeerConnection, work: () => Promise<void>) {
    jobs = jobs.then(async () => { if (pc === connection) await work(); })
      .catch(() => { if (pc === connection) fail('negotiation-failed'); });
    return jobs;
  }
  function encoderSize() {
    const size = (pacer?.active ? pacer.sampled : track)?.getSettings?.();
    const width = size?.width || 0, height = size?.height || 0;
    if (options.profile !== 'preview') return directScreenSize(width, height);
    const scale = Math.max(1, width / SCREEN_PREVIEW.width, height / SCREEN_PREVIEW.height);
    return { width: Math.floor(width / scale), height: Math.floor(height / scale), scale };
  }
  function desiredLimits(now: number, size: ReturnType<typeof encoderSize>) {
    const pixels = size.width * size.height;
    const levels = options.profile === 'preview' ? previewProfile : (pixels && directProfiles.find((p) => pixels <= p.pixels)) || unknownSourceProfile;
    if (localPressure || now < remotePressureUntil) return { limits: levels.voiceFirst, until: localPressure ? Infinity : remotePressureUntil };
    // Ease HD back up from the later release, including a lost remote release
    // that timed out while this tab was asleep. Keep path protection independent.
    const recoveryUntil = options.profile === 'preview' ? 0 : Math.max(localPressureReleasedAt, remotePressureUntil) + VOICE_RECOVERY_MS;
    const until = Math.max(recoveryUntil, pathPressureUntil);
    return now < until ? { limits: levels.constrained, until } : { limits: levels.normal, until: Infinity };
  }
  async function applyLimits(connection: RTCPeerConnection) {
    const out = sender;
    if (!out || pc !== connection) return;
    const now = performance.now();
    const size = encoderSize();
    const { limits: desired, until } = desiredLimits(now, size);
    limitsExpireAt = until;
    const { scale } = size;
    pacer?.setRate(desired.maxFramerate);
    // Some WebKit senders acknowledge maxFramerate but emit at the source rate.
    // Constrain our preview clone as well; the capture owner can still expand
    // the original track to full quality without selecting a monitor again.
    const clone = track;
    if (clone && clone !== capture && captureFps !== desired.maxFramerate) {
      captureFps = desired.maxFramerate;
      try {
        await clone.applyConstraints({ ...clone.getConstraints(), frameRate: { ideal: captureFps, max: captureFps } });
      } catch { /* Native sender caps remain active when source constraints are unavailable. */ }
      if (pc !== connection || track !== clone) return;
    }
    if (desired === profile && scale === appliedScale) return;
    // Refresh the transaction ID on retry. Older WebKit versions may reject optional priority/degradation fields.
    for (const enhanced of [true, false]) {
      try {
        const params = out.getParameters();
        if (!params.encodings?.length) return;
        if (enhanced) params.degradationPreference = 'maintain-resolution';
        for (const encoding of params.encodings) {
          Object.assign(encoding, desired);
          encoding.scaleResolutionDownBy = scale;
          if (enhanced) {
            encoding.priority = 'low';
            encoding.networkPriority = 'low';
          }
        }
        await out.setParameters(params);
        if (pc === connection) { profile = desired; appliedScale = scale; }
        return;
      } catch { if (pc !== connection) return; }
    }
  }
  function checkPreviewRate(connection: RTCPeerConnection, frames: number, now: number) {
    if (options.profile !== 'preview' || !profile || !Number.isSafeInteger(frames)) return;
    const cap = profile.maxFramerate;
    const old = previewSample;
    previewSample = { at: now, frames, cap };
    const elapsed = old && now - old.at;
    if (!old || old.cap !== cap || elapsed <= 0 || elapsed > 4500 || frames < old.frames) {
      overCapMs = 0;
      return;
    }
    overCapMs = frames - old.frames > cap * elapsed / 1000 * 1.35 + 1 ? overCapMs + elapsed : 0;
    if (overCapMs < 6000) return;
    const evidence = { badMs: overCapMs };
    if (pacer) {
      if (pacer.active) fail('unsupported', evidence);
      return;
    }
    try {
      const next = createPreviewPacer(track, cap);
      pacer = next;
      void next.ready.then((ok) => queue(connection, async () => {
        if (pacer !== next || switching) return;
        if (!ok) { fail('unsupported', evidence); return; }
        next.active = true;
        previewSample = null; overCapMs = 0; profile = null;
        await bindTrack(connection);
      }));
    } catch { fail('unsupported', evidence); }
  }
  async function bindTrack(connection: RTCPeerConnection) {
    if (!sender || pc !== connection) return;
    const outgoing = pacer?.active ? pacer.sampled : track;
    if (sender.track !== outgoing) await sender.replaceTrack(outgoing);
    if (pc === connection) await applyLimits(connection);
  }
  async function describe(connection: RTCPeerConnection, kind: 'offer' | 'answer') {
    if (options.publisher) await bindTrack(connection);
    if (pc !== connection) return;
    const local = kind === 'offer' ? await connection.createOffer() : await connection.createAnswer();
    if (pc !== connection) return;
    await connection.setLocalDescription(local);
    if (pc !== connection) return;
    description = { kind, sdp: connection.localDescription!.sdp };
    announce();
  }
  async function acceptCandidate(connection: RTCPeerConnection, item: RTCIceCandidateInit) {
    if (!directCandidate(item)) return;
    const key = candidateKey(item);
    if (seen.has(key) || seen.size >= CANDIDATE_LIMIT) return;
    try {
      await connection.addIceCandidate(item);
      if (connection === pc) seen.add(key);
    } catch { /* A later replay may succeed. */ }
  }
  function receive(msg: ScreenDirectSignal) {
    const connection = pc;
    if (!connection || msg.streamId !== peerId || !msg.attempt) return;
    queue(connection, async () => {
      if (attempt && msg.attempt !== attempt) return;
      if (msg.kind === 'offer' || msg.kind === 'answer') {
        if ((msg.kind === 'offer') === options.publisher) return;
        if (haveRemote) {
          if (msg.kind === 'offer') announce();
          return;
        }
        const sdp = msg.sdp.replace(/^a=candidate:.*\btyp\s+relay\b[^\r\n]*(?:\r?\n|$)/gim, '');
        if (/^m=(?:audio|application)\s/im.test(sdp)) return;
        attempt = msg.attempt;
        await connection.setRemoteDescription({ type: msg.kind, sdp });
        if (connection !== pc) return;
        haveRemote = true;
        if (msg.kind === 'offer') {
          connection.getTransceivers().forEach((t) => { t.direction = 'recvonly'; });
          await describe(connection, 'answer');
        } else {
          // Some browsers make the sender encodings configurable only after negotiation.
          profile = null;
          await bindTrack(connection);
        }
        const pending = waiting;
        waiting = [];
        for (const item of pending) {
          if (pc === connection && item.attempt === attempt && item.kind === 'ice') await acceptCandidate(connection, item.candidate);
        }
      } else if (msg.kind === 'ice') {
        if (haveRemote) await acceptCandidate(connection, msg.candidate);
        else if (waiting.length < CANDIDATE_LIMIT) waiting.push(msg);
      } else if (haveRemote && msg.kind === 'progress' && !options.publisher) {
        if (Number.isSafeInteger(msg.frames) && msg.frames > remoteFrames) {
          remoteFrames = msg.frames;
          source = sourceStats(msg); sourceAt = performance.now();
          lastRemoteProgress = performance.now();
        }
      } else if (haveRemote && msg.kind === 'pressure' && options.publisher) {
        const now = performance.now();
        // A duplicate or late release must not move the original release forward.
        remotePressureUntil = msg.stressed ? now + 16000 : Math.min(remotePressureUntil, now);
        await applyLimits(connection);
      }
    });
  }
  async function sample(connection: RTCPeerConnection, now: number) {
    if (sampling || !connection.getStats) return;
    const token = Symbol();
    sampling = token;
    try {
      const samplingTrack = track;
      const stats = await connection.getStats();
      if (sampling !== token || connection !== pc || switching || path.recovering) return;
      if (!options.publisher || (track && samplingTrack === track)) {
        measuredKbps = bitrate.sample(stats, options.publisher ? 'outbound-rtp' : 'inbound-rtp', 'video');
        measuredAt = now;
      }
      let inbound: RTCInboundRtpStreamStats | undefined;
      let frames: number | undefined;
      const settings = track?.getSettings?.();
      const outbound: ScreenSourceStats = { captureWidth: settings?.width, captureHeight: settings?.height };
      stats.forEach((row) => {
        if (options.publisher && row.type === 'outbound-rtp' && (row.kind || row.mediaType) === 'video') {
          if (row.qualityLimitationReason === 'cpu') pathPressureUntil = now + 8000;
          frames = row.framesSent ?? row.framesEncoded;
          outbound.width = row.frameWidth; outbound.height = row.frameHeight;
          outbound.limitation = row.qualityLimitationReason;
        }
        if (options.publisher && row.type === 'remote-inbound-rtp') {
          outbound.rttMs = row.roundTripTime * 1000;
          if (row.fractionLost >= 0.06 || row.roundTripTime >= 0.45) pathPressureUntil = now + 8000;
        }
        if (!options.publisher && row.type === 'inbound-rtp' && (row.kind || row.mediaType) === 'video') inbound = row;
      });
      if (options.publisher) {
        source = sourceStats(outbound); sourceAt = now;
        checkPreviewRate(connection, frames, now);
        if (switching || connection !== pc) return;
        if (frames > 0) confirmFrame();
        if (Number.isSafeInteger(frames) && frames > reportedFrames && now - lastProgress >= 3000) {
          send({ kind: 'progress', frames, ...source });
          reportedFrames = frames; lastProgress = now;
        }
        void queue(connection, () => applyLimits(connection));
        return;
      }
      const elapsed = lastSample === undefined ? 0 : now - lastSample;
      lastSample = now;
      const old = previous;
      previous = inbound || null;
      if (inbound && inbound.framesDecoded > 0) confirmFrame();
      // A static document may legitimately produce no packets for a long time. Count a freeze
      // only while the publisher confirms that new encoded frames continue to leave its machine.
      const progressing = now - lastRemoteProgress <= 4500;
      const comparable = old && inbound && old.id === inbound.id && inbound.framesDecoded >= old.framesDecoded;
      const decoded = comparable ? inbound.framesDecoded - old.framesDecoded : undefined;
      const interval = elapsed > 0 && elapsed <= 2 * SAMPLE_MS + 1000 ? elapsed : 0;
      receiverFps = bounded(inbound?.framesPerSecond ?? (decoded !== undefined && interval ? 1000 * decoded / interval : undefined), 240);
      receiverAt = now;
      frozenMs = ready && progressing && (decoded === 0 || !inbound) && interval ? frozenMs + interval : 0;
      if (frozenMs >= QUALITY_MS) {
        fail('video-missing', { badMs: frozenMs });
        return;
      }
      if (!comparable || !interval) {
        damageMs = 0;
        return;
      }
      const lost = Math.max(0, (inbound.packetsLost || 0) - (old.packetsLost || 0));
      const received = Math.max(0, inbound.packetsReceived - old.packetsReceived);
      const loss = lost / Math.max(1, received + lost);
      const jitterMs = Math.round((inbound.jitter || 0) * 1000);
      const dropped = (inbound.framesDropped || 0) - (old.framesDropped || 0);
      const impaired = loss >= 0.15 && (dropped > 0 || (progressing && (decoded || 0) < 2) || jitterMs >= 150);
      damageMs = impaired ? damageMs + interval : Math.max(0, damageMs - interval);
      if (damageMs >= QUALITY_MS) fail('video-loss', { lossPct: Math.round(loss * 100), jitterMs, badMs: damageMs });
    } catch {
      // ICE, first-frame deadlines and media element events still cover missing stats.
    } finally { if (sampling === token) sampling = undefined; }
  }
  function check(connection: RTCPeerConnection) {
    if (pc !== connection || switching) return;
    const now = performance.now();
    if (options.setupCheckDiagnostics && !path.connectedOnce) void sampleSetupChecks(connection, now - path.start, options.setupCheckIncoming);
    const wasRecovering = path.recovering;
    const status = path.check(connection, now);
    if (status.state === 'failed') {
      fail('transport-failed');
      return;
    }
    if (status.state === 'connected') {
      if (wasRecovering) resetSamples();
      if (now >= nextSample) {
        nextSample = now + SAMPLE_MS;
        void sample(connection, now);
      }
      // A browser may suspend or reject getStats(). Keep the deadlines for
      // releasing pressure independent of the next successful stats report.
      if (options.publisher && now >= limitsExpireAt) {
        limitsExpireAt = Infinity;
        void queue(connection, () => applyLimits(connection));
      }
      if (!options.publisher && localPressure && now >= pressureRefresh) {
        send({ kind: 'pressure', stressed: true }); pressureRefresh = now + 6000;
      }
      // Receivers always verify first paint. Sender stats fields are optional on WebKit.
      if (!options.publisher && !ready && now - status.since >= FIRST_FRAME_MS) fail('video-missing', { badMs: FIRST_FRAME_MS });
    } else if (status.state === 'timeout' || status.state === 'lost') {
      fail(status.state === 'lost' ? 'disconnected' : 'connect-timeout', { badMs: Math.round(now - status.since) });
    } else if (status.state === 'recovering') {
      candidates.retry(now);
    } else {
      if (options.publisher && description && !haveRemote && now - lastOffer >= 1500) announce();
      candidates.retry(now, path.start);
    }
  }
  function close() {
    const old = pc;
    pc = null;
    pacer?.dispose(); pacer = null;
    clearInterval(timer); timer = undefined;
    if (old) {
      old.ontrack = null; old.onicecandidate = null;
      old.onconnectionstatechange = null;
      old.oniceconnectionstatechange = null;
      old.close();
    }
    if (remote) {
      remote = null;
      options.onRemoteTrack(null);
    }
    sender = null;
    profile = null;
    limitsExpireAt = Infinity;
    description = null;
    haveRemote = false;
    attempt = '';
    seen.clear();
    candidates.reset();
    waiting = [];
    jobs = Promise.resolve();
    switching = false;
    ready = false;
    resetSamples();
    localPressureReleasedAt = -Infinity;
    remotePressureUntil = -Infinity;
    pathPressureUntil = 0;
    reportedFrames = 0;
    remoteFrames = 0;
    lastProgress = -Infinity;
    pressureRefresh = 0;
  }
  function setPeer(id: string | null) {
    if (disposed || id === peerId) return;
    close();
    peerId = id;
    if (!id) return;
    path = createDirectPathWatch(performance.now(), options.profile === 'preview' ? undefined : options.onSlowSetup);
    try {
      const connection = createDirectPeer(options.iceServers, !options.publisher);
      pc = connection;
      if (typeof connection.addTransceiver !== 'function') {
        fail('unsupported');
        return;
      }
      connection.ontrack = ({ track: incoming }) => {
        if (pc !== connection || options.publisher || incoming.kind !== 'video') return;
        remote = incoming; options.onRemoteTrack(incoming);
      };
      connection.onicecandidate = ({ candidate }) => {
        if (pc === connection && candidate) candidates.add(candidate.toJSON());
      };
      connection.oniceconnectionstatechange = connection.onconnectionstatechange = () => check(connection);
      timer = setInterval(() => check(connection), 1000);
      if (options.publisher) {
        const nonce = crypto.getRandomValues(new Uint32Array(4));
        attempt = Array.from(nonce, (n) => n.toString(16).padStart(8, '0')).join('');
        // Bound video before the first packet, even while the sender cannot
        // yet accept setParameters() during offer/answer negotiation.
        const init: RTCRtpTransceiverInit = { direction: 'sendonly' };
        const size = encoderSize();
        init.sendEncodings = [{ ...desiredLimits(path.start, size).limits, scaleResolutionDownBy: size.scale }];
        sender = connection.addTransceiver('video', init).sender;
        void queue(connection, () => describe(connection, 'offer'));
      }
    } catch { fail('unsupported'); }
  }
  function setTrack(next: MediaStreamTrack | null) {
    if (disposed || !options.publisher || next === capture) return Promise.resolve();
    bitrate.reset(); measuredKbps = undefined;
    pacer?.dispose(); pacer = null;
    if (track && track !== capture) track.stop();
    capture = next;
    track = next;
    captureFps = 0;
    previewSample = null;
    overCapMs = 0;
    if (next && options.profile === 'preview' && typeof next.clone === 'function') {
      try { track = next.clone(); } catch { /* Keep native RTP caps if the track cannot be cloned. */ }
    }
    if (track && 'contentHint' in track) {
      if (options.profile !== 'preview') track.contentHint = 'text';
      if (options.profile === 'preview' || track.contentHint !== 'text') track.contentHint = 'detail';
    }
    const connection = pc;
    return connection ? queue(connection, () => bindTrack(connection)) : Promise.resolve();
  }
  function setAudioPressure(stressed: boolean) {
    if (disposed || localPressure === stressed) return;
    localPressure = stressed;
    const connection = pc;
    if (!connection) return;
    if (options.publisher) {
      if (!stressed) localPressureReleasedAt = performance.now();
      void queue(connection, () => applyLimits(connection));
    } else if (haveRemote) send({ kind: 'pressure', stressed });
  }
  return {
    setPeer, setTrack, receive, setAudioPressure, confirmFrame,
    bandwidth() {
      if (!pc || switching || path.recovering || (options.publisher && !track) || performance.now() - measuredAt > 5000) return undefined;
      return measuredKbps;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      peerId = null;
      if (track && track !== capture) track.stop();
      capture = null;
      track = null;
      close();
    },
  };
}
