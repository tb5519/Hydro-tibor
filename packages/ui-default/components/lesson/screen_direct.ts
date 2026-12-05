import { candidateKey, directCandidate, stunOnly } from './direct';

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
export interface ScreenEvidence extends ScreenSourceStats { lossPct?: number, jitterMs?: number, badMs?: number, fps?: number }
interface ScreenOptions {
  publisher: boolean;
  iceServers: RTCIceServer[];
  send: (signal: ScreenDirectSignal) => boolean;
  onRemoteTrack: (track: MediaStreamTrack | null) => void;
  onFallback: (reason: ScreenFallbackReason, evidence?: ScreenEvidence) => void;
  onReady?: () => void;
}

const CONNECT_MS = 12000;
const DISCONNECT_MS = 5500;
const QUALITY_MS = 10000;
const SAMPLE_MS = 1500;
const CANDIDATE_LIMIT = 64;
const normal = { maxBitrate: 3600000, maxFramerate: 30 };
const constrained = { maxBitrate: 1100000, maxFramerate: 12 };
const voiceFirst = { maxBitrate: 450000, maxFramerate: 5 };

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
  let track: MediaStreamTrack | null = null;
  let remote: MediaStreamTrack | null = null;
  let sender: RTCRtpSender | null = null;
  let disposed = false;
  let switching = false;
  let ready = false;
  let connected = false;
  let sampling = false;
  let attempt = '';
  let haveRemote = false;
  let description: { kind: 'offer' | 'answer', sdp: string } | null = null;
  let candidates: RTCIceCandidateInit[] = [];
  let waiting: ScreenDirectSignal[] = [];
  const seen = new Set<string>();
  let jobs: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = 0;
  let connectedAt = 0;
  let lastOffer = 0;
  let nextSample = 0;
  let disconnectedAt: number | null = null;
  let localPressure = false;
  let remotePressureUntil = 0;
  let pathPressureUntil = 0;
  let profile: typeof normal | null = null;
  let reportedFrames = 0;
  let lastProgress = -Infinity;
  let remoteFrames = 0;
  let lastRemoteProgress = -Infinity;
  let previous: RTCInboundRtpStreamStats | null = null;
  let lastSample = 0;
  let frozenMs = 0;
  let damageMs = 0;
  let pressureRefresh = 0;
  let source: ScreenSourceStats = {};
  let sourceAt = -Infinity;
  let receiverFps: number | undefined;
  let receiverAt = -Infinity;

  function fail(reason: ScreenFallbackReason, evidence?: ScreenEvidence) {
    if (disposed || !peerId || switching) return;
    switching = true;
    const now = performance.now();
    options.onFallback(reason, {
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
    if (peerId && attempt) options.send({ ...payload, attempt, targetStreamId: peerId });
  }
  function announce() {
    if (!description) return;
    send(description);
    candidates.forEach((candidate) => send({ kind: 'ice', candidate }));
    if (!options.publisher && localPressure) send({ kind: 'pressure', stressed: true });
    lastOffer = performance.now();
  }
  function queue(connection: RTCPeerConnection, work: () => Promise<void>) {
    jobs = jobs.then(async () => { if (pc === connection) await work(); })
      .catch(() => { if (pc === connection) fail('negotiation-failed'); });
    return jobs;
  }
  async function applyLimits(connection: RTCPeerConnection) {
    const out = sender;
    if (!out || pc !== connection) return;
    const now = performance.now();
    const desired = localPressure || now < remotePressureUntil ? voiceFirst : now < pathPressureUntil ? constrained : normal;
    if (desired === profile) return;
    // Refresh the transaction ID on retry. Older WebKit versions may reject optional priority/degradation fields.
    for (const enhanced of [true, false]) {
      try {
        const params = out.getParameters();
        if (!params.encodings?.length) return;
        if (enhanced) params.degradationPreference = 'maintain-resolution';
        for (const encoding of params.encodings) {
          Object.assign(encoding, desired);
          if (enhanced) {
            encoding.priority = 'low';
            encoding.networkPriority = 'low';
          }
        }
        await out.setParameters(params);
        if (pc === connection) profile = desired;
        return;
      } catch { if (pc !== connection) return; }
    }
  }
  async function bindTrack(connection: RTCPeerConnection) {
    if (!sender || pc !== connection) return;
    if (sender.track !== track) await sender.replaceTrack(track);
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
    seen.add(key);
    try { await connection.addIceCandidate(item); } catch { /* Other interfaces may connect. */ }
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
        remotePressureUntil = msg.stressed ? performance.now() + 16000 : 0;
        await applyLimits(connection);
      }
    });
  }
  async function sample(connection: RTCPeerConnection, now: number) {
    if (sampling || !connection.getStats) return;
    sampling = true;
    try {
      const stats = await connection.getStats();
      if (connection !== pc || switching) return;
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
        if (frames > 0) confirmFrame();
        if (Number.isSafeInteger(frames) && frames > reportedFrames && now - lastProgress >= 3000) {
          send({ kind: 'progress', frames, ...source });
          reportedFrames = frames; lastProgress = now;
        }
        void queue(connection, () => applyLimits(connection));
        return;
      }
      const elapsed = now - lastSample;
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
    } finally { if (pc === connection) sampling = false; }
  }
  function check(connection: RTCPeerConnection) {
    if (pc !== connection || switching) return;
    const now = performance.now();
    const state = connection.connectionState;
    const ice = connection.iceConnectionState;
    if (state === 'failed' || ice === 'failed') {
      fail('transport-failed');
      return;
    }
    const down = state === 'disconnected' || ice === 'disconnected';
    const up = !down && (state === 'connected' || ((!state || state === 'new') && (ice === 'connected' || ice === 'completed')));
    if (up) {
      if (!connected) {
        connected = true;
        connectedAt = now;
      }
      disconnectedAt = null;
      if (now >= nextSample) {
        nextSample = now + SAMPLE_MS;
        void sample(connection, now);
      }
      if (!options.publisher && localPressure && now >= pressureRefresh) {
        send({ kind: 'pressure', stressed: true }); pressureRefresh = now + 6000;
      }
      // Receivers always verify first paint. Sender stats fields are optional on WebKit.
      if (!options.publisher && !ready && now - connectedAt >= CONNECT_MS) fail('video-missing', { badMs: CONNECT_MS });
    } else if (connected || down) {
      if (disconnectedAt === null) disconnectedAt = now;
      if (now - disconnectedAt >= DISCONNECT_MS) fail('disconnected', { badMs: Math.round(now - disconnectedAt) });
    } else if (now - started >= CONNECT_MS) fail('connect-timeout', { badMs: Math.round(now - started) });
    else if (options.publisher && description && !haveRemote && now - lastOffer >= 1500) announce();
  }
  function close() {
    const old = pc;
    pc = null;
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
    description = null;
    haveRemote = false;
    attempt = '';
    seen.clear();
    candidates = [];
    waiting = [];
    jobs = Promise.resolve();
    switching = false;
    connected = false;
    ready = false;
    sampling = false;
    disconnectedAt = null;
    remotePressureUntil = 0;
    pathPressureUntil = 0;
    previous = null;
    frozenMs = 0;
    damageMs = 0;
    reportedFrames = 0;
    remoteFrames = 0;
    lastProgress = -Infinity;
    lastRemoteProgress = -Infinity;
    pressureRefresh = 0;
    source = {};
    sourceAt = -Infinity;
    receiverAt = -Infinity;
    receiverFps = undefined;
    nextSample = 0;
    lastSample = 0;
  }
  function setPeer(id: string | null) {
    if (disposed || id === peerId) return;
    close();
    peerId = id;
    if (!id) return;
    started = performance.now();
    try {
      const connection = new RTCPeerConnection({ iceServers: stunOnly(options.iceServers), bundlePolicy: 'max-bundle' });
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
        if (pc !== connection || !candidate || candidates.length >= CANDIDATE_LIMIT) return;
        const plain = candidate.toJSON();
        if (!directCandidate(plain)) return;
        candidates.push(plain);
        if (description) send({ kind: 'ice', candidate: plain });
      };
      connection.oniceconnectionstatechange = connection.onconnectionstatechange = () => check(connection);
      timer = setInterval(() => check(connection), 1000);
      if (options.publisher) {
        const nonce = crypto.getRandomValues(new Uint32Array(4));
        attempt = Array.from(nonce, (n) => n.toString(16).padStart(8, '0')).join('');
        sender = connection.addTransceiver('video', { direction: 'sendonly' }).sender;
        void queue(connection, () => describe(connection, 'offer'));
      }
    } catch { fail('unsupported'); }
  }
  function setTrack(next: MediaStreamTrack | null) {
    if (disposed || !options.publisher || next === track) return Promise.resolve();
    track = next;
    if (track && 'contentHint' in track) track.contentHint = 'detail';
    const connection = pc;
    return connection ? queue(connection, () => bindTrack(connection)) : Promise.resolve();
  }
  function setAudioPressure(stressed: boolean) {
    if (disposed || localPressure === stressed) return;
    localPressure = stressed;
    const connection = pc;
    if (!connection) return;
    if (options.publisher) void queue(connection, () => applyLimits(connection));
    else if (haveRemote) send({ kind: 'pressure', stressed });
  }
  return {
    setPeer, setTrack, receive, setAudioPressure, confirmFrame,
    dispose() {
      if (disposed) return;
      disposed = true;
      peerId = null;
      track = null;
      close();
    },
  };
}
