type Kind = 'audio' | 'video';
type Connection = 'connecting' | 'connected' | 'disconnected';
type Fallback = 'unsupported' | 'timeout' | 'failed' | 'quality';

type SignalData = { kind: 'offer' | 'answer', sdp: string }
  | { kind: 'ice', candidate: RTCIceCandidateInit }
  | { kind: 'media', audio: boolean, video: boolean };

export type DirectSignal = SignalData & { attempt: string, targetStreamId: string, streamId?: string };

interface DirectOptions {
  teacher: boolean;
  iceServers: RTCIceServer[];
  send: (signal: DirectSignal) => boolean;
  onRemoteTrack: (kind: Kind, track: MediaStreamTrack | null) => void;
  isCameraVisible?: () => boolean;
  onConnection?: (state: Connection) => void;
  onFallback: (reason: Fallback) => void;
}

const kinds: Kind[] = ['audio', 'video'];
const JOIN_TIMEOUT = 12000;
const DISCONNECTED_GRACE = 5500;
const STATS_INTERVAL = 2000;
const BAD_MEDIA_TIME = 6000;
const NO_VIDEO_TIME = 10000;
const CANDIDATE_LIMIT = 64;

function stunOnly(servers: RTCIceServer[]) {
  return (servers || []).map(({ urls }) => ({
    urls: (Array.isArray(urls) ? urls : [urls]).filter((url) => /^stuns?:/i.test(url)),
  })).filter(({ urls }) => urls.length);
}

function directCandidate(candidate: RTCIceCandidateInit) {
  return typeof candidate?.candidate === 'string' && candidate.candidate.length > 0
    && !/\btyp\s+relay\b/i.test(candidate.candidate);
}

function candidateKey(candidate: RTCIceCandidateInit) {
  return JSON.stringify([candidate.sdpMid, candidate.sdpMLineIndex, candidate.candidate]);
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

// Use interval deltas: a dropped packet or a freeze early in a lesson must not poison its later samples.
function impaired(current: InboundStats, previous: InboundStats, seconds: number): boolean {
  const lost = elapsedCounter(current, previous, 'packetsLost') || 0;
  const received = elapsedCounter(current, previous, 'packetsReceived') || 0;
  const loss = lost / Math.max(1, lost + received);
  const jitter = Number(current.jitter) || 0;
  const buffered = elapsedCounter(current, previous, 'jitterBufferDelay') || 0;
  const emitted = elapsedCounter(current, previous, 'jitterBufferEmittedCount') || 0;
  if ((lost >= 3 && loss >= 0.12) || (emitted && buffered / emitted > 0.35 && jitter > 0.12)) return true;
  if ((current.kind || current.mediaType) === 'audio') {
    const samples = elapsedCounter(current, previous, 'totalSamplesReceived') || 0;
    const concealed = elapsedCounter(current, previous, 'concealedSamples') || 0;
    const silent = elapsedCounter(current, previous, 'silentConcealedSamples') || 0;
    // Silence with Opus DTX can legitimately produce almost no packets.
    return (samples > 0 && (concealed - silent) / samples > 0.18)
      || (received > 8 && jitter > 0.15 && loss > 0.04);
  }
  const frames = elapsedCounter(current, previous, 'framesDecoded') ?? elapsedCounter(current, previous, 'framesReceived');
  const frozen = elapsedCounter(current, previous, 'totalFreezesDuration') || 0;
  return (frames !== undefined && frames / seconds < 3) || frozen > seconds * 0.65
    || (frames !== undefined && frames / seconds < 5 && (jitter > 0.09 || loss > 0.04));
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
  let started = 0;
  let connectedEver = false;
  let disconnectedAt: number | null = null;
  let lastOffer = 0;
  let lastState: Connection | null = null;
  let nextSample = 0;
  let sampling = false;
  let sampleAt: number | null = null;
  let previousRows = new Map<string, InboundStats>();
  let badFor = { audio: 0, video: 0 };
  let videoMissingFor = 0;
  let remote = emptyTracks();
  let advertised = { audio: false, video: false };
  let candidates: RTCIceCandidateInit[] = [];
  let received = new Set<string>();
  let waiting: DirectSignal[] = [];

  function fallback(reason: Fallback) {
    if (disposed || !peerId || fallbackRequested) return;
    fallbackRequested = true;
    options.onFallback(reason);
  }

  function state(next: Connection) {
    if (lastState === next) return;
    lastState = next;
    options.onConnection?.(next);
  }

  function send(data: SignalData) {
    if (disposed || !peerId || !attempt) return;
    options.send({ ...data, attempt, targetStreamId: peerId });
  }

  function active(track: MediaStreamTrack | null) {
    return !!track && track.enabled && !track.muted && track.readyState === 'live';
  }

  function publishStatus() {
    if (localDescription) send({ kind: 'media', audio: active(local.audio), video: active(local.video) });
  }

  function publishDescription() {
    if (!localDescription) return;
    send(localDescription);
    candidates.forEach((candidate) => send({ kind: 'ice', candidate }));
    publishStatus();
    lastOffer = performance.now();
  }

  function reflect(kind: Kind) {
    const track = advertised[kind] && remote[kind]?.readyState === 'live' ? remote[kind] : null;
    if (track === displayed[kind]) return;
    displayed[kind] = track;
    options.onRemoteTrack(kind, track);
  }

  function clearHistory() {
    previousRows.clear();
    sampleAt = null;
    badFor = { audio: 0, video: 0 };
    videoMissingFor = 0;
  }

  function close() {
    const old = pc;
    pc = null;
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
    candidates = [];
    received = new Set();
    waiting = [];
    lastState = null;
    disconnectedAt = null;
    connectedEver = false;
    sampling = false;
    nextSample = 0;
    clearHistory();
  }

  function enqueue(connection: RTCPeerConnection, job: () => Promise<void>) {
    pending = pending.then(async () => {
      if (connection === pc) await job();
    }).catch(() => { if (connection === pc) fallback('failed'); });
    return pending;
  }

  function sender(connection: RTCPeerConnection, kind: Kind) {
    return connection.getTransceivers().find((t) => t.receiver.track.kind === kind)?.sender;
  }

  async function applyTrack(connection: RTCPeerConnection, kind: Kind) {
    const output = sender(connection, kind);
    if (!output || output.track === local[kind]) return;
    await output.replaceTrack(local[kind]);
  }

  async function initDescription(connection: RTCPeerConnection, kind: 'offer' | 'answer') {
    await Promise.all(kinds.map((key) => applyTrack(connection, key)));
    if (pc !== connection) return;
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
    received.add(key);
    // Other interfaces or address families may still produce a valid pair.
    try { await connection.addIceCandidate(candidate); } catch { /* ICE will determine connectivity. */ }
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
          if (kind === 'video') videoMissingFor = 0;
          for (const [id, row] of previousRows) {
            if ((row.kind || row.mediaType) === kind) previousRows.delete(id);
          }
        }
        reflect(kind);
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
      const sdp = msg.sdp.replace(/^a=candidate:.*\btyp\s+relay\b[^\r\n]*(?:\r?\n|$)/gmi, '');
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

  async function sample(connection: RTCPeerConnection) {
    if (sampling || !connection.getStats) return;
    sampling = true;
    try {
      const report = await connection.getStats();
      if (pc !== connection || fallbackRequested || lastState !== 'connected') return;
      const now = performance.now();
      const dt = sampleAt === null ? 0 : now - sampleAt;
      // Sleeping Macs and throttled background tabs can skip entire sample windows.
      if (!dt || dt > STATS_INTERVAL * 2.5) clearHistory();
      const interval = sampleAt === null ? 0 : dt;
      sampleAt = now;
      const rows = new Map<string, InboundStats>();
      const seen = { audio: false, video: false };
      const bad = { audio: false, video: false };
      const healthy = { audio: false, video: false };
      const visible = options.isCameraVisible?.() ?? (typeof document === 'undefined' || document.visibilityState !== 'hidden');
      report.forEach((row) => {
        if (row.type !== 'inbound-rtp' || row.isRemote) return;
        const kind: Kind = row.kind || row.mediaType;
        if (!advertised[kind] || (kind === 'video' && !visible)) return;
        rows.set(row.id, row);
        seen[kind] = true;
        const past = previousRows.get(row.id);
        if (past && interval) {
          if (impaired(row, past, interval / 1000)) bad[kind] = true;
          // WebKit and Chromium can retain an idle SSRC after a camera or microphone switch.
          else if (row.packetsReceived > past.packetsReceived) healthy[kind] = true;
        }
      });
      for (const kind of kinds) badFor[kind] = bad[kind] && !healthy[kind] ? badFor[kind] + interval : 0;
      videoMissingFor = advertised.video && visible && !seen.video ? videoMissingFor + interval : 0;
      previousRows = rows;
      if (badFor.audio >= BAD_MEDIA_TIME || badFor.video >= BAD_MEDIA_TIME || videoMissingFor >= NO_VIDEO_TIME) fallback('quality');
    } catch { /* Some Safari versions omit stats while the document is being suspended. */ } finally {
      if (pc === connection) sampling = false;
    }
  }

  function check(connection: RTCPeerConnection) {
    if (connection !== pc || fallbackRequested) return;
    const now = performance.now();
    const ice = connection.iceConnectionState;
    const transport = connection.connectionState;
    if (ice === 'failed' || transport === 'failed') { fallback('failed'); return; }
    const down = ice === 'disconnected' || transport === 'disconnected';
    if (!down && (transport === 'connected' || ((!transport || transport === 'new') && (ice === 'connected' || ice === 'completed')))) {
      state('connected');
      disconnectedAt = null;
      connectedEver = true;
      if (now >= nextSample) {
        nextSample = now + STATS_INTERVAL;
        void sample(connection);
      }
    } else if (connectedEver || down) {
      if (disconnectedAt === null) {
        disconnectedAt = now;
        clearHistory();
        state('disconnected');
      }
      if (now - disconnectedAt >= DISCONNECTED_GRACE) fallback('timeout');
    } else if (now - started >= JOIN_TIMEOUT) {
      fallback('timeout');
    } else if (options.teacher && localDescription && !remoteDescription && now - lastOffer >= 2000) {
      publishDescription();
    }
  }

  function setPeer(id: string | null) {
    if (disposed || id === peerId) return;
    close();
    peerId = id;
    if (!id || fallbackRequested) return;
    started = performance.now();
    state('connecting');
    try {
      const connection = new RTCPeerConnection({ iceServers: stunOnly(options.iceServers), bundlePolicy: 'max-bundle' });
      pc = connection;
      if (typeof connection.addTransceiver !== 'function') { fallback('unsupported'); return; }
      connection.ontrack = ({ track }) => {
        if (connection !== pc || !kinds.includes(track.kind as Kind)) return;
        const kind = track.kind as Kind;
        remote[kind] = track;
        track.addEventListener('ended', () => { if (connection === pc) reflect(kind); }, { once: true });
        reflect(kind);
      };
      connection.onicecandidate = ({ candidate }) => {
        if (connection !== pc || !candidate || candidates.length >= CANDIDATE_LIMIT) return;
        const plain = candidate.toJSON();
        if (!directCandidate(plain)) return;
        candidates.push(plain);
        if (localDescription) send({ kind: 'ice', candidate: plain });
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
    } catch { fallback('unsupported'); }
  }

  function watchCapture(kind: Kind, track: MediaStreamTrack | null) {
    if (local[kind] === track) return;
    for (const event of ['mute', 'unmute', 'ended']) {
      local[kind]?.removeEventListener(event, publishStatus);
      track?.addEventListener(event, publishStatus);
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
    activeMedia() {
      return !!pc && !disposed && lastState === 'connected' && kinds.some((kind) =>
        active(sender(pc, kind)?.track) || active(displayed[kind]));
    },
    setAudio: (track: MediaStreamTrack | null) => setTrack('audio', track),
    setCamera: (track: MediaStreamTrack | null) => setTrack('video', track),
    dispose() {
      disposed = true; peerId = null; close();
      kinds.forEach(kind => watchCapture(kind, null));
    },
  };
}
