export interface LessonCameraPacket {
  codec: 'vp8'; data: string; key: boolean; frame: number;
}

const MAX_BYTES = 48 * 1024;
const MAX_WIDTH = 960;
const MAX_HEIGHT = 540;
// Lost references trigger explicit, repeated feedback. On an ordered stream
// a forced full picture every four seconds stalls voice and video behind it.
// Keep an infrequent safety refresh for peers that miss the recovery request.
const KEYFRAME_INTERVAL_MS = 20000;
const MAX_DECODER_BURST = 8;
const DECODER_CONFIG = { codec: 'vp8', optimizeForLatency: true };
const PROBE_CONFIG: VideoEncoderConfig = {
  codec: 'vp8', width: 320, height: 180, bitrate: 160000, framerate: 10, latencyMode: 'realtime',
};

function toBase64(bytes: Uint8Array) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

function unpack(packet: LessonCameraPacket, maxWidth: number, maxHeight: number, maxBytes: number) {
  if (typeof packet.data !== 'string' || packet.data.length > maxBytes * 4 / 3 || packet.data.length % 4) return null;
  let binary: string;
  try { binary = atob(packet.data); } catch { return null; }
  if (binary.length < 3 || binary.length > maxBytes) return null;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  if (packet.key !== !(bytes[0] & 1)) return null;
  if (packet.key) {
    if (bytes.length < 10 || bytes[3] !== 0x9d || bytes[4] !== 0x01 || bytes[5] !== 0x2a) return null;
    const width = (bytes[6] | bytes[7] << 8) & 0x3fff;
    const height = (bytes[8] | bytes[9] << 8) & 0x3fff;
    if (!width || !height || width > maxWidth || height > maxHeight) return null;
  }
  return bytes;
}

export function createLessonCameraCodec(doc: Document, hooks: {
  send(packet: LessonCameraPacket, ticket: number): boolean;
  publish(canvas: HTMLCanvasElement, ticket: number): void;
}, { maxWidth = MAX_WIDTH, maxHeight = MAX_HEIGHT, maxBitrate = 650000, maxBytes = MAX_BYTES, constantBitrate = false } = {}) {
  const win = doc.defaultView;
  let encoderSupported = false; let decoderSupported = false;
  let useConstantBitrate = false;
  let encoderFailed = false; let decoderFailed = false; let disposed = false;
  let encoder: VideoEncoder | null = null; let decoder: VideoDecoder | null = null;
  let currentConfig: VideoEncoderConfig | null = null;
  let wantKey = true; let waitingForKey = true;
  let lastKeySent = -Infinity; let lastSentFrame = 0; let lastReceivedFrame = -1;
  let lastOutput = 0; let lastEncodeAttempt = 0; let decodeWaitingSince: number | undefined; let lastDecodeAttempt = 0;
  let oversizedKeys = 0;
  let pendingKey: number | undefined;
  let paintedAt = -Infinity;
  const encoding = new Map<number, number>();
  const decoding = new Map<number, { ticket: number; fresh: (ticket: number) => boolean }>();
  const canvas = doc.createElement('canvas');
  let context: CanvasRenderingContext2D | null = null;
  const now = () => win!.performance.now();

  if (win?.VideoEncoder?.isConfigSupported && win.VideoFrame) {
    void win.VideoEncoder.isConfigSupported(PROBE_CONFIG).then(result => { encoderSupported = !!result.supported; }, () => {});
    if (constantBitrate) void win.VideoEncoder.isConfigSupported({ ...PROBE_CONFIG, bitrateMode: 'constant' })
      .then(result => { useConstantBitrate = !!result.supported; }, () => {});
  }
  if (win?.VideoDecoder?.isConfigSupported && win.EncodedVideoChunk) {
    void win.VideoDecoder.isConfigSupported(DECODER_CONFIG).then(result => { decoderSupported = !!result.supported; }, () => {});
  }

  function closeEncoder() {
    if (encoder && encoder.state !== 'closed') encoder.close();
    encoder = null; currentConfig = null; encoding.clear(); pendingKey = undefined; wantKey = true; lastKeySent = -Infinity; oversizedKeys = 0;
  }
  function closeDecoder() {
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = null; decoding.clear(); waitingForKey = true; paintedAt = -Infinity;
  }
  function openEncoder() {
    const instance = new win!.VideoEncoder({
      output(chunk) {
        if (instance !== encoder) return;
        lastOutput = now();
        const ticket = encoding.get(chunk.timestamp);
        // Real-time encoders may skip an input without producing a chunk.
        for (const stamp of encoding.keys()) if (stamp <= chunk.timestamp) encoding.delete(stamp);
        if (pendingKey !== undefined && chunk.timestamp >= pendingKey) pendingKey = undefined;
        const key = chunk.type === 'key';
        if (chunk.byteLength > maxBytes && key && ++oversizedKeys >= 3) {
          encoderFailed = true; closeEncoder(); return;
        }
        if (ticket === undefined || now() - chunk.timestamp / 1000 > 700 || chunk.byteLength > (key ? maxBytes : MAX_BYTES)) {
          wantKey = true; return;
        }
        if (wantKey && !key) return;
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        const packet: LessonCameraPacket = { codec: 'vp8', data: toBase64(bytes), key, frame: ++lastSentFrame };
        try {
          if (!hooks.send(packet, ticket)) { wantKey = true; return; }
          if (key) { wantKey = false; lastKeySent = now(); oversizedKeys = 0; }
        } catch { wantKey = true; }
      },
      error() { if (encoder === instance) { encoderFailed = true; closeEncoder(); } },
    });
    encoder = instance; lastOutput = now(); return instance;
  }
  function openDecoder() {
    const instance = new win!.VideoDecoder({
      output(frame) {
        try {
          if (instance !== decoder) return;
          decodeWaitingSince = undefined;
          const tracked = decoding.get(frame.timestamp);
          // VP8 outputs in presentation order. Frames skipped by a real-time
          // decoder can no longer produce output once a later timestamp arrives.
          for (const timestamp of decoding.keys()) if (timestamp <= frame.timestamp) decoding.delete(timestamp);
          if (!tracked || !tracked.fresh(tracked.ticket)) return;
          // TCP may release several related frames in a single browser task.
          // Decode every reference but avoid painting the whole batch in one
          // refresh. The last frame is always painted, including a still camera.
          if (decoding.size && now() - paintedAt < 24) return;
          if (frame.displayWidth > maxWidth || frame.displayHeight > maxHeight) return;
          if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
          if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
          context ||= canvas.getContext('2d');
          if (!context) { decoderFailed = true; closeDecoder(); return; }
          context.drawImage(frame, 0, 0);
          hooks.publish(canvas, tracked.ticket); paintedAt = now();
        } catch { decoderFailed = true; closeDecoder(); }
        finally { frame.close(); }
      },
      error() { if (decoder === instance) { decoderFailed = true; closeDecoder(); } },
    });
    decoder = instance; instance.configure(DECODER_CONFIG); return instance;
  }
  const canEncode = () => encoderSupported && !encoderFailed && !disposed;
  const canDecode = () => decoderSupported && !decoderFailed && !disposed;
  function reset(keepDisplayed = false) {
    closeEncoder(); closeDecoder(); encoderFailed = false; decoderFailed = false; lastReceivedFrame = -1; decodeWaitingSince = undefined;
    if (!keepDisplayed) context?.clearRect(0, 0, canvas.width, canvas.height);
  }
  return {
    canEncode, canDecode, needsKey: () => waitingForKey,
    requestKey(confirmedLoss = false) { if (now() - lastKeySent >= (confirmedLoss ? 150 : 500)) wantKey = true; },
    encode(source: HTMLVideoElement | HTMLCanvasElement, width: number, height: number, fps: number, bitrate: number, ticket: number) {
      if (!canEncode() || !Number.isSafeInteger(ticket) || ticket <= 0) return false;
      try {
        const at = now();
        if (encoding.size && at - lastOutput > 1200) {
          // Waking from a suspended capture is different from a native encoder
          // ignoring continuously submitted live frames.
          encoderFailed = at - lastEncodeAttempt <= 1200; closeEncoder();
          if (encoderFailed) return false;
        }
        lastEncodeAttempt = at;
        const codec = encoder || openEncoder();
        // encodeQueueSize drops when a native worker accepts the job, before
        // its output is ready. Submitting every following frame as another
        // key can swamp that worker precisely when a full-HD key is needed.
        if (codec.encodeQueueSize >= 1 || pendingKey !== undefined) return true;
        bitrate = Math.min(maxBitrate, Math.max(32000, Math.round(bitrate)));
        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > maxWidth || height > maxHeight) return false;
        if (currentConfig?.width !== width || currentConfig.height !== height || currentConfig.bitrate !== bitrate || currentConfig.framerate !== fps) {
          currentConfig = { codec: 'vp8', width, height, framerate: fps, bitrate, latencyMode: 'realtime',
            ...(useConstantBitrate && { bitrateMode: 'constant' as const }) };
          codec.configure(currentConfig); wantKey = true;
        }
        const timestamp = Math.round(now() * 1000);
        if (encoding.size >= 4) encoding.delete(encoding.keys().next().value);
        if (!encoding.size) lastOutput = now();
        const frame = new win!.VideoFrame(source, { timestamp });
        try {
          encoding.set(timestamp, ticket);
          const keyFrame = wantKey || now() - lastKeySent >= KEYFRAME_INTERVAL_MS;
          if (keyFrame) pendingKey = timestamp;
          codec.encode(frame, { keyFrame });
        } finally { frame.close(); }
        return true;
      } catch { encoderFailed = true; closeEncoder(); return false; }
    },
    decode(packet: LessonCameraPacket, ticket: number, fresh: (ticket: number) => boolean, referenceValid = fresh) {
      if (!canDecode() || packet.codec !== 'vp8' || !Number.isSafeInteger(ticket) || ticket <= 0
        || !Number.isSafeInteger(packet.frame) || packet.frame <= lastReceivedFrame) return false;
      if (!referenceValid(ticket) || !packet.key && (waitingForKey || packet.frame !== lastReceivedFrame + 1)) {
        closeDecoder(); return false;
      }
      try {
        const bytes = unpack(packet, maxWidth, maxHeight, maxBytes);
        if (!bytes) { closeDecoder(); return false; }
        const at = now();
        if (at - lastDecodeAttempt > 1200) decodeWaitingSince = undefined;
        lastDecodeAttempt = at;
        if (decodeWaitingSince !== undefined && at - decodeWaitingSince > 1200) {
          decoderFailed = true; closeDecoder(); return false;
        }
        let codec = decoder || openDecoder();
        // Two arrivals in quick succession are normal on Wi-Fi. Resetting a
        // healthy VP8 chain on each small burst costs an entire keyframe RTT.
        if (codec.decodeQueueSize >= MAX_DECODER_BURST || decoding.size >= MAX_DECODER_BURST) {
          closeDecoder();
          if (!packet.key) return false;
          codec = openDecoder();
        }
        decodeWaitingSince ??= at;
        lastReceivedFrame = packet.frame; waitingForKey = false;
        decoding.set(packet.frame, { ticket, fresh });
        codec.decode(new win!.EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.frame, data: bytes }));
        return true;
      } catch { decoderFailed = true; closeDecoder(); return false; }
    },
    reset,
    dispose() { disposed = true; reset(); },
  };
}
