export interface TrtcTicket {
  sdkAppId: number; userId: string; userSig: string; strRoomId: string;
  privateMapKey: string; peerUserId: string; expiresAt: number;
}

type VideoKind = 'camera' | 'screen';
type TrackKind = VideoKind | 'audio';
type ScreenMode = 'preview' | 'detail';
type Connection = 'connecting' | 'connected' | 'disconnected';
function sdkError(cause?: { code?: number; extraCode?: number }) {
  const code = Number(cause?.extraCode || cause?.code);
  const suffix = Number.isSafeInteger(code) && code ? `（${code}）` : '';
  return new Error(`课堂音视频暂时无法连接，请重试${suffix}`);
}
function temporaryEntryFailure(cause: { code?: number; extraCode?: number }) {
  return cause?.code === 5500 || [-10015, -10016, -100021, -100022, 70017].includes(cause?.extraCode);
}

interface TrtcOptions {
  onConnection?: (state: Connection) => void;
  onRemoteVideo?: (kind: VideoKind, available: boolean) => void;
  onAutoplayBlocked?: (blocked: boolean) => void;
  onError?: (error: Error) => void;
}

const loadSdk = async () => {
  // Official standalone browser distribution from trtc-sdk-v5@5.21.2 (ISC).
  // Import on classroom entry only. Webpack serves the hashed chunk from this site.
  const { default: sdk } = await import(/* webpackChunkName: "lesson-trtc-sdk" */ './vendor/trtc-sdk-v5.21.2.js');
  return sdk;
};

function screenProfile(track: MediaStreamTrack, mode: ScreenMode) {
  const { width = 1920, height = 1080 } = track.getSettings();
  const detail = mode === 'detail';
  // Current settings can still be the 480 px preview while its constraint
  // update is in flight. Use them for aspect ratio, not as the detail ceiling.
  const scale = Math.min((detail ? 1920 : 480) / width, (detail ? 1200 : 320) / height);
  return { width: Math.max(2, Math.round(width * scale / 2) * 2), height: Math.max(2, Math.round(height * scale / 2) * 2),
    frameRate: detail ? 30 : 3, bitrate: detail ? Math.max(1600, Math.min(6500, Math.round(width * height * scale * scale / 500))) : 220 };
}

export function createLessonTrtc(options: TrtcOptions, getSdk = loadSdk) {
  const tracks: Record<TrackKind, MediaStreamTrack | null> = { audio: null, camera: null, screen: null };
  const views: Record<VideoKind, HTMLElement | null> = { camera: null, screen: null };
  let mode: ScreenMode = 'preview';
  let muted = false;
  let disposed = false;
  let ticket: TrtcTicket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;
  let work = Promise.resolve();
  const enqueue = (job: () => Promise<void>) => {
    const next = work.then(job);
    work = next.catch(() => {});
    return next;
  };
  // UI callbacks receive no credentials or signed URLs, including on SDK errors.
  const failed = (cause?) => options.onError?.(sdkError(cause));
  const streamType = (sdk, kind: VideoKind) => kind === 'camera' ? sdk.TYPE.STREAM_TYPE_MAIN : sdk.TYPE.STREAM_TYPE_SUB;
  type Published = { source: MediaStreamTrack; owned: MediaStreamTrack; mode: ScreenMode };
  interface Room {
    sdk: any; client: any; ticket: TrtcTicket; joined: boolean; lost: boolean; kicked: boolean;
    published: Partial<Record<TrackKind, Published>>; available: Set<VideoKind>;
    playing: Partial<Record<VideoKind, HTMLElement>>; audioAvailable: boolean; audioMuted?: boolean;
    resumes: Map<string, () => Promise<void>>; copies: Map<MediaStreamTrack, TrackKind>;
  }
  let room: Room | null = null;
  const active = (r: Room) => !disposed && r === room;
  const eventJob = (r: Room, job: () => Promise<void>) => {
    void enqueue(async () => { if (active(r) && r.joined && !r.lost) await job(); }).catch(failed);
  };

  const syncTrack = async (r: Room, kind: TrackKind) => {
    const source = tracks[kind]?.readyState === 'live' ? tracks[kind] : null;
    let old = r.published[kind];
    if (old && (!source || old.owned.readyState === 'ended')) {
      if (kind === 'audio') await r.client.stopLocalAudio();
      if (kind === 'camera') await r.client.stopLocalVideo();
      if (kind === 'screen') await r.client.stopScreenShare();
      old.owned.stop(); r.copies.delete(old.owned); delete r.published[kind];
      // A new grant may have arrived while the revoked sender was stopping.
      if (source !== tracks[kind]) return;
      old = undefined;
    }
    if (!source) return;
    if (old?.source === source && (kind !== 'screen' || old.mode === mode)) return;
    // The SDK may stop its capture on unpublish/exit. The classroom retains
    // ownership of the device grant, the local preview and the original track.
    const owned = old?.source === source ? old.owned : source.clone();
    r.copies.set(owned, kind);
    const profileMode = mode;
    try {
      if (kind === 'audio') {
        const config = { option: { audioTrack: owned } };
        if (old) await r.client.updateLocalAudio(config); else await r.client.startLocalAudio(config);
      } else if (kind === 'camera') {
        const config = { option: { videoTrack: owned, qosPreference: r.sdk.TYPE.QOS_PREFERENCE_SMOOTH,
          profile: { width: 640, height: 360, frameRate: 30, bitrate: 900 } } };
        if (old) await r.client.updateLocalVideo(config); else await r.client.startLocalVideo(config);
      } else {
        if ('contentHint' in owned) owned.contentHint = 'detail';
        const profile = screenProfile(source, profileMode);
        // Clones keep their own capture constraints. Upgrade this encoder's
        // input too when the teacher pulls a preview out into a larger window.
        try {
          await owned.applyConstraints?.({ width: { ideal: profile.width }, height: { ideal: profile.height },
            frameRate: { ideal: profile.frameRate, max: profile.frameRate } });
        } catch { /* Browsers can restrict capture constraints. Keep the live grant and configure the encoder below. */ }
        if (owned.readyState === 'ended') { r.copies.delete(owned); return; }
        const config = { option: { videoTrack: owned, qosPreference: r.sdk.TYPE.QOS_PREFERENCE_CLEAR, profile } };
        if (old && old.owned === owned) await r.client.updateScreenShare({ option: { profile: config.option.profile, qosPreference: config.option.qosPreference } });
        else if (old) await r.client.updateScreenShare(config);
        else await r.client.startScreenShare({ ...config, streamType: r.sdk.TYPE.STREAM_TYPE_SUB });
      }
      if (old && old.owned !== owned) { old.owned.stop(); r.copies.delete(old.owned); }
      r.published[kind] = { source, owned, mode: profileMode };
    } catch (error) {
      const withdrawn = owned.readyState === 'ended' && (disposed || tracks[kind] !== source || !r.copies.has(owned));
      if (owned !== old?.owned) { owned.stop(); r.copies.delete(owned); }
      if (!withdrawn) throw error;
    }
  };

  const syncView = async (r: Room, kind: VideoKind) => {
    const view = views[kind];
    const previous = r.playing[kind];
    const id = { userId: r.ticket.peerUserId, streamType: streamType(r.sdk, kind) };
    if (!r.available.has(kind)) { delete r.playing[kind]; return; }
    if (!view) {
      if (previous) await r.client.stopRemoteVideo(id);
      delete r.playing[kind]; return;
    }
    if (previous === view) return;
    const config = { ...id, view, option: { fillMode: kind === 'screen' ? 'contain' : 'cover' } };
    if (previous) await r.client.updateRemoteVideo(config); else await r.client.startRemoteVideo(config);
    r.playing[kind] = view;
  };
  const syncAudio = async (r: Room) => {
    if (!r.audioAvailable || r.audioMuted === muted) return;
    const next = muted;
    await r.client.muteRemoteAudio(r.ticket.peerUserId, next);
    r.audioMuted = next;
  };
  const resetRemote = (r: Room) => {
    for (const kind of r.available) options.onRemoteVideo?.(kind, false);
    r.available.clear(); r.playing = {}; r.audioAvailable = false; r.audioMuted = undefined;
    if (r.resumes.size) { r.resumes.clear(); options.onAutoplayBlocked?.(false); }
  };
  const close = async (r: Room) => {
    r.client.off('*'); resetRemote(r);
    for (const track of r.copies.keys()) track.stop();
    r.copies.clear();
    try { if (r.joined) await r.client.exitRoom(); }
    finally { await r.client.destroy(); }
  };
  const scheduleRetry = () => {
    if (disposed || retry || !ticket || ticket.expiresAt <= Date.now() || room?.kicked) return;
    retry = setTimeout(() => {
      retry = undefined;
      void enqueue(connect).catch(failed);
    }, retryDelay);
    retryDelay = Math.min(30000, retryDelay * 2);
  };

  function listen(r: Room) {
    const { client, sdk } = r;
    const on = (event: string, handler) => client.on(sdk.EVENT[event], (...args) => { if (active(r)) handler(...args); });
    const peer = (userId: string) => userId === r.ticket.peerUserId;
    for (const available of [true, false]) {
      on(available ? 'REMOTE_VIDEO_AVAILABLE' : 'REMOTE_VIDEO_UNAVAILABLE', ({ userId, streamType: type }) => {
        if (!peer(userId) || ![sdk.TYPE.STREAM_TYPE_MAIN, sdk.TYPE.STREAM_TYPE_SUB].includes(type)) return;
        const kind = type === sdk.TYPE.STREAM_TYPE_SUB ? 'screen' : 'camera';
        if (available) r.available.add(kind); else { r.available.delete(kind); delete r.playing[kind]; }
        options.onRemoteVideo?.(kind, available); eventJob(r, () => syncView(r, kind));
      });
      on(available ? 'REMOTE_AUDIO_AVAILABLE' : 'REMOTE_AUDIO_UNAVAILABLE', ({ userId }) => {
        if (!peer(userId)) return;
        r.audioAvailable = available; r.audioMuted = undefined; eventJob(r, () => syncAudio(r));
      });
    }
    on('REMOTE_USER_EXIT', ({ userId }) => { if (peer(userId)) resetRemote(r); });
    on('ERROR', (cause) => {
      // 5502 is the SDK's terminal reconnect failure after a long outage.
      // Its internal re-entry may have used the original ten-minute ticket.
      if (cause?.extraCode === 5502 && !r.kicked) {
        r.lost = true; options.onConnection?.('disconnected'); scheduleRetry();
      } else failed(cause);
    });
    on('AUTOPLAY_FAILED', ({ userId, mediaType, resume }) => {
      if ((userId && !peer(userId)) || typeof resume !== 'function') return;
      r.resumes.set(mediaType, resume); options.onAutoplayBlocked?.(true);
    });
    on('CONNECTION_STATE_CHANGED', ({ state, isReconnecting }) => {
      if (state === 'CONNECTED' || state === 'RECONNECTED') {
        r.lost = false; options.onConnection?.('connected');
      } else if (state === 'CONNECTING' || state === 'RECONNECTING' || isReconnecting) options.onConnection?.('connecting');
      else if (state === 'DISCONNECTED' && r.joined) {
        r.lost = true; options.onConnection?.('disconnected'); scheduleRetry();
      }
    });
    on('KICKED_OUT', () => {
      r.kicked = true; r.lost = true; clearTimeout(retry); retry = undefined;
      resetRemote(r); options.onConnection?.('disconnected'); failed();
    });
  }

  async function connect() {
    const next = ticket;
    if (disposed || !next) return;
    if (room && room.ticket.sdkAppId === next.sdkAppId && room.ticket.strRoomId === next.strRoomId
      && room.ticket.userId === next.userId && room.ticket.peerUserId === next.peerUserId) {
      if (room.kicked || !room.lost) { room.ticket = next; return; }
    }
    if (next.expiresAt <= Date.now()) throw new Error('课堂音视频凭证已过期');
    if (room) { const old = room; room = null; await close(old); }
    if (disposed || ticket !== next) return;
    const sdk = await getSdk();
    if (disposed || ticket !== next) return;
    const r: Room = { sdk, client: sdk.create({ enableAutoPlayDialog: false }), ticket: next,
      joined: false, lost: false, kicked: false, published: {}, available: new Set(), playing: {}, audioAvailable: false, resumes: new Map(), copies: new Map() };
    room = r; listen(r); options.onConnection?.('connecting');
    try {
      await r.client.enterRoom({ sdkAppId: next.sdkAppId, userId: next.userId, userSig: next.userSig, strRoomId: next.strRoomId,
        privateMapKey: next.privateMapKey, scene: sdk.TYPE.SCENE_RTC, autoReceiveAudio: false, autoReceiveVideo: false, enableAutoPlayDialog: false });
      r.joined = true;
    } catch (error) {
      if (room === r) room = null;
      await close(r); if (!disposed) options.onConnection?.('disconnected');
      if (temporaryEntryFailure(error)) scheduleRetry();
      throw sdkError(error);
    }
    if (!active(r)) return;
    clearTimeout(retry); retry = undefined; retryDelay = 1000;
    options.onConnection?.('connected');
    // Each source is independent. A denied camera must not prevent audio.
    const jobs = await Promise.allSettled([
      ...(['audio', 'camera', 'screen'] as const).map((kind) => syncTrack(r, kind)),
      ...(['camera', 'screen'] as const).map((kind) => syncView(r, kind)), syncAudio(r),
    ]);
    if (jobs.some((result) => result.status === 'rejected')) failed();
  }
  const update = (job: (r: Room) => Promise<void>) => enqueue(async () => {
    if (!disposed && room?.joined && !room.lost) {
      try { await job(room); } catch (error) { throw sdkError(error); }
    }
  });
  const setTrack = (kind: TrackKind, value: MediaStreamTrack | null) => {
    tracks[kind] = value;
    // A congested SDK operation may be ahead of this request in the queue.
    // Stop both published and in-flight clones at the moment consent is withdrawn.
    if (!value && room) for (const [copy, media] of room.copies) {
      if (media === kind) { copy.stop(); room.copies.delete(copy); }
    }
    return update((r) => syncTrack(r, kind));
  };
  return {
    join(next: TrtcTicket) {
      if (disposed) return Promise.reject(new Error('课堂已关闭'));
      if (!Number.isSafeInteger(next?.sdkAppId) || next.sdkAppId <= 0 || !next.userId || !next.userSig || !next.strRoomId || !next.peerUserId
        || !Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now()
        || next.userId === next.peerUserId || !next.privateMapKey) return Promise.reject(new Error('缺少课堂音视频凭证'));
      ticket = next; return enqueue(connect);
    },
    setAudio: (track: MediaStreamTrack | null) => setTrack('audio', track),
    setCamera: (track: MediaStreamTrack | null) => setTrack('camera', track),
    setScreen(track: MediaStreamTrack | null, next: ScreenMode) { mode = next; return setTrack('screen', track); },
    setRemoteView(kind: VideoKind, view: HTMLElement | null) { views[kind] = view; return update((r) => syncView(r, kind)); },
    setRemoteAudioMuted(value: boolean) { muted = value; return update(syncAudio); },
    async resumePlayback() {
      const r = room;
      if (!r || disposed) return;
      // Call resume synchronously from the click, before crossing an await.
      const resumes = [...r.resumes.entries()];
      await Promise.all(resumes.map(async ([key, resume]) => {
        await resume(); if (r.resumes.get(key) === resume) r.resumes.delete(key);
      }));
      if (active(r)) options.onAutoplayBlocked?.(!!r.resumes.size);
    },
    dispose() {
      disposed = true; clearTimeout(retry); ticket = null;
      // Permission revocation / leaving must also stop clones waiting for an
      // in-flight publish. Room cleanup can await the SDK on a slow network.
      if (room) for (const track of room.copies.keys()) track.stop();
      tracks.audio = null; tracks.camera = null; tracks.screen = null;
      views.camera = null; views.screen = null;
      return enqueue(async () => { if (room) { const old = room; room = null; await close(old); } });
    },
  };
}
