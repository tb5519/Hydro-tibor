export interface TrtcTicket {
  sdkAppId: number; userId: string; userSig: string; strRoomId: string;
  privateMapKey: string; peerUserId: string; expiresAt: number;
}

type VideoKind = 'camera' | 'screen';
type TrackKind = VideoKind | 'audio';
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
  screenPublisher?: 'teacher' | 'student';
  onConnection?: (state: Connection) => void;
  onNetworkPressure?: () => void;
  onPrimaryReady?: (ready: boolean) => void;
  onRemoteAudioReady?: (ready: boolean) => void;
  onRemoteVideo?: (kind: VideoKind, available: boolean) => void;
  onAutoplayBlocked?: (blocked: boolean, kind: TrackKind) => void;
  onError?: (error: Error) => void;
}

const importSdk = async () => {
  // Official standalone browser distribution from trtc-sdk-v5@5.21.2 (ISC).
  // Webpack serves this chunk from our own site. No credentials or client are needed.
  const { default: sdk } = await import(/* webpackChunkName: "lesson-trtc-sdk" */ './vendor/trtc-sdk-v5.21.2.js');
  return sdk;
};

// Cache only the module, never a client or a room ticket. A failed speculative
// download must not poison the later, server-confirmed handoff.
let sdkModule: ReturnType<typeof importSdk> | undefined;
function loadSdk() {
  sdkModule ??= importSdk().catch((error) => { sdkModule = undefined; throw error; });
  return sdkModule;
}
export function prepareLessonTrtc() {
  void loadSdk().catch(() => {});
}

function screenProfile(track: MediaStreamTrack, publisher: TrtcOptions['screenPublisher']) {
  const settings = track.getSettings();
  const width = settings.width > 0 ? settings.width : 1920;
  const height = settings.height > 0 ? settings.height : 1080;
  if (publisher === 'teacher') {
    // The teacher already selects a full-resolution monitor. Upscaling a smaller
    // source here makes small glyphs soft before the viewer can choose a zoom.
    const scale = Math.min(1, 1920 / width, 1080 / height);
    const encodedWidth = Math.max(2, Math.floor(width * scale / 2) * 2);
    const encodedHeight = Math.max(2, Math.floor(height * scale / 2) * 2);
    // Give moving text and syntax highlighting more headroom at 30 fps. This
    // is an encoder target; congestion control can still spend less on static pages.
    const bitrate = Math.max(1000, Math.round(6000 * encodedWidth * encodedHeight / (1920 * 1080)));
    return { width: encodedWidth, height: encodedHeight, frameRate: 30, bitrate };
  }
  // A learner's docked preview is intentionally small. On detach, enlarge the
  // capture clone to its high-detail target independently of that preview.
  const scale = Math.min(1920 / width, 1200 / height);
  return { width: Math.max(2, Math.round(width * scale / 2) * 2), height: Math.max(2, Math.round(height * scale / 2) * 2),
    frameRate: 30, bitrate: Math.max(1600, Math.min(6500, Math.round(width * height * scale * scale / 500))) };
}

export function createLessonTrtc(options: TrtcOptions, getSdk = loadSdk) {
  const tracks: Record<TrackKind, MediaStreamTrack | null> = { audio: null, camera: null, screen: null };
  const views: Record<VideoKind, HTMLElement | null> = { camera: null, screen: null };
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
  type ScreenDirection = 'send' | 'receive';
  type ScreenRate = { at: number; kbps: number };
  type Published = { source: MediaStreamTrack; owned: MediaStreamTrack };
  type Operation = TrackKind | 'remote-screen' | 'remote-audio';
  type OperationRetry = { delay: number; timer?: ReturnType<typeof setTimeout> };
  interface Room {
    sdk: any; client: any; ticket: TrtcTicket; joined: boolean; lost: boolean; reconnecting: boolean; kicked: boolean;
    published: Partial<Record<TrackKind, Published>>; available: Set<VideoKind>;
    playing: Partial<Record<VideoKind, HTMLElement>>; audioAvailable: boolean; audioMuted?: boolean;
    resumes: Map<TrackKind, () => Promise<void>>; copies: Map<MediaStreamTrack, TrackKind>;
    retries: Partial<Record<Operation, OperationRetry>>;
    screenRates: Partial<Record<ScreenDirection, ScreenRate>>;
    sending: Set<TrackKind>; restartPublish: Set<TrackKind>; audioPlaying: boolean;
  }
  let room: Room | null = null;
  const active = (r: Room) => !disposed && r === room;
  let primaryReady = false;
  let remoteAudioReady = false;
  function reportReadiness() {
    const r = room;
    const online = r && active(r) && r.joined && !r.lost && !r.reconnecting && !r.kicked;
    const kind = tracks.audio?.readyState === 'live' ? 'audio' : tracks.camera?.readyState === 'live' ? 'camera' : null;
    const localReady = !!online && (!kind || (r.sending.has(kind) && r.published[kind]?.source === tracks[kind]
      && r.published[kind].owned.readyState === 'live'));
    const audioReady = !!online && r.audioAvailable && r.audioPlaying && !muted && r.audioMuted === false;
    if (primaryReady !== localReady) { primaryReady = localReady; options.onPrimaryReady?.(localReady); }
    if (remoteAudioReady !== audioReady) { remoteAudioReady = audioReady; options.onRemoteAudioReady?.(audioReady); }
  }
  const eventJob = (r: Room, job: () => Promise<void>) => {
    void enqueue(async () => { if (active(r) && r.joined && !r.lost) await job(); }).catch(failed);
  };

  const publishTrack = async (r: Room, kind: TrackKind) => {
    const source = tracks[kind]?.readyState === 'live' ? tracks[kind] : null;
    let old = r.published[kind];
    if (old && (!source || old.owned.readyState === 'ended' || r.restartPublish.has(kind))) {
      r.sending.delete(kind);
      if (kind === 'audio') await r.client.stopLocalAudio();
      if (kind === 'camera') await r.client.stopLocalVideo();
      if (kind === 'screen') await r.client.stopScreenShare();
      old.owned.stop(); r.copies.delete(old.owned); delete r.published[kind];
      // A new grant may have arrived while the revoked sender was stopping.
      if (source !== tracks[kind]) return;
      old = undefined;
    }
    r.restartPublish.delete(kind);
    if (!source) return;
    if (old?.source === source) return;
    // The SDK may stop its capture on unpublish/exit. The classroom retains
    // ownership of the device grant, the local preview and the original track.
    const owned = source.clone();
    r.copies.set(owned, kind);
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
        const profile = screenProfile(source, options.screenPublisher);
        // Clones keep their own capture constraints. Upgrade this encoder's
        // input too when the teacher pulls a preview out into a larger window.
        try {
          await owned.applyConstraints?.({ width: { ideal: profile.width }, height: { ideal: profile.height },
            frameRate: { ideal: profile.frameRate, max: profile.frameRate } });
        } catch { /* Browsers can restrict capture constraints. Keep the live grant and configure the encoder below. */ }
        if (owned.readyState === 'ended') { r.copies.delete(owned); return; }
        const config = { option: { videoTrack: owned, qosPreference: r.sdk.TYPE.QOS_PREFERENCE_CLEAR, profile } };
        if (old) await r.client.updateScreenShare(config);
        else await r.client.startScreenShare({ ...config, streamType: r.sdk.TYPE.STREAM_TYPE_SUB });
      }
      if (old) { old.owned.stop(); r.copies.delete(old.owned); }
      r.published[kind] = { source, owned };
    } catch (error) {
      const withdrawn = owned.readyState === 'ended' && (disposed || tracks[kind] !== source || !r.copies.has(owned));
      owned.stop(); r.copies.delete(owned);
      if (!withdrawn) throw error;
    }
  };

  const playView = async (r: Room, kind: VideoKind, reattach = false) => {
    const view = views[kind];
    const previous = r.playing[kind];
    const id = { userId: r.ticket.peerUserId, streamType: streamType(r.sdk, kind) };
    if (!view) {
      if (previous) await r.client.stopRemoteVideo(id);
      delete r.playing[kind]; return;
    }
    if (!r.available.has(kind) && !reattach && !previous) return;
    if (reattach && previous) {
      await r.client.stopRemoteVideo(id);
      delete r.playing[kind];
      if (!active(r) || views[kind] !== view) return;
    } else if (previous === view) return;
    const config = { ...id, view, option: { fillMode: 'contain' } };
    if (r.playing[kind]) await r.client.updateRemoteVideo(config); else await r.client.startRemoteVideo(config);
    r.playing[kind] = view;
  };
  function clearRetry(r: Room, key: Operation) {
    clearTimeout(r.retries[key]?.timer);
    delete r.retries[key];
  }
  function scheduleOperation(r: Room, key: Operation, job: () => Promise<void>) {
    if (!active(r) || r.lost || r.kicked) return;
    const retry = r.retries[key] ??= { delay: 1000 };
    if (retry.timer) return;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      eventJob(r, async () => { if (r.retries[key] === retry) await job(); });
    }, retry.delay);
    retry.delay = Math.min(15000, retry.delay * 2);
  }
  // Transient publish/subscribe failures do not necessarily emit another available event.
  async function syncTrack(r: Room, kind: TrackKind) {
    try {
      await publishTrack(r, kind);
      // Primary publication is asynchronous even after startLocalAudio/Video resolves.
      if (kind === 'screen' || !tracks[kind] || r.sending.has(kind)) clearRetry(r, kind);
    } catch (error) {
      if (tracks[kind]?.readyState === 'live') scheduleOperation(r, kind, () => syncTrack(r, kind));
      throw error;
    } finally { reportReadiness(); }
  }
  async function syncView(r: Room, kind: VideoKind, reattach = false) {
    try {
      await playView(r, kind, reattach);
      if (kind === 'screen') clearRetry(r, 'remote-screen');
    } catch (error) {
      if (kind === 'screen' && views.screen) scheduleOperation(r, 'remote-screen', () => syncView(r, kind, reattach));
      throw error;
    }
  }
  const syncAudio = async (r: Room) => {
    if (!r.audioAvailable || r.audioMuted === muted) return;
    const next = muted;
    try {
      await r.client.muteRemoteAudio(r.ticket.peerUserId, next);
      r.audioMuted = next; clearRetry(r, 'remote-audio');
    } catch (error) {
      if (r.audioAvailable) scheduleOperation(r, 'remote-audio', () => syncAudio(r));
      throw error;
    } finally { reportReadiness(); }
  };
  const reconcile = async (r: Room) => {
    // Audio, cameras, the local desktop and the peer's desktop are independent.
    const jobs = await Promise.allSettled([
      ...(['audio', 'camera', 'screen'] as const).map(kind => syncTrack(r, kind)),
      ...(['camera', 'screen'] as const).map(kind => syncView(r, kind)), syncAudio(r),
    ]);
    if (jobs.some(result => result.status === 'rejected')) failed();
  };
  const clearBlocked = (r: Room, kind: TrackKind) => {
    if (r.resumes.delete(kind)) options.onAutoplayBlocked?.(false, kind);
  };
  const resetRemote = (r: Room) => {
    delete r.screenRates.receive;
    for (const kind of r.available) options.onRemoteVideo?.(kind, false);
    r.available.clear(); r.playing = {}; r.audioAvailable = false; r.audioPlaying = false; r.audioMuted = undefined;
    clearRetry(r, 'remote-audio'); reportReadiness();
    for (const kind of r.resumes.keys()) clearBlocked(r, kind);
  };
  const close = async (r: Room) => {
    r.client.off('*'); resetRemote(r);
    for (const key of Object.keys(r.retries) as Operation[]) clearRetry(r, key);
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
    // The SDK emits measured codec kbps every two seconds. Only its substream
    // is the desktop; the room-wide byte totals also contain camera and audio.
    on('STATISTICS', ({ localStatistics, remoteStatistics }) => {
      if (!r.joined || r.lost || r.reconnecting || r.kicked) return;
      const save = (direction: ScreenDirection, rows?: { videoType: string, bitrate: number }[]) => {
        const kbps = rows?.find(row => row.videoType === 'sub')?.bitrate;
        if (Number.isFinite(kbps) && kbps >= 0) r.screenRates[direction] = { at: Date.now(), kbps: Math.round(kbps) };
        else delete r.screenRates[direction];
      };
      if (r.published.screen?.source === tracks.screen && r.published.screen?.owned.readyState === 'live') save('send', localStatistics?.video);
      if (views.screen && r.playing.screen && r.available.has('screen')) save('receive', remoteStatistics?.find(({ userId }) => peer(userId))?.video);
    });
    on('NETWORK_QUALITY', ({ uplinkNetworkQuality, downlinkNetworkQuality }) => {
      if (uplinkNetworkQuality >= 4 || downlinkNetworkQuality >= 4) options.onNetworkPressure?.();
    });
    for (const available of [true, false]) {
      on(available ? 'REMOTE_VIDEO_AVAILABLE' : 'REMOTE_VIDEO_UNAVAILABLE', ({ userId, streamType: type }) => {
        if (!peer(userId) || ![sdk.TYPE.STREAM_TYPE_MAIN, sdk.TYPE.STREAM_TYPE_SUB].includes(type)) return;
        const kind = type === sdk.TYPE.STREAM_TYPE_SUB ? 'screen' : 'camera';
        if (kind === 'screen' && !available) delete r.screenRates.receive;
        if (available) r.available.add(kind); else { r.available.delete(kind); delete r.playing[kind]; clearBlocked(r, kind); }
        options.onRemoteVideo?.(kind, available); eventJob(r, () => syncView(r, kind));
      });
      on(available ? 'REMOTE_AUDIO_AVAILABLE' : 'REMOTE_AUDIO_UNAVAILABLE', ({ userId }) => {
        if (!peer(userId)) return;
        if (!available) { clearBlocked(r, 'audio'); clearRetry(r, 'remote-audio'); r.audioPlaying = false; }
        r.audioAvailable = available; r.audioMuted = undefined; reportReadiness(); eventJob(r, () => syncAudio(r));
      });
    }
    on('REMOTE_USER_EXIT', ({ userId }) => { if (peer(userId)) resetRemote(r); });
    on('ERROR', (cause) => {
      // 5502 is the SDK's terminal reconnect failure after a long outage.
      // Its internal re-entry may have used the original ten-minute ticket.
      if (cause?.extraCode === 5502 && !r.kicked) {
        r.lost = true; reportReadiness(); options.onConnection?.('disconnected'); scheduleRetry();
      } else failed(cause);
    });
    on('AUTOPLAY_FAILED', ({ userId, mediaType, resume }) => {
      if (!peer(userId) || typeof resume !== 'function') return;
      const kind: TrackKind = mediaType === 'video' ? 'camera' : mediaType;
      if (kind === 'audio' ? muted || !r.audioAvailable : !views[kind]) return;
      if (kind === 'audio') { r.audioPlaying = false; reportReadiness(); }
      r.resumes.set(kind, resume); options.onAutoplayBlocked?.(true, kind);
    });
    // SDK 5.21 can resolve resume() even if its HTMLMediaElement.play() was
    // rejected. The player's PLAYING event confirms actual recovery.
    on('AUDIO_PLAY_STATE_CHANGED', ({ userId, state }) => {
      if (!peer(userId)) return;
      r.audioPlaying = state === 'PLAYING' && !muted;
      if (r.audioPlaying) clearBlocked(r, 'audio');
      reportReadiness();
    });
    on('PUBLISH_STATE_CHANGED', ({ mediaType, state, reason, error }) => {
      if (mediaType !== 'audio' && mediaType !== 'video') return;
      const kind = mediaType === 'audio' ? 'audio' : 'camera';
      if (state === 'started') { r.sending.add(kind); r.restartPublish.delete(kind); clearRetry(r, kind); }
      else {
        r.sending.delete(kind);
        if (state === 'stopped' && reason === 'error' && tracks[kind]?.readyState === 'live') {
          r.restartPublish.add(kind); scheduleOperation(r, kind, () => syncTrack(r, kind)); failed(error);
        }
        // On 'timeout' the SDK itself retries. Keep the working direct path until 'started'.
      }
      reportReadiness();
    });
    on('VIDEO_PLAY_STATE_CHANGED', ({ userId, state, streamType: type }) => {
      if (peer(userId) && state === 'PLAYING') clearBlocked(r, type === sdk.TYPE.STREAM_TYPE_SUB ? 'screen' : 'camera');
    });
    on('CONNECTION_STATE_CHANGED', ({ state, isReconnecting }) => {
      if (state === 'CONNECTED' || state === 'RECONNECTED') {
        const recovered = r.lost || r.reconnecting;
        r.lost = false; r.reconnecting = false; reportReadiness(); options.onConnection?.('connected');
        if (recovered) eventJob(r, () => reconcile(r));
      } else if (state === 'CONNECTING' || state === 'RECONNECTING' || isReconnecting) {
        r.screenRates = {};
        r.reconnecting = r.joined; reportReadiness(); options.onConnection?.('connecting');
      }
      else if (state === 'DISCONNECTED' && r.joined) {
        r.screenRates = {};
        r.lost = true; reportReadiness(); options.onConnection?.('disconnected'); scheduleRetry();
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
    let sdk: Awaited<ReturnType<typeof getSdk>>;
    try { sdk = await getSdk(); }
    catch (error) {
      if (!disposed && ticket === next) { options.onConnection?.('disconnected'); scheduleRetry(); }
      throw sdkError(error);
    }
    if (disposed || ticket !== next) return;
    const r: Room = { sdk, client: sdk.create({ enableAutoPlayDialog: false }), ticket: next,
      screenRates: {},
      joined: false, lost: false, reconnecting: false, kicked: false, published: {}, available: new Set(), playing: {}, audioAvailable: false, resumes: new Map(), copies: new Map(), retries: {},
      sending: new Set(), restartPublish: new Set(), audioPlaying: false };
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
    options.onConnection?.('connected'); reportReadiness();
    await reconcile(r);
  }
  const update = (job: (r: Room) => Promise<void>) => enqueue(async () => {
    if (!disposed && room?.joined && !room.lost) {
      try { await job(room); } catch (error) { throw sdkError(error); }
    }
  });
  const setTrack = (kind: TrackKind, value: MediaStreamTrack | null) => {
    if (room && kind === 'screen' && tracks.screen !== value) delete room.screenRates.send;
    if (room && tracks[kind] !== value) clearRetry(room, kind);
    tracks[kind] = value;
    reportReadiness();
    // A congested SDK operation may be ahead of this request in the queue.
    // Stop both published and in-flight clones at the moment consent is withdrawn.
    if (!value && room) for (const [copy, media] of room.copies) {
      if (media === kind) { copy.stop(); room.copies.delete(copy); }
    }
    return update((r) => syncTrack(r, kind));
  };
  return {
    screenBandwidth(direction: ScreenDirection): number | undefined | null {
      const r = room;
      if (!r?.joined || disposed || r.lost || r.reconnecting || r.kicked) return null;
      if (direction === 'send' ? !tracks.screen || r.published.screen?.source !== tracks.screen || r.published.screen.owned.readyState !== 'live'
        : !views.screen || !r.playing.screen || !r.available.has('screen')) return null;
      const sample = r.screenRates[direction];
      return sample && Date.now() - sample.at <= 5000 ? sample.kbps : undefined;
    },
    usage() {
      const r = room;
      if (!r?.joined || disposed || r.lost || r.reconnecting || r.kicked) return null;
      const receivePixels = (kind: VideoKind) => {
        if (!r.playing[kind] || !r.available.has(kind)) return 0;
        const element = r.playing[kind].querySelector('video');
        return element?.videoWidth * element?.videoHeight || -1;
      };
      const publishing = (kind: TrackKind) => r.published[kind]?.owned.readyState === 'live';
      const cameraPixels = receivePixels('camera');
      const screenPixels = receivePixels('screen');
      return {
        trtcJoined: true,
        trtcAv: publishing('camera') || publishing('audio') || cameraPixels !== 0 || (r.audioAvailable && r.audioMuted === false),
        trtcScreen: publishing('screen') || screenPixels !== 0, trtcCameraPixels: cameraPixels, trtcScreenPixels: screenPixels,
      };
    },
    join(next: TrtcTicket) {
      if (disposed) return Promise.reject(new Error('课堂已关闭'));
      if (!Number.isSafeInteger(next?.sdkAppId) || next.sdkAppId <= 0 || !next.userId || !next.userSig || !next.strRoomId || !next.peerUserId
        || !Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now()
        || next.userId === next.peerUserId || !next.privateMapKey) return Promise.reject(new Error('缺少课堂音视频凭证'));
      ticket = next; return enqueue(connect);
    },
    setAudio: (track: MediaStreamTrack | null) => setTrack('audio', track),
    setCamera: (track: MediaStreamTrack | null) => setTrack('camera', track),
    setScreen: (track: MediaStreamTrack | null) => setTrack('screen', track),
    setRemoteView(kind: VideoKind, view: HTMLElement | null) {
      if (kind === 'screen' && !view && room) delete room.screenRates.receive;
      views[kind] = view;
      if (!view && room) clearBlocked(room, kind);
      return update((r) => syncView(r, kind));
    },
    retryRemoteScreen() {
      return update(async (r) => { if (views.screen) await syncView(r, 'screen', true); });
    },
    setRemoteAudioMuted(value: boolean) {
      muted = value;
      if (value && room) { room.audioPlaying = false; clearBlocked(room, 'audio'); }
      reportReadiness();
      return update(syncAudio);
    },
    async resumePlayback() {
      const r = room;
      if (!r || disposed) return;
      // Call resume synchronously from the click, before crossing an await.
      await Promise.allSettled([...r.resumes.values()].map(async resume => resume()));
    },
    dispose() {
      disposed = true; clearTimeout(retry); ticket = null; reportReadiness();
      // Permission revocation / leaving must also stop clones waiting for an
      // in-flight publish. Room cleanup can await the SDK on a slow network.
      if (room) for (const track of room.copies.keys()) track.stop();
      tracks.audio = null; tracks.camera = null; tracks.screen = null;
      views.camera = null; views.screen = null;
      return enqueue(async () => { if (room) { const old = room; room = null; await close(old); } });
    },
  };
}
