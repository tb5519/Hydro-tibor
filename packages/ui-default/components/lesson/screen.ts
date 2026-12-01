import { LessonCameraFlow } from './camera_flow';
import { createLessonCameraCodec } from './camera_codec';
import { ScreenDetailEncoder, ScreenDetailReceiver, ScreenMotion, ScreenVideoPacer } from './screen_detail';

export interface LessonScreenRoom { _id: string; teacherUid: number; studentUid: number }
export interface LessonEntryScreen {
  room: LessonScreenRoom;
  selection: Promise<MediaStream | null>;
  cancel(): void;
}
function selectMonitor() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) throw new Error('当前网页无法打开系统选屏窗口。请在电脑浏览器中通过 HTTPS 打开课堂。');
  return navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: { displaySurface: 'monitor', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 8 } },
    monitorTypeSurfaces: 'include',
  } as DisplayMediaStreamOptions);
}
export interface LessonScreenSnapshot {
  trtcVisible: boolean;
  watching: boolean;
  requested: boolean;
  requestPending: boolean;
  sharing: boolean;
  starting: boolean;
  error: string;
  peerSharing: boolean;
  remoteSource: string | null;
  remoteAt: number;
  needsPageAuthorization: boolean;
  entryRetry: boolean;
  permissionHelp: boolean;
  statusText: string;
  waitingForDetail: boolean;
  delayedDetail: boolean;
}
interface ScreenOptions {
  remoteVideoHost?: HTMLElement;
  onCloudRoomNeeded?(needed: boolean): void;
  send(message: any): boolean;
  openGuide(options: { onConfirm(): void; onSkip(): void; previewLessonDevices: boolean }): { close(): void };
  canSendPicture?(): boolean;
  preparePicture?(data: string): Promise<() => void>;
  displayDetail?(canvas: HTMLCanvasElement | null): void;
  onChange(): void;
}
interface ScreenTrtc {
  setScreen(track: MediaStreamTrack | null): Promise<void>;
  setRemoteView(kind: 'screen', host: HTMLElement | null): Promise<void>;
}
type ScreenState = 'sharing' | 'stopped' | 'declined';

const DETAIL_FPS = 30;
// Poll twice per frame so browser timer jitter cannot turn a 30 Hz deadline
// into a 15 Hz capture. The receiver's window still controls actual encodes.
export const SCREEN_INTERVAL = Math.floor(1000 / DETAIL_FPS / 2);
type ScreenMode = 'legacy' | 'preview' | 'detail';
const MAX_FRAME = 262144;
const BYTES_PER_SECOND = 1024 * 1024;
const TARGET_FRAME = Math.floor(BYTES_PER_SECOND / 8) - 256;
const screenProfiles = [
  { width: 960, height: 540, fps: 2, bytes: 6000 },
  { width: 1280, height: 720, fps: 4, bytes: 14000 },
  { width: 1280, height: 720, fps: 6, bytes: 36000 },
  { width: 1280, height: 720, fps: 8, bytes: TARGET_FRAME },
];
const previewProfiles = [
  { width: 320, height: 180, fps: 1, bytes: 5000 },
  { width: 480, height: 270, fps: 2, bytes: 9000 },
  { width: 480, height: 270, fps: 2, bytes: 11000 },
  { width: 480, height: 270, fps: 2, bytes: 12000 },
];
const detailProfiles = [
  { width: 480, height: 270, fps: 5, bytes: 7000 },
  { width: 960, height: 540, fps: 12, bytes: 16000 },
  { width: 1280, height: 720, fps: 20, bytes: 28000 },
  { width: 1280, height: 720, fps: DETAIL_FPS, bytes: 44000 },
];
const tiledProfiles = [{ ...detailProfiles[0], fps: 8 }, ...detailProfiles.slice(1)];
// A still desktop has few updates by design. The JPEG camera's frame-count
// heuristic would leave the next scroll at 8–12 fps despite a healthy link.
// The sharp sender paces from acknowledged bytes and actual queue delay.
const sharpProfile = { width: 1920, height: 1080, fps: DETAIL_FPS, bytes: 48 * 1024 };
const sharpProfiles = tiledProfiles.map(() => sharpProfile);
const STALE_MS = 1800;
const HEARTBEAT_MS = 2000;
const SNAPSHOT_INTERVAL = 5000;
const MAX_SNAPSHOT_LENGTH = 64 * 1024;
const CANVAS_SOURCE = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

/** Independent, live-only screen transport. A teacher request never opens a
 * device: only the learner's explicit click may invoke the browser picker. */
export function mountLessonScreen(config: { uid: number }, options: ScreenOptions) {
  const video = document.createElement('video');
  video.autoplay = true; video.muted = true; video.playsInline = true;
  let frameCallback: number | undefined;
  let presentedAt = -Infinity;
  let presented = 0;
  function cancelFrameCallback() {
    if (frameCallback !== undefined) video.cancelVideoFrameCallback?.(frameCallback);
    frameCallback = undefined;
    presentedAt = -Infinity;
  }
  function followCapturedFrames() {
    if (frameCallback !== undefined || !video.requestVideoFrameCallback) return;
    const source = stream;
    const id = video.requestVideoFrameCallback(() => {
      if (frameCallback !== id) return;
      frameCallback = undefined;
      presented++; presentedAt = window.performance.now();
      if (source === stream && sharpSending && remoteWatching && mode === 'detail' && available()) screen.capture();
    });
    frameCallback = id;
  }
  const canvas = document.createElement('canvas');
  let context: CanvasRenderingContext2D | null = null;
  let current: LessonScreenRoom | null = null;
  let disposed = false;
  let generation = 0;
  let connected = false;
  let peerOnline = false;
  let peerStream = '';
  const retiredStreams = new Set<string>();
  let stream: MediaStream | null = null;
  let preparedEntry: LessonEntryScreen | undefined;
  let activeChoice: LessonEntryScreen | undefined;
  let starting = false;
  let choosingAtEntry = false;
  let entryRetry = false;
  let permissionHelp = false;
  let watching = false;
  let expanded = false;
  let pendingView = false;
  let remoteWatching = false;
  let dismissed = false;
  let peerSharing = false;
  let error = '';
  let needsPageAuthorization = false;
  let pendingState: ScreenState | null = null;
  let remoteSource: string | null = null;
  let remoteAt = 0;
  let lastBaseline: string | null = null;
  let remoteSequence = -1;
  let sequence = Date.now() * 100;
  let lastCapture = -Infinity;
  let budget = TARGET_FRAME * 2;
  let budgetAt = Date.now();
  let quality = .8;
  let fittedWidth = 0;
  let previousProfile: typeof screenProfiles[number] | undefined;
  let reprobeAt = 0;
  let lastControl = -Infinity;
  let serverFlow = false;
  let peerFlow = false;
  let supportsModes = false;
  let supportsTiles = false;
  let useTiles = false;
  let sharpSending = false;
  let supportsScreenVp8 = false;
  let supportsSharp = false;
  let peerSharp = false;
  let lastSharpPaint = 0;
  let sharpDelayed = false;
  let viewerWantsVideo = false;
  let viewerCanRepair = false;
  let sendingVideo = false;
  let videoPacer = new ScreenVideoPacer();
  let lastVideoKey = -1;
  let displayingVideo = false;
  let receivingVideo = false;
  let visibleDetail: HTMLCanvasElement | null = null;
  let refinedBaseline: string | null = null;
  let revealBaselineAt = 0;
  const motion = document.createElement('canvas'); motion.width = 160; motion.height = 90;
  let motionContext: CanvasRenderingContext2D | null = null;
  let motionDetector = new ScreenMotion(motion.width, motion.height);
  let motionCheckedAt = -Infinity;
  let detailEncoder: ScreenDetailEncoder | undefined;
  function displayDetail(canvas: HTMLCanvasElement | null, baseline: string | null = null) {
    revealBaselineAt = 0; refinedBaseline = baseline; visibleDetail = canvas;
    options.displayDetail?.(canvas);
  }
  const detailReceiver = new ScreenDetailReceiver(canvas => {
    displayDetail(canvas, canvas ? lastBaseline : null);
    if (canvas && sharpView() && !remoteSource) {
      remoteSource = CANVAS_SOURCE; notify();
    }
  });
  let mode: ScreenMode = 'legacy';
  let constraintUpdate: Promise<void> = Promise.resolve();
  let appliedFps = 0;
  let firstSharpFrame: { pending: boolean; oldTime: number; until: number } | undefined;
  const flow = new LessonCameraFlow(() => window.performance.now(), screenProfiles);
  let pendingPicture: { data: string; ticket: number } | null = null;
  let decoding: object | null = null;

  const teacher = () => !!current && config.uid === current.teacherUid;
  const learner = () => !!current && config.uid === current.studentUid;
  const available = () => !!current && !disposed && connected && peerOnline;
  let trtc: ScreenTrtc | null = null;
  let trtcRemote = false;
  let trtcVisible = false;
  let supportsSnapshots = false;
  let peerSnapshots = false;
  let lastSnapshotAt = -Infinity;
  let publishedTrack: MediaStreamTrack | null | undefined = null;
  let subscribed: boolean | null = false;
  let publishRevision = 0;
  let viewRevision = 0;
  let cloudRetryAt = 0;
  let cloudError = '';
  function syncTrtc() {
    const rtc = trtc;
    if (!rtc) return;
    const sharing = available() && learner() && remoteWatching && !dismissed;
    const previewStream = sharing && mode === 'preview' && supportsSnapshots && peerSnapshots ? stream : null;
    if (video.srcObject !== previewStream) {
      video.srcObject = previewStream;
      if (previewStream) void video.play().catch(() => {});
    }
    const track = sharing && mode === 'detail' ? stream?.getVideoTracks()[0] || null : null;
    const host = options.remoteVideoHost;
    const wantsRemote = !!(host && available() && teacher() && watching && expanded && peerSharing);
    options.onCloudRoomNeeded?.(!!track || wantsRemote);
    const subscribe = wantsRemote && trtcRemote;
    if (host) host.hidden = !subscribe;
    // A revoked track or view is detached immediately, including during retry.
    if (publishedTrack !== track
      && (track === null && publishedTrack !== undefined || Date.now() >= cloudRetryAt)) {
      publishedTrack = track;
      const revision = ++publishRevision;
      const publication = track ? constraintUpdate.then(() => {
        if (!disposed && trtc === rtc && publishRevision === revision) return rtc.setScreen(track);
      }) : rtc.setScreen(null);
      void publication.then(() => {
        if (trtc !== rtc || publishRevision !== revision) return;
        if (cloudError) { cloudError = ''; options.onChange(); }
      }).catch(() => {
        if (trtc !== rtc || publishRevision !== revision) return;
        publishedTrack = undefined; cloudRetryAt = Date.now() + HEARTBEAT_MS;
        cloudError = '屏幕连接正在恢复…'; options.onChange();
      });
    }
    if (subscribe === subscribed || ((subscribe || subscribed === null) && Date.now() < cloudRetryAt)) return;
    subscribed = subscribe; trtcVisible = false;
    const revision = ++viewRevision;
    void rtc.setRemoteView('screen', subscribe ? host! : null).then(() => {
      if (trtc !== rtc || viewRevision !== revision) return;
      trtcVisible = subscribe; cloudError = ''; options.onChange();
    }).catch(() => {
      if (trtc !== rtc || viewRevision !== revision) return;
      subscribed = null; cloudRetryAt = Date.now() + HEARTBEAT_MS;
      cloudError = '屏幕连接正在恢复…'; options.onChange();
    });
  }
  const notify = () => { if (!disposed) { syncTrtc(); options.onChange(); } };
  function captureSnapshot(now: number) {
    if (!available() || !learner() || !remoteWatching || mode !== 'preview' || !supportsSnapshots || !peerSnapshots
      || !stream || video.srcObject !== stream || stream.getVideoTracks()[0]?.readyState !== 'live'
      || video.readyState < 2 || !video.videoWidth || !video.videoHeight || now - lastSnapshotAt < SNAPSHOT_INTERVAL
      || options.canSendPicture?.() === false) return;
    lastSnapshotAt = now;
    const scale = Math.min(1, 640 / video.videoWidth, 400 / video.videoHeight);
    try {
      for (const factor of [1, .65]) {
        canvas.width = Math.max(1, Math.floor(video.videoWidth * scale * factor));
        canvas.height = Math.max(1, Math.floor(video.videoHeight * scale * factor));
        context ||= canvas.getContext('2d');
        if (!context) return;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', .65);
        if (data.length <= MAX_SNAPSHOT_LENGTH && data.startsWith('data:image/jpeg;base64,')) {
          send({ type: 'screen-snapshot', seq: sequence++, data });
          return;
        }
      }
    } catch { /* The device may have stopped between the timer and the capture. */ }
  }
  // For code at rest, JPEG strips converge on sharp text. During sustained
  // motion, a separate VP8 sequence avoids sending every pixel again at 30 Hz.
  const nativeScreen = createLessonCameraCodec(document, {
    send(packet, ticket) {
      if (!sendingVideo || !available() || mode !== 'detail' || !stream || !remoteWatching
        || !viewerWantsVideo || options.canSendPicture?.() === false) return false;
      const seq = sequence++;
      if (!send({ type: 'screen', seq, ...packet, ticket })) return false;
      if (packet.key) lastVideoKey = seq;
      videoPacer.sent(seq, packet.data.length + 256, performance.now());
      flow.sent(seq, packet.data.length + 256); return true;
    },
    publish(canvas, ticket) {
      if (trtc || !watching || mode !== 'detail' || !peerSharing || !available()) return;
      if (!displayingVideo) {
        pendingPicture = null; decoding = null; detailReceiver.clear(true); lastBaseline = null;
        displayingVideo = true;
      }
      flow.displayed(ticket); remoteAt = Date.now();
      displayDetail(canvas);
      if (!remoteSource) {
        // The first preview could have expired on the way to this viewer.
        remoteSource = CANVAS_SOURCE;
        notify();
      }
    },
  }, { maxWidth: 1920, maxHeight: 1080, maxBitrate: 1400000, maxBytes: 96 * 1024 });
  function resetVideo() {
    cancelFrameCallback();
    viewerWantsVideo = false; viewerCanRepair = false; sendingVideo = false; lastVideoKey = -1; displayingVideo = false; receivingVideo = false;
    videoPacer = new ScreenVideoPacer();
    motionDetector = new ScreenMotion(motion.width, motion.height); motionCheckedAt = -Infinity;
    nativeScreen.reset();
  }
  function screenMoving(now: number) {
    if (now - motionCheckedAt >= 95) {
      motionCheckedAt = now;
      motionContext ||= motion.getContext('2d', { willReadFrequently: true });
      if (!motionContext) return false;
      motionContext.drawImage(video, 0, 0, motion.width, motion.height);
      motionDetector.observe(motionContext.getImageData(0, 0, motion.width, motion.height).data, now);
    }
    return motionDetector.active(now);
  }
  function viewMode(): ScreenMode { return !supportsModes && !trtc ? 'legacy' : teacher() && watching && expanded ? 'detail' : 'preview'; }
  function sharpView() { return !trtc && supportsSharp && peerSharp && mode === 'detail' && !!options.displayDetail; }
  function selectMode(next: ScreenMode) {
    if (next !== mode) {
      resetVideo(); reprobeAt = 0; detailEncoder = undefined; detailReceiver.clear(); lastBaseline = null;
      pendingPicture = null; decoding = null;
      if (trtc) { remoteSource = null; remoteAt = 0; cloudError = ''; }
      if (supportsSharp && peerSharp) { remoteSource = null; remoteAt = 0; lastSharpPaint = 0; sharpDelayed = false; }
    }
    mode = next;
    const tiled = learner() ? useTiles : supportsTiles && !!options.displayDetail;
    const detail = learner() && sharpSending ? sharpProfiles : tiled ? tiledProfiles : detailProfiles;
    flow.setProfiles(next === 'preview' ? previewProfiles : next === 'detail' ? detail : screenProfiles);
    const track = stream?.getVideoTracks()[0];
    const fps = remoteWatching ? (next === 'detail' ? DETAIL_FPS : next === 'legacy' && !trtc ? 8 : 2) : 2;
    if (!track?.applyConstraints || appliedFps === fps) return;
    appliedFps = fps;
    const first = sharpSending && next === 'detail' ? { pending: true, oldTime: video.currentTime, until: Date.now() + 1800 } : undefined;
    firstSharpFrame = first;
    constraintUpdate = constraintUpdate.then(async () => {
      if (stream?.getVideoTracks()[0] !== track || appliedFps !== fps) return;
      const native = next === 'detail' && useTiles;
      const width = trtc ? 2560 : native ? 1920 : 1280;
      const height = trtc ? 1600 : native ? 1080 : 720;
      try { await track.applyConstraints({ width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps, max: fps } }); }
      catch { /* Keep the authorized track. The encoder also caps the cadence. */ }
      if (first) { first.pending = false; first.oldTime = video.currentTime; }
    });
  }
  function send(message: any) {
    if (!available()) return false;
    if (trtc && !['screen-view', 'screen-state', 'screen-snapshot'].includes(message.type)) return false;
    const advertise = !trtc && serverFlow && (message.type === 'screen-view' && message.watching
      || message.type === 'screen-state' && message.state === 'sharing');
    const viewMode: { mode?: ScreenMode; tiles?: boolean } = (supportsModes || trtc) && message.type === 'screen-view' && message.watching
      ? { mode: mode === 'detail' ? 'detail' : 'preview', ...(!trtc && mode === 'detail' && supportsTiles && options.displayDetail && { tiles: true }) } : {};
    const sharp = supportsSharp && advertise && (message.type === 'screen-state' || (viewMode.tiles && peerSharp));
    const snapshots = trtc && supportsSnapshots && (viewMode.mode === 'preview' || message.type === 'screen-state' && message.state === 'sharing');
    try { return options.send({ ...message, ...viewMode, ...(advertise && { flow: true }), ...(sharp && { sharp: true }), ...(snapshots && { snapshots: true }), lessonId: current!._id }); } catch { return false; }
  }
  function clearRemote() {
    peerSnapshots = false;
    remoteSource = null; lastBaseline = null; remoteAt = 0; remoteSequence = -1;
    peerSharp = false; lastSharpPaint = 0; sharpDelayed = false;
    pendingPicture = null; decoding = null; peerFlow = false; flow.reset();
    detailEncoder = undefined; detailReceiver.clear(); resetVideo();
  }
  function requestScreenWindow(missingKey = false) {
    if (trtc) return;
    if (teacher() && available() && watching && peerSharing && peerFlow) {
      const sharp = sharpView();
      const video = !sharp && supportsScreenVp8 && supportsTiles && mode === 'detail' && !!options.displayDetail && nativeScreen.canDecode();
      const activeDetail = sharp && remoteAt > 0 && Date.now() - remoteAt < 300;
      flow.request((seq, level, seen) => send({ type: 'screen-window', seq, level, seen,
        ...((supportsScreenVp8 || sharp) && mode === 'detail' && { repair: detailReceiver.needsBaseline }),
        ...(video && { codec: 'vp8', ...(nativeScreen.needsKey() && { key: true }) }) }), missingKey || activeDetail);
    }
  }
  function showLatestPicture() {
    if (decoding || !pendingPicture) return;
    const picture = pendingPicture; pendingPicture = null;
    if (!flow.fresh(picture.ticket)) return;
    const publish = (display?: () => void) => {
      if (!flow.fresh(picture.ticket) || picture.data !== lastBaseline) return;
      const firstPicture = !remoteSource;
      display?.(); flow.displayed(picture.ticket);
      // A coarse JPEG is also the reference for the following sharp strips.
      // Leave the current picture visible during assembly. If the desktop
      // actually keeps changing, show the next decoded frame immediately.
      if (visibleDetail && refinedBaseline !== picture.data) {
        if (revealBaselineAt && remoteSource !== picture.data) displayDetail(null);
        else if (!revealBaselineAt) revealBaselineAt = window.performance.now() + 450;
      }
      remoteSource = picture.data; remoteAt = Date.now();
      if (firstPicture || !display) notify();
    };
    if (!options.preparePicture) { publish(); return; }
    decoding = picture;
    void options.preparePicture(picture.data).then(display => {
      if (decoding === picture) publish(display);
    }).catch(() => { /* Skip this image when the decoder cannot display it. */ }).finally(() => {
      if (decoding === picture) { decoding = null; showLatestPicture(); }
    });
  }
  function report(state: ScreenState) {
    pendingState = state;
    if (send({ type: 'screen-state', state })) {
      pendingState = null; lastControl = Date.now(); return true;
    }
    return false;
  }
  function announce() {
    if (!available()) return;
    if (teacher()) {
      if ((watching || pendingView) && send({ type: 'screen-view', watching })) {
        pendingView = false; lastControl = Date.now();
      }
    } else if (learner()) {
      if (pendingState) report(pendingState);
      else if (stream) report('sharing');
    }
  }
  function detachStream() {
    cancelFrameCallback();
    const previous = stream; stream = null; appliedFps = 0;
    previous?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
  }
  function stopSharing(state: ScreenState = 'stopped') {
    generation++; starting = false; choosingAtEntry = false; entryRetry = false; detachStream(); remoteWatching = false;
    activeChoice?.cancel(); activeChoice = undefined;
    clearRemote();
    dismissed = true; needsPageAuthorization = false; permissionHelp = false;
    if (learner()) report(state);
    notify();
  }
  function reset() {
    generation++; starting = false; choosingAtEntry = false; entryRetry = false; detachStream();
    activeChoice?.cancel(); activeChoice = undefined;
    watching = false; expanded = false; pendingView = false; remoteWatching = false; dismissed = false; peerSharing = false;
    error = ''; needsPageAuthorization = false; permissionHelp = false; pendingState = null;
    clearRemote(); peerStream = ''; retiredStreams.clear();
    connected = false; peerOnline = false; serverFlow = false; supportsModes = false; supportsTiles = false; supportsScreenVp8 = false; supportsSharp = false; useTiles = false; sharpSending = false; selectMode('legacy'); lastControl = -Infinity;
    lastCapture = -Infinity; budget = TARGET_FRAME * 2; budgetAt = Date.now(); quality = .8;
    supportsSnapshots = false; lastSnapshotAt = -Infinity;
    trtcRemote = false; cloudError = ''; cloudRetryAt = 0; syncTrtc();
  }
  function validPeer(message: any) {
    if (!available() || !message || message.lessonId !== current!._id
      || message.uid !== (teacher() ? current!.studentUid : current!.teacherUid)) return false;
    if (message.streamId !== undefined) {
      if (typeof message.streamId !== 'string' || !message.streamId || message.streamId.length > 96
        || retiredStreams.has(message.streamId)) return false;
      if (peerStream && message.streamId !== peerStream) return false;
      if (!peerStream) peerStream = message.streamId;
    }
    return true;
  }
  function viewCamera(message = '') {
    const hadView = watching || !!remoteSource || pendingView;
    watching = false; expanded = false; peerSharing = false; selectMode(viewMode()); clearRemote();
    error = message; needsPageAuthorization = false;
    if (teacher() && hadView) { pendingView = true; announce(); }
    notify();
  }
  function statusText() {
    if (!current) return '';
    if (error) return error;
    if (cloudError) return cloudError;
    if (teacher()) {
      if (!watching) return '';
      if (!connected || !peerOnline) return '连接恢复后继续请求学员屏幕。';
      if (trtc && !expanded && peerSharing) {
        if (!supportsSnapshots || !peerSnapshots) return '请双方刷新课堂页面以启用截图预览，或点「放大」查看高清画面。';
        return remoteSource ? '屏幕预览约每 5 秒更新，放大可查看实时画面。' : '正在等待学员屏幕截图…';
      }
      if (sharpView()) {
        if (!remoteSource) return '正在接收首幅高清画面…';
        if (sharpDelayed) return '正在更新，当前显示上一幅高清画面。';
      }
      if (!trtc && supportsSharp && mode === 'detail' && peerSharing && !peerSharp) return '学员正在使用旧版共享。学员下次刷新课堂页面后可全程高清查看。';
      if (remoteSource || trtcVisible) return '正在查看学员的整个电脑屏幕。';
      return peerSharing ? '正在接收学员屏幕…' : '已请求学员共享整个屏幕，等待学员授权。';
    }
    if (starting) return '按图示选择整个屏幕，或者点击「暂时跳过」继续上课。';
    if (stream) return connected && peerOnline && remoteWatching
      ? '正在共享整个电脑屏幕，老师可见；你可以随时停止。' : '本节课已获屏幕授权。老师查看时才会发送画面，你可以随时停止。';
    return remoteWatching && !dismissed ? '老师申请查看你的整个电脑屏幕，请点击后选择「整个屏幕」。' : '';
  }

  function guidedChoice(room: LessonScreenRoom, previewLessonDevices: boolean): LessonEntryScreen {
    let closed = false;
    let requested = false;
    let selected: MediaStream | null = null;
    let guide: { close(): void } | undefined;
    let finish: (value: MediaStream | null) => void;
    const selection = new Promise<MediaStream | null>((resolve, reject) => {
      finish = resolve;
      guide = options.openGuide({ previewLessonDevices,
        onConfirm() {
          if (closed || requested) return;
          requested = true;
          // Run in the final button's click handler, before any promise/await.
          try {
            selectMonitor().then(value => {
              if (closed) { value.getTracks().forEach(track => track.stop()); return; }
              selected = value; resolve(value);
            }, reject);
          } catch (cause) { reject(cause); }
        },
        onSkip() { if (!requested && !closed) { closed = true; resolve(null); } },
      });
    });
    // The preview may finish before the class join request does.
    selection.then(() => guide?.close(), () => guide?.close());
    const choice = { room: { ...room }, selection, cancel() {
      guide?.close();
      if (preparedEntry === choice) preparedEntry = undefined;
      if (closed) return;
      closed = true; selected?.getTracks().forEach(track => track.stop()); finish(null);
    } };
    return choice;
  }
  function cancelTeacherRequest() {
    if (!starting || choosingAtEntry) return;
    generation++; starting = false; activeChoice?.cancel(); activeChoice = undefined;
  }
  async function authorize(entry?: LessonEntryScreen) {
    if (disposed || !learner() || starting || stream) return;
    const atEntry = !!entry || entryRetry;
    if (!atEntry && (!available() || !remoteWatching || dismissed)) return;
    const attempt = ++generation; const lessonId = current!._id;
    starting = true; choosingAtEntry = atEntry; entryRetry = false; error = ''; permissionHelp = false; needsPageAuthorization = false;
    const choice = entry || guidedChoice(current!, false); activeChoice = choice;
    try {
      notify();
      const selected = await choice.selection;
      if (disposed || attempt !== generation || current?._id !== lessonId || (!atEntry && (!available() || !remoteWatching || dismissed))) {
        choice.cancel(); return;
      }
      if (!selected) {
        if (remoteWatching) { dismissed = true; remoteWatching = false; report('declined'); }
        return;
      }
      const track = selected.getVideoTracks()[0];
      let surface: string | undefined;
      try { surface = track?.getSettings?.()?.displaySurface; } catch { /* The browser may not expose capture settings. */ }
      const live = track && track.readyState !== 'ended';
      if (!live || surface !== 'monitor') {
        selected.getTracks().forEach(item => item.stop());
        if (!live) throw new Error('这次屏幕采集已结束，可以重新选择整个屏幕。');
        if (!surface) throw new Error('浏览器没有报告共享类型，课堂无法确认是整个屏幕。可以继续上课，需要共享时请改用电脑端 Chrome 或 Edge。');
        throw new Error('请选择「整个屏幕」，不能选择单个窗口或浏览器标签页。');
      }
      selected.getAudioTracks().forEach(item => item.stop());
      stream = selected; video.srcObject = trtc ? null : selected; reprobeAt = 0; selectMode(mode);
      track.addEventListener('ended', () => {
        if (stream !== selected) return;
        error = '屏幕共享已停止。'; stopSharing();
      }, { once: true });
      budget = TARGET_FRAME * 2; budgetAt = Date.now(); lastCapture = -Infinity; quality = .8;
      report('sharing'); notify();
      if (!trtc) void video.play().catch(() => {});
    } catch (cause: any) {
      if (disposed || attempt !== generation || current?._id !== lessonId) return;
      needsPageAuthorization = cause?.name === 'InvalidStateError';
      permissionHelp = cause?.name === 'NotAllowedError' || cause?.name === 'PermissionDeniedError';
      error = needsPageAuthorization ? '请回到课堂页面，点击「选择整个屏幕」授权共享。'
        : permissionHelp
          ? '尚未获得屏幕共享授权。' : cause?.message || '屏幕共享未能开启，请重试。';
      // A focus error keeps the request so the learner can continue on the page.
      if (!needsPageAuthorization && remoteWatching) { remoteWatching = false; dismissed = true; report('declined'); }
      entryRetry = atEntry || permissionHelp;
      if (atEntry && permissionHelp) error = '已进入课堂，本次尚未共享屏幕。';
    } finally {
      if (activeChoice === choice) activeChoice = undefined;
      if (attempt === generation) { starting = false; choosingAtEntry = false; notify(); }
    }
  }

  const screen = {
    setTrtc(next: ScreenTrtc | null) {
      if (disposed || trtc === next) return;
      const previous = trtc;
      if (publishedTrack !== null) void previous?.setScreen(null).catch(() => {});
      if (subscribed !== false) void previous?.setRemoteView('screen', null).catch(() => {});
      trtc = next; trtcRemote = false; trtcVisible = false; publishedTrack = null; subscribed = false;
      cloudRetryAt = 0; cloudError = ''; clearRemote(); appliedFps = 0;
      video.srcObject = trtc ? null : stream;
      if (!trtc && stream) void video.play().catch(() => {});
      if (options.remoteVideoHost) options.remoteVideoHost.hidden = true;
      selectMode(viewMode()); announce(); notify();
    },
    setTrtcRemote(live: boolean) {
      if (!trtc || disposed || trtcRemote === live) return;
      trtcRemote = live; cloudRetryAt = 0; notify();
    },
    // Show the preview on an explicit join. A separate, final learner click
    // opens the native picker. Only the confirmed class may adopt the result.
    prepareEntryScreen(room: LessonScreenRoom): LessonEntryScreen | undefined {
      if (disposed || current || !room?._id || room.studentUid !== config.uid || room.teacherUid === config.uid
        || !window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) return;
      preparedEntry?.cancel();
      preparedEntry = guidedChoice(room, true); return preparedEntry;
    },
    start(room: LessonScreenRoom, entry?: LessonEntryScreen) {
      if (preparedEntry !== entry) preparedEntry?.cancel();
      preparedEntry = undefined;
      reset(); current = null;
      if (!disposed && room && typeof room._id === 'string' && room._id
        && room.teacherUid !== room.studentUid && [room.teacherUid, room.studentUid].includes(config.uid)) current = room;
      notify();
      if (!entry) return;
      if (!learner() || entry.room._id !== room._id || entry.room.studentUid !== room.studentUid || entry.room.teacherUid !== room.teacherUid) {
        entry.cancel(); return;
      }
      return authorize(entry);
    },
    stop(preserve?: LessonEntryScreen) { if (preparedEntry !== preserve) preparedEntry?.cancel(); reset(); current = null; notify(); },
    dispose() { if (disposed) return; preparedEntry?.cancel(); reset(); current = null; disposed = true; nativeScreen.dispose(); },
    setConnected(value: boolean) {
      if (disposed) return;
      const next = !!value && !!current;
      if (connected === next) return;
      connected = next;
      if (!connected) {
        cancelTeacherRequest();
        // The controller fences the departed socket. Bind the replacement peer
        // from the next authenticated ready/peer message, including reused tabs.
        peerStream = ''; retiredStreams.clear();
        peerOnline = false; remoteWatching = false; peerSharing = false; selectMode(viewMode()); clearRemote();
      } else announce();
      notify();
    },
    setPeerOnline(value: boolean, streamId?: string, supportsFlow?: boolean, screenModes?: boolean, screenTiles?: boolean, screenVp8?: boolean, screenSharp?: boolean, screenSnapshots?: boolean) {
      if (disposed || !current) return;
      if (typeof screenSnapshots === 'boolean') supportsSnapshots = screenSnapshots;
      if (typeof supportsFlow === 'boolean') serverFlow = supportsFlow;
      if (typeof screenTiles === 'boolean') supportsTiles = screenTiles;
      if (typeof screenVp8 === 'boolean') supportsScreenVp8 = screenVp8;
      if (typeof screenSharp === 'boolean') supportsSharp = screenSharp;
      if (typeof screenModes === 'boolean') {
        supportsModes = screenModes;
        if (teacher()) selectMode(viewMode());
      }
      const nextStream = typeof streamId === 'string' && streamId.length <= 96 ? streamId : '';
      const changed = !!nextStream && !!peerStream && nextStream !== peerStream;
      if (changed) {
        cancelTeacherRequest();
        retiredStreams.add(peerStream); clearRemote(); peerSharing = false; remoteWatching = false; selectMode(viewMode()); dismissed = false;
      }
      // This method is fed only authoritative ready/peer bindings, never media
      // payloads. A formerly retired tab may legitimately own a fresh lease.
      if (nextStream) retiredStreams.delete(nextStream);
      if (nextStream) peerStream = nextStream;
      const wasOnline = peerOnline;
      peerOnline = !!value && connected;
      if (!peerOnline) {
        cancelTeacherRequest();
        remoteWatching = false; peerSharing = false; selectMode(viewMode()); clearRemote();
      }
      if (peerOnline && (!wasOnline || changed)) announce();
      notify();
    },
    setExpanded(value: boolean) {
      if (disposed || !teacher() || !watching || (!supportsModes && !trtc)) return;
      expanded = value;
      const next = viewMode();
      if (next === mode) return;
      selectMode(next);
      announce(); requestScreenWindow(); notify();
    },
    toggleView() {
      if (disposed || !teacher()) return;
      error = ''; needsPageAuthorization = false;
      if (watching) { viewCamera(); return; }
      if (!available()) { error = '请等待学员连接后再查看屏幕。'; notify(); return; }
      // A declined request is reset by false -> true. Preserve that order even
      // when the previous return-to-camera control met transport backpressure.
      if (pendingView) {
        announce();
        if (pendingView) { error = '连接正在恢复，请稍后重试。'; notify(); return; }
      }
      if (!send({ type: 'screen-view', watching: true })) {
        error = '连接正在恢复，请稍后重试。'; notify(); return;
      }
      watching = true; pendingView = false; peerSharing = false; clearRemote(); lastControl = Date.now(); notify();
    },
    startSharing() { return authorize(); },
    isSendingDetail() { return learner() && available() && !!stream && remoteWatching && mode === 'detail'; },
    stopSharing() { if (!disposed && learner()) { error = ''; stopSharing(); } },
    declineSharing() {
      if (!disposed && learner()) { error = ''; stopSharing('declined'); }
    },
    receive(message: any) {
      if (!validPeer(message)) return;
      if (message.type === 'screen-snapshot') {
        if (!trtc || !supportsSnapshots || !peerSnapshots || !teacher() || !watching || expanded || !peerSharing
          || !Number.isSafeInteger(message.seq) || message.seq <= remoteSequence || (peerStream && message.streamId !== peerStream)
          || typeof message.data !== 'string' || message.data.length > MAX_SNAPSHOT_LENGTH
          || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(message.data)) return;
        remoteSequence = message.seq; remoteAt = Date.now(); remoteSource = message.data; notify(); return;
      }
      if (trtc && message.type !== 'screen-view' && message.type !== 'screen-state') return;
      if (learner() && message.type === 'screen-view' && typeof message.watching === 'boolean') {
        if (!message.watching) {
          remoteWatching = false; dismissed = false; selectMode(viewMode());
          clearRemote();
          cancelTeacherRequest();
          error = ''; needsPageAuthorization = false; notify(); return;
        }
        if (dismissed) { if (pendingState) report(pendingState); return; }
        if (!remoteWatching) { error = ''; needsPageAuthorization = false; }
        remoteWatching = true; peerSnapshots = message.snapshots === true; peerFlow = serverFlow && message.flow === true;
        const tiled = peerFlow && supportsTiles && message.tiles === true && message.mode === 'detail';
        const sharp = tiled && supportsSharp && message.sharp === true;
        if (tiled !== useTiles || sharp !== sharpSending) {
          useTiles = tiled; sharpSending = sharp; detailEncoder = undefined; appliedFps = 0;
          if (sharp) { sendingVideo = false; videoPacer.idle(); }
        }
        selectMode(message.mode === 'preview' || message.mode === 'detail' ? message.mode : 'legacy');
        if (stream) report('sharing');
        notify(); return;
      }
      if (message.type === 'screen-window') {
        if (learner() && stream && remoteWatching && peerFlow) {
          flow.acceptWindow(message.seq, message.level, message.seen); detailEncoder?.acknowledged(message.seen);
          viewerCanRepair = supportsScreenVp8 && typeof message.repair === 'boolean';
          viewerWantsVideo = !sharpSending && supportsScreenVp8 && useTiles && mode === 'detail' && message.codec === 'vp8';
          if (viewerWantsVideo && message.key) nativeScreen.requestKey(lastVideoKey >= 0 && message.seen > lastVideoKey);
          if ((supportsScreenVp8 || sharpSending) && useTiles && message.repair) detailEncoder?.repair(Date.now());
          if (sendingVideo || sharpSending) videoPacer.acknowledged(message.seen, performance.now(), sharpSending);
        }
        return;
      }
      if (!teacher()) return;
      if (message.type === 'screen-state' && ['sharing', 'stopped', 'declined'].includes(message.state)) {
        if (message.state !== 'sharing') {
          viewCamera(message.state === 'declined' ? '学员暂未同意共享屏幕，可再次点击请求。' : '学员已停止共享屏幕。'); return;
        }
        peerSharing = true; peerSnapshots = message.snapshots === true; peerFlow = serverFlow && message.flow === true;
        const sharp = supportsSharp && peerFlow && message.sharp === true;
        if (peerSharp !== sharp) {
          peerSharp = sharp;
          if (mode === 'detail') {
            resetVideo(); detailReceiver.clear(); pendingPicture = null; decoding = null;
            remoteSource = null; lastBaseline = null; lastSharpPaint = 0; sharpDelayed = false; remoteAt = 0; announce();
          }
        }
        requestScreenWindow(); notify(); return;
      }
      if (message.type !== 'screen' || !watching || !peerSharing || !Number.isSafeInteger(message.seq) || message.seq < 0
        || message.seq <= remoteSequence || typeof message.data !== 'string' || message.data.length > MAX_FRAME) return;
      const sharp = sharpView();
      if (!!message.sharp !== sharp || (sharp && (message.codec !== undefined || !message.tile))) return;
      if (message.codec !== undefined) {
        if (!peerFlow || !supportsScreenVp8 || !supportsTiles || mode !== 'detail' || !options.displayDetail || message.codec !== 'vp8') return;
        remoteSequence = message.seq; flow.arrived(message.seq, message.ticket); receivingVideo = true;
        if (!nativeScreen.decode(message, message.ticket, ticket => flow.fresh(ticket),
          ticket => flow.fresh(ticket, 1700)) && nativeScreen.needsKey()) requestScreenWindow(true);
        return;
      }
      const imageData = sharp ? /^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/ : /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;
      if (!imageData.test(message.data)) return;
      if (message.tile !== undefined && (!peerFlow || mode !== 'detail' || !supportsTiles || !options.displayDetail)) return;
      if (peerFlow) {
        flow.arrived(message.seq, message.ticket);
        // A strip is part of a frozen, atomic desktop. Allow one delayed
        // feedback round without tearing down a nearly complete revision.
        const fresh = () => flow.fresh(message.ticket, sharp ? 2200 : undefined);
        if (message.ticket === undefined || !fresh()) return;
        if (message.tile !== undefined) {
          if (!message.tile) return;
          if (!sharp && !lastBaseline) { detailReceiver.needsBaseline = true; return; }
          remoteSequence = message.seq;
          detailReceiver.receive(message.tile, message.data, fresh, (presented?: boolean) => {
            flow.displayed(message.ticket); remoteAt = Date.now();
            if (sharp && presented) {
              lastSharpPaint = remoteAt;
              if (sharpDelayed) { sharpDelayed = false; notify(); }
            }
          }, message.seq, sharp);
          return;
        }
        if (receivingVideo) { receivingVideo = false; displayingVideo = false; nativeScreen.reset(true); }
        if (message.data !== lastBaseline) {
          // Invalidate before decode. A following strip can arrive while this
          // coarse JPEG is still opening, and belongs to the new desktop.
          lastBaseline = message.data; detailReceiver.clear(true);
        }
        remoteSequence = message.seq; pendingPicture = { data: message.data, ticket: message.ticket };
        showLatestPicture(); return;
      }
      remoteSequence = message.seq; remoteAt = Date.now(); remoteSource = message.data; notify();
    },
    capture() {
      if (disposed || !current) return;
      const now = Date.now();
      if (trtc) {
        if (available() && now - lastControl >= HEARTBEAT_MS) announce();
        if (cloudRetryAt && now >= cloudRetryAt) { cloudRetryAt = 0; syncTrtc(); }
        captureSnapshot(now);
        if (remoteSource && now - remoteAt > 3 * SNAPSHOT_INTERVAL) {
          remoteSource = null; remoteAt = 0; notify();
        }
        return;
      }
      if (revealBaselineAt && window.performance.now() >= revealBaselineAt) displayDetail(null);
      if (teacher() && sharpView() && lastSharpPaint && now - lastSharpPaint > STALE_MS) {
        if (!sharpDelayed) { sharpDelayed = true; notify(); }
      } else if (teacher() && !sharpView() && remoteAt && now - remoteAt > STALE_MS) {
        if (peerFlow) { remoteSource = null; lastBaseline = null; remoteAt = 0; detailReceiver.clear(); notify(); }
        else viewCamera('学员屏幕画面已暂停，请重新请求查看。');
      }
      if (available() && now - lastControl >= HEARTBEAT_MS && (teacher() ? watching || pendingView : !!stream || !!pendingState)) announce();
      requestScreenWindow();
      if (!learner() || !available() || !remoteWatching || !stream || starting || video.readyState < 2) return;
      // Safari may present the next desktop frame just after a timer tick.
      // Follow the actual capture clock as well. The timer still handles
      // unfinished strips, idle feedback and throttled/background video.
      if (sharpSending && mode === 'detail') followCapturedFrames();
      if (sharpSending && firstSharpFrame) {
        // On macOS the preview frame can remain decoded after applyConstraints
        // has returned. Start the full-resolution baseline with the next frame.
        if (now < firstSharpFrame.until && (firstSharpFrame.pending || video.currentTime === firstSharpFrame.oldTime)) return;
        firstSharpFrame = undefined;
      }
      if (!peerFlow && now - lastCapture < (mode === 'detail' ? 1000 / DETAIL_FPS : mode === 'preview' ? 500 : 125) - 1) return;
      if (options.canSendPicture?.() === false) return mode === 'detail';
      const fallbackPreview = mode === 'preview' && !peerFlow;
      const picture = peerFlow ? flow.nextPicture(sendingVideo || sharpSending, sharpSending) : undefined;
      if (peerFlow && !picture) return;
      lastCapture = now;
      const sourceWidth = video.videoWidth; const sourceHeight = video.videoHeight;
      if (!sourceWidth || !sourceHeight) return;
      budget = Math.min(TARGET_FRAME * 2, budget + Math.max(0, now - budgetAt) * BYTES_PER_SECOND / 1000); budgetAt = now;
      const limit = Math.min(picture?.profile.bytes ?? (fallbackPreview ? 12000 : TARGET_FRAME), MAX_FRAME, Math.floor(budget) - 256);
      if (limit < 2048) return;
      try {
        if (useTiles && mode === 'detail' && picture) {
          if (!sharpSending && viewerWantsVideo && nativeScreen.canEncode() && screenMoving(now)) {
            const level = Math.max(0, tiledProfiles.indexOf(picture.profile));
            const steady = performance.now();
            if (!videoPacer.due(steady)) return;
            const linkQuality = videoPacer.quality(steady);
            const maxWidth = Math.min([480, 960, 1280][linkQuality], [640, 960, 1280, 1280][level]);
            const maxHeight = Math.min([270, 540, 720][linkQuality], [360, 540, 720, 720][level]);
            const scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
            const width = Math.max(2, Math.floor(sourceWidth * scale / 2) * 2);
            const height = Math.max(2, Math.floor(sourceHeight * scale / 2) * 2);
            if (!sendingVideo) { sendingVideo = true; flow.startVideo(); detailEncoder = undefined; nativeScreen.requestKey(); }
            const fps = Math.min([10, 18, DETAIL_FPS][linkQuality], picture.profile.fps);
            const bitrate = Math.min([65000, 180000, 800000][linkQuality], [90000, 200000, 420000, 800000][level]);
            if (nativeScreen.encode(video, width, height, fps, bitrate, picture.ticket)) return;
          }
          if (sendingVideo) { sendingVideo = false; videoPacer.idle(); nativeScreen.requestKey(); }
          detailEncoder ||= new ScreenDetailEncoder(viewerCanRepair, sharpSending);
          const steady = window.performance.now();
          if (sharpSending && !videoPacer.due(steady, true)) return;
          // A large independent strip can by itself block several speech
          // packets when capacity drops. Preserve pixels and split the strip.
          const packetLimit = sharpSending ? Math.min(limit, videoPacer.sharpLimit(steady)) : limit;
          if (packetLimit < 2048) return;
          const presentedFrame = sharpSending && steady - presentedAt < 28 ? presented : undefined;
          const encoded = detailEncoder.capture(video, now, packetLimit, tiledProfiles.indexOf(picture.profile), presentedFrame);
          if (!encoded) return;
          const seq = sequence++;
          if (send({ type: 'screen', seq, ...encoded, ticket: picture.ticket, ...(sharpSending && { sharp: true }) })) {
            detailEncoder.sent(seq, now); flow.sent(seq, encoded.data.length, picture.timing); budget -= encoded.data.length + 256;
            if (sharpSending) videoPacer.sent(seq, encoded.data.length + 256 + JSON.stringify(encoded.tile).length, steady, true);
          } else detailEncoder = undefined;
          return;
        }
        context ||= canvas.getContext('2d'); if (!context) return;
        let data = ''; let nextQuality = quality;
        const profile = picture?.profile;
        const probe = now >= reprobeAt || profile !== previousProfile;
        const ceiling = probe ? (profile?.width ?? (fallbackPreview ? 480 : 1280)) : fittedWidth;
        let selectedWidth = 0;
        const sizes = picture || fallbackPreview ? [[1280, 720], [960, 540], [640, 360], [480, 270], [320, 180], [240, 135]] : [[1280, 720], [960, 540], [640, 360]];
        for (const [maxWidth, maxHeight] of sizes) {
          if (maxWidth > ceiling) continue;
          selectedWidth = maxWidth;
          const ratio = Math.min(maxWidth / sourceWidth, maxHeight / sourceHeight, 1);
          const width = Math.max(1, Math.floor(sourceWidth * ratio));
          const height = Math.max(1, Math.floor(sourceHeight * ratio));
          if (canvas.width !== width) canvas.width = width;
          if (canvas.height !== height) canvas.height = height;
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          for (let attempt = 0; attempt < 5; attempt++) {
            data = canvas.toDataURL('image/jpeg', nextQuality);
            if (data.length <= limit) break;
            nextQuality = Math.max(.2, nextQuality * .7);
          }
          if (data.length <= limit) break;
          nextQuality = .5;
        }
        if (data.length > limit || !data.startsWith('data:image/jpeg;base64,')) return;
        const seq = sequence++;
        if (send({ type: 'screen', seq, data, ...(picture && { ticket: picture.ticket }) })) {
          if (picture) flow.sent(seq, data.length);
          fittedWidth = selectedWidth; previousProfile = profile;
          if (probe) reprobeAt = now + 1000;
          budget -= data.length + 256; quality = Math.min(.85, nextQuality + .02);
        }
      } catch { /* Drop undecoded or oversize frames; never queue an old desktop. */ }
    },
    snapshot(): LessonScreenSnapshot {
      return { watching, trtcVisible, requested: learner() && remoteWatching && !stream && !dismissed,
        requestPending: teacher() && watching && !remoteSource && !trtcVisible, sharing: !!stream, starting, error: error || cloudError, peerSharing,
        remoteSource, remoteAt, needsPageAuthorization, entryRetry, permissionHelp: learner() && !!error && permissionHelp, statusText: statusText(),
        waitingForDetail: teacher() && sharpView() && !remoteSource, delayedDetail: sharpView() && sharpDelayed };
    },
  };
  return screen;
}
