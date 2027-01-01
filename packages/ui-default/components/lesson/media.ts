import { microphoneError, VoiceAudio } from '../voice_call/audio';
import { macBrowser, macSystemPermission, permissionDenied } from '../voice_call/permission_guide';
import type { mountLessonCountdown } from './countdown';
import { watchLostDevice } from './device_recovery';
import { createLessonNoiseFilter } from './noise';
import { createTeacherCameraBeauty, DEFAULT_TEACHER_BEAUTY, normalizeBeautySettings, type CameraBeautySettings } from './beauty';
import { CAMERA_TARGET_FPS, LessonCameraFlow, LessonDisplayStats } from './camera_flow';
import { createLessonCameraCodec } from './camera_codec';
import { mountLessonScreen, SCREEN_INTERVAL } from './screen';
import { mountLessonScreenView } from './screen_view';
import { createTeacherScreen } from './teacher_screen';
import { createScreenRoutes } from './screen_routes';
import type { createDirectScreen } from './screen_direct';
import { createScreenConsent } from './screen_consent';
import { createLessonDirect, type DirectQualityEvidence } from './direct';
import { createLessonTrtc, prepareLessonTrtc, type TrtcTicket } from './trtc';

export interface LessonMediaRoom {
  _id: string;
  teacherUid: number;
  studentUid: number;
  teacherName: string;
  studentName: string;
  title?: string;
}
interface LessonRouting {
  avTransport: 'direct' | 'trtc';
  ownStreamId?: string;
  iceServers?: RTCIceServer[];
  avDiagnostics?: boolean;
  audioDiagnostics?: boolean;
  videoDiagnostics?: boolean;
  cameraReliefDiagnostics?: boolean;
  pathDiagnostics?: boolean;
  setupCheckDiagnostics?: boolean;
  setupCheckIncoming?: boolean;
  redundantAudio?: boolean;
  voiceProtection?: boolean;
  cameraLossRelief?: boolean;
  checkVoiceUplink?: boolean;
  screenDirect?: boolean;
  screenPreviewDirect?: boolean;
}
interface MediaOptions {
  countdown?: ReturnType<typeof mountLessonCountdown>;
  send(message: any): boolean;
  canSendCamera?(): boolean;
  canSendScreen?(): boolean;
  onLeave(confirmation?: { confirmed: boolean; lessonId: string }): void;
  audioFactory?: (options: ConstructorParameters<typeof VoiceAudio>[0]) => VoiceAudio;
  beautyFactory?: typeof createTeacherCameraBeauty;
  negotiateTransport?: boolean;
  trtcFactory?: typeof createLessonTrtc;
  directFactory?: typeof createLessonDirect;
  screenDirectFactory?: typeof createDirectScreen;
}
type PictureInPictureWindow = Window & { document: Document };
type DesktopWindow = Window & { documentPictureInPicture?: { requestWindow(options: { width: number; height: number; preferInitialWindowPlacement?: boolean }): Promise<PictureInPictureWindow> } };
type PictureVideo = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
};
export interface LessonDesktopReservation {
  cancelled: boolean;
  claimed: boolean;
  window: PictureInPictureWindow | null;
  promise: Promise<PictureInPictureWindow>;
  timer: number;
  abort?: () => void;
}

const VIDEO_WIDTH = 960;
const VIDEO_HEIGHT = 540;
const VIDEO_FPS = CAMERA_TARGET_FPS;
const VIDEO_INTERVAL = Math.round(1000 / VIDEO_FPS);
const VIDEO_BYTES_PER_SECOND = 3 * 1024 * 1024;
const VIDEO_FRAME_TARGET = Math.floor(VIDEO_BYTES_PER_SECOND / VIDEO_FPS) - 256;
const MAX_VIDEO_LENGTH = 262144;
const STALE_VIDEO_MS = 1800;
const PANEL_WIDTH = 220;
const MINI_WIDTH = 140;
const MAX_PANEL_WIDTH = PANEL_WIDTH * 2;
// The page and the desktop PiP window have separate stylesheets.
const SHARED_MEDIA_STYLE = `
.lesson-media__header:has(.lesson-countdown) { container-type:inline-size; }
.lesson-countdown {
  display:inline-flex;flex:none;align-items:center;gap:8px;white-space:nowrap;
  font:500 11px/20px system-ui,sans-serif;font-variant-numeric:tabular-nums;color:#d5dfef;
}
.lesson-countdown__remaining {
  display:flex;align-items:center;gap:5px;color:#80ead8;font-size:16px;font-weight:650;letter-spacing:.01em;
}
.lesson-countdown__remaining::before {
  content:"";width:13px;height:13px;box-sizing:border-box;border:1.5px solid currentColor;border-radius:50%;
  background:linear-gradient(currentColor,currentColor) 50% 27%/1.4px 4px no-repeat,
    linear-gradient(32deg,transparent 38%,currentColor 39% 63%,transparent 64%) 80% 68%/4px 3px no-repeat;
}
.lesson-countdown.is-long .lesson-countdown__remaining { font-size:14px;letter-spacing:0; }
.lesson-countdown.is-long .lesson-countdown__remaining::before { display:none; }
.lesson-countdown__schedule { padding-left:8px;border-left:1px solid #ffffff38;line-height:13px; }
.lesson-countdown.is-urgent, .lesson-countdown.is-urgent .lesson-countdown__remaining { color:#ff858c; }
.lesson-countdown + .lesson-media__peer { font-size:10px;white-space:nowrap; }
@container (max-width:196px) {
  .lesson-countdown__remaining::before { display:none; }
  .lesson-countdown { gap:5px; }
  .lesson-countdown__schedule { padding-left:5px; }
}
@container (max-width:188px) {
  .lesson-countdown + .lesson-media__peer { font-size:0;flex:none;width:6px;height:6px;background:#ffcc80;border-radius:50%; }
  .lesson-countdown + .lesson-media__peer.is-online { background:#80ead8; }
  .lesson-countdown { justify-content:space-between;flex:1; }
}
.lesson-sound-retry {
  box-sizing:border-box;display:flex;flex:0 0 auto;align-items:center;justify-content:center;gap:8px;
  min-height:44px;margin:0 6px;padding:8px 10px;border:1px solid #93c5fd;border-radius:8px;
  background:#1d4ed8;color:white;font:650 14px/1.35 system-ui,sans-serif;cursor:pointer;
}
.lesson-sound-retry:hover{background:#1e40af}
.lesson-sound-retry:focus-visible{outline:3px solid #fbbf24;outline-offset:-3px}
.lesson-sound-retry[hidden]{display:none!important}
.lesson-sound-retry svg{flex:none;width:21px;height:21px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.lesson-sound-retry--page{position:fixed;z-index:2147483006;top:12px;left:50%;transform:translateX(-50%);margin:0;max-width:calc(100vw - 16px);padding-inline:18px;box-shadow:0 3px 16px #0f172a44}
`;
const PIP_STYLE = `
${SHARED_MEDIA_STYLE}
*{box-sizing:border-box}body{margin:0;background:#111827;color:#f8fafc;font:13px system-ui,sans-serif}
.lesson-media{position:relative!important;inset:auto!important;transform:none!important;display:flex;flex-direction:column;width:100%!important;max-width:none!important;height:100vh;max-height:100vh;overflow:hidden;border:0!important;border-radius:0!important;box-shadow:none!important;background:#111827;color:#f8fafc}
.lesson-media__header{display:flex;flex-shrink:0;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;font-size:12px}.lesson-media__header strong{font-size:13px}.lesson-media__content{display:flex;flex-direction:column;min-height:0;overflow:auto;flex:0 1 auto;scrollbar-width:thin}.lesson-media__content>*{flex-shrink:0}
.lesson-media__eyebrow{color:#a5b4fc;font-size:10px;margin-right:6px}.lesson-media__peer{font-size:10px;color:#cbd5e1}.lesson-media__grid{display:grid;grid-template-columns:minmax(0,1fr);align-items:start;gap:1px;width:100%}
.lesson-media__tile{position:relative;width:100%;min-width:0;aspect-ratio:16/9;background:#243044;overflow:hidden;display:grid;place-items:center}
.lesson-media__tile video,.lesson-media__tile img,.lesson-media__tile canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}.lesson-media__tile video,.lesson-media__preview{transform:scaleX(-1)}
.lesson-media__tile [data-lesson-rtc-camera] video{transform:none}
.lesson-media__tile img[data-lesson-remote-screen]{object-fit:contain;transform:none;background:#0b1220}.lesson-media__tile.is-screen .lesson-media__name{max-width:calc(100% - 42px)}
.lesson-media__name{z-index:2;max-width:calc(100% - var(--controls-space,90px) - 6px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lesson-media__screen-consent{margin:6px 8px;padding:8px;border:1px solid #64748b;border-radius:8px;background:#1e293b;font-size:11px;line-height:1.5}.lesson-media__screen-consent strong{display:block;font-size:12px}.lesson-media__screen-consent p{margin:4px 0 6px;color:#cbd5e1}.lesson-media__screen-actions{display:flex;gap:5px;flex-wrap:wrap}.lesson-media__screen-actions button{border:1px solid #64748b;border-radius:6px;background:#334155;color:#f8fafc;padding:5px 7px;font:inherit;cursor:pointer}.lesson-media__screen-actions button:first-child{background:#4338ca}.lesson-media__screen-status{font-size:10px;line-height:1.5;margin:5px 10px;color:#cbd5e1}.lesson-media__icon[data-lesson-screen-toggle][aria-pressed="true"]{background:#4338ca}
.lesson-media__placeholder{color:#cbd5e1;font-size:12px;padding:16px;text-align:center}.lesson-media__name{position:absolute;bottom:5px;left:5px;border-radius:5px;background:#111827cc;padding:3px 6px;font-size:11px}
.lesson-media__status{font-size:11px;color:#cbd5e1;padding:6px 10px;margin:0;line-height:1.5}.lesson-media__controls{position:relative;z-index:5;flex:1 0 auto;align-content:flex-start;align-items:flex-start;padding:8px;display:flex;gap:5px;flex-wrap:wrap;background:#111827;border-top:1px solid #34435b}
.lesson-media__tile-controls{position:absolute;bottom:5px;right:5px;z-index:4;display:flex;gap:4px}.lesson-media__icon{display:grid;place-items:center;width:28px;height:28px;padding:5px;margin:0;border:1px solid #ffffff40;border-radius:7px;background:#111827db;color:#f8fafc;cursor:pointer}.lesson-media__icon svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.lesson-media__icon[data-state="off"]{color:#fecaca;background:#7f1d1de8;border-color:#f8717180}.lesson-media__icon[data-state="on"] .lesson-media__icon-slash{display:none}.lesson-media__icon[aria-expanded="true"]{background:#4338ca}.lesson-media__icon:disabled{opacity:.55;cursor:wait}
.lesson-media__beauty{display:grid;gap:5px;padding:8px;border:1px solid #475569;border-radius:8px;background:#1e293b}.lesson-media__beauty-title{font-size:11px;color:#e2e8f0}.lesson-media__beauty label{display:grid;grid-template-columns:26px 1fr 22px;align-items:center;gap:5px;font-size:11px;color:#f8fafc}.lesson-media__beauty input{min-width:0;width:100%;height:18px;margin:0;accent-color:#a5b4fc}.lesson-media__beauty output{text-align:right;color:#cbd5e1}
.lesson-media__controls button,.lesson-media__exit-actions button{border:1px solid #475569;background:#263449;color:#f8fafc;font:inherit;border-radius:6px;padding:6px 8px;cursor:pointer;font-size:11px}.lesson-media .is-danger{background:#b91c1c;border-color:#dc2626}.lesson-media button:focus-visible{outline:2px solid #a5b4fc;outline-offset:2px}
.lesson-media__exit{position:absolute;inset:0;z-index:20;display:grid;place-items:center;padding:14px;background:#0f172aeb}.lesson-media__exit-card{width:100%;padding:16px 12px;border:1px solid #64748b;border-radius:12px;background:#1e293b}.lesson-media__exit-card strong{font-size:16px}.lesson-media__exit-card p{font-size:12px;line-height:1.7;color:#cbd5e1;margin:12px 0 18px}.lesson-media__exit-actions{display:flex;gap:8px;justify-content:flex-end}
.lesson-media__tile.is-compact{height:40px;aspect-ratio:auto}.is-compact .lesson-media__name,.is-compact .lesson-media__placeholder{position:absolute;left:6px;right:var(--controls-space,6px);max-width:none;padding:0;line-height:14px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.is-compact .lesson-media__name{top:4px;bottom:auto;background:transparent}.is-compact .lesson-media__placeholder{bottom:4px;font-size:10px}
@media(min-aspect-ratio:3/2) and (min-width:320px){.lesson-media:not(.is-viewing-screen) .lesson-media__grid.has-two-pictures{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(min-width:320px){.is-viewing-screen.is-wide-screen .lesson-media__grid.has-two-pictures{grid-template-columns:repeat(2,minmax(0,1fr))}.is-wide-screen .lesson-media__grid.has-two-pictures>.lesson-screen-dock{grid-column:2}}
.lesson-media.is-viewing-screen .lesson-media__controls{flex:0 0 auto;padding-block:4px}
.lesson-media__icon[data-lesson-teacher-share][aria-pressed=true]{background:#22615c}
.lesson-media__icon[data-lesson-noise][data-state=on]{color:#b9fff0;background:#14594f;border-color:#5eead480}
.lesson-media__icon[data-lesson-noise][data-state=off]{color:#ced7e3;background:#111827df;border-color:#ffffff40}
.lesson-media__tile-controls.is-teacher{gap:3px}.lesson-media__tile-controls.is-teacher .lesson-media__icon{box-sizing:border-box;width:25px;height:27px;padding:3px}
.lesson-media__controls [data-lesson-resize]{display:none}
[hidden]{display:none!important}.lesson-media__pip-composite{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
`;

function cameraError(cause: any) {
  if (cause?.name === 'NotFoundError') return '没有找到摄像头，请连接设备后重试。';
  if (cause?.name === 'NotReadableError') return '摄像头暂时无法使用，请检查是否被其他软件占用。';
  return cause?.message || '摄像头未能开启，请重试。';
}

/** The joined classroom owns the device tracks across navigation and reconnection. */
export function mountLessonMedia(config: { uid: number }, options: MediaOptions) {
  const doc = document;
  const win = window;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const value = doc.createElement(tag); value.className = cls; value.textContent = text; return value;
  };
  const root = el('section', 'lesson-media'); root.hidden = true;
  root.dataset.lessonMedia = ''; root.dataset.liveSharePrivate = ''; root.dataset.lessonUi = '';
  root.setAttribute('role', 'complementary'); root.setAttribute('aria-label', '上课摄像头与语音');
  const header = el('header', 'lesson-media__header'); header.tabIndex = 0;
  header.setAttribute('aria-label', '拖动摄像头窗口，或按 Alt 加方向键移动');
  const heading = el('span'); heading.append(el('span', 'lesson-media__eyebrow', '正在上课'), el('strong', '', '课堂摄像头'));
  const peerLabel = el('span', 'lesson-media__peer', '等待学员'); header.append(heading, peerLabel);
  options.countdown?.attach(heading);
  const grid = el('div', 'lesson-media__grid');
  const remoteTile = el('div', 'lesson-media__tile');
  const remotePlaceholder = el('span', 'lesson-media__placeholder', '等待对方加入');
  const remoteVideo = el('img'); remoteVideo.dataset.lessonRemoteVideo = ''; remoteVideo.hidden = true;
  remoteVideo.alt = '对方的实时摄像头画面'; remoteVideo.draggable = false;
  const remoteName = el('span', 'lesson-media__name', '对方'); remoteTile.append(remotePlaceholder, remoteVideo, remoteName);
  const rtcCameraHost = el('div'); rtcCameraHost.dataset.lessonRtcCamera = '';
  rtcCameraHost.style.cssText = 'position:absolute;inset:0;overflow:hidden';
  rtcCameraHost.hidden = true; remoteTile.insertBefore(rtcCameraHost, remoteName);
  const directVideo = el('video'); directVideo.autoplay = true; directVideo.playsInline = true; directVideo.muted = true;
  directVideo.style.transform = 'none'; directVideo.hidden = true; directVideo.dataset.lessonDirectCamera = '';
  remoteTile.insertBefore(directVideo, remoteName);
  // Keep the player's autoplay grant in the joining document when the camera panel moves into PiP.
  const directAudio = el('audio'); directAudio.autoplay = true; directAudio.dataset.lessonDirectAudio = '';
  doc.body.append(directAudio);
  const screenView = mountLessonScreenView(doc, remoteTile, expanded => screen?.setExpanded(expanded), mark => screen?.sendMark(mark));
  function createScreenImage() {
    const image = screenView.picture.ownerDocument.createElement('img'); image.dataset.lessonRemoteScreen = ''; image.hidden = true;
    image.alt = '学员授权共享的整个电脑屏幕'; image.draggable = false; return image;
  }
  let remoteScreen = createScreenImage(); screenView.picture.append(remoteScreen);
  let detailCanvas: HTMLCanvasElement | null = null;
  let nativeCanvas: HTMLCanvasElement | null = null;
  const localTile = el('div', 'lesson-media__tile');
  const localPlaceholder = el('span', 'lesson-media__placeholder', '摄像头未开启');
  const localVideo = el('video'); localVideo.dataset.lessonLocalVideo = ''; localVideo.autoplay = true;
  localVideo.muted = true; localVideo.playsInline = true; localVideo.hidden = true;
  const localPreview = el('canvas', 'lesson-media__preview'); localPreview.dataset.lessonLocalPreview = '';
  localPreview.setAttribute('aria-label', '老师美颜预览'); localPreview.hidden = true;
  const localName = el('span', 'lesson-media__name', '我'); localTile.append(localPlaceholder, localVideo, localPreview, localName); grid.append(localTile, remoteTile);
  const beautyControls = el('div', 'lesson-media__beauty'); beautyControls.hidden = true;
  beautyControls.setAttribute('role', 'group'); beautyControls.setAttribute('aria-label', '老师摄像头美颜');
  beautyControls.append(el('strong', 'lesson-media__beauty-title', '摄像头美颜'));
  const beautySlider = (label: string, key: keyof CameraBeautySettings) => {
    const field = el('label'); field.append(el('span', '', label));
    const input = el('input'); input.type = 'range'; input.min = '0'; input.max = '100'; input.step = '1';
    input.value = String(DEFAULT_TEACHER_BEAUTY[key]); input.dataset.lessonBeauty = key;
    input.setAttribute('aria-label', `摄像头${label}`);
    const output = el('output', '', input.value); field.append(input, output); beautyControls.append(field);
    return { key, input, output };
  };
  const beautySliders = [
    beautySlider('美白', 'whitening'), beautySlider('磨皮', 'smoothing'), beautySlider('亮眼', 'eyeBrightening'),
    beautySlider('红唇', 'lipTint'), beautySlider('红润', 'blush'),
  ];
  const status = el('p', 'lesson-media__status'); status.dataset.lessonMediaStatus = ''; status.setAttribute('role', 'status');
  const controls = el('div', 'lesson-media__controls');
  const control = (label: string, attribute: string) => {
    const value = el('button', '', label); value.type = 'button'; value.setAttribute(attribute, ''); controls.append(value); return value;
  };
  const camera = control('开启摄像头', 'data-lesson-camera');
  const microphone = control('开启麦克风', 'data-lesson-microphone');
  const noise = control('麦克风增强降噪', 'data-lesson-noise');
  noise.hidden = true;
  const tileControls = el('div', 'lesson-media__tile-controls');
  const beautyToggle = el('button', 'lesson-media__icon'); beautyToggle.type = 'button'; beautyToggle.dataset.lessonBeautyToggle = '';
  beautyToggle.setAttribute('aria-label', '调节摄像头美颜'); beautyToggle.title = '调节摄像头美颜'; beautyToggle.setAttribute('aria-expanded', 'false');
  const icon = (button: HTMLButtonElement, path: string, toggle = false) => {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const shape = doc.createElementNS('http://www.w3.org/2000/svg', 'path'); shape.setAttribute('d', path); svg.append(shape);
    if (toggle) {
      const slash = doc.createElementNS('http://www.w3.org/2000/svg', 'path'); slash.setAttribute('d', 'M4 4 20 20');
      slash.classList.add('lesson-media__icon-slash'); svg.append(slash);
    }
    button.replaceChildren(svg); button.classList.add('lesson-media__icon');
  };
  icon(camera, 'M4 7h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm12 3 6-3v10l-6-3', true);
  icon(microphone, 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V5Zm-3 6v1a6 6 0 0 0 12 0v-1M12 18v4m-4 0h8', true);
  icon(noise, 'M12 2 3.5 5.5v5.2c0 5 3.3 8.8 8.5 11.3 5.2-2.5 8.5-6.3 8.5-11.3V5.5L12 2ZM8 10.5v2m4-5v8m4-6v4', true);
  icon(beautyToggle, 'm12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4L12 3Zm7-2v4m-2-2h4');
  tileControls.append(camera, microphone, noise, beautyToggle); localTile.append(tileControls);
  const screenToggle = el('button', 'lesson-media__icon'); screenToggle.type = 'button'; screenToggle.dataset.lessonScreenToggle = '';
  icon(screenToggle, 'M3 4h18v13H3zM12 17v4m-4 0h8');
  const remoteControls = el('div', 'lesson-media__tile-controls'); remoteControls.append(screenToggle); remoteTile.append(remoteControls);
  const screenStatus = el('p', 'lesson-media__screen-status'); screenStatus.dataset.lessonScreenStatus = ''; screenStatus.setAttribute('role', 'status'); screenStatus.hidden = true;
  const desktop = control('重新打开悬浮窗', 'data-lesson-desktop'); desktop.hidden = true;
  const retry = control('重试设备', 'data-lesson-device-retry'); retry.hidden = true;
  const cameraRetry = control('点击播放对方摄像头', 'data-lesson-resume-camera');
  cameraRetry.hidden = true;
  cameraRetry.addEventListener('click', () => { void restoreOutput(); });
  const learnerScreenRetry = el('button', '', '点击播放学员屏幕');
  learnerScreenRetry.type = 'button'; learnerScreenRetry.hidden = true;
  learnerScreenRetry.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:3';
  learnerScreenRetry.addEventListener('click', () => { void restoreOutput(); });
  screenView.picture.append(learnerScreenRetry);
  const mediaStyle = el('style', '', SHARED_MEDIA_STYLE); doc.head.append(mediaStyle);
  function soundButton() {
    const button = el('button'); button.type = 'button'; button.hidden = true;
    icon(button, 'M11 4 5.5 8.5H2.5v7h3L11 20zM15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14');
    button.className = 'lesson-sound-retry';
    button.append(el('span', '', '点一下，听课堂声音'));
    button.addEventListener('click', () => { void restoreOutput(); });
    return button;
  }
  const outputRetry = soundButton(); outputRetry.dataset.lessonResumeSound = '';
  const pageOutputRetry = soundButton(); pageOutputRetry.classList.add('lesson-sound-retry--page');
  pageOutputRetry.dataset.lessonPageResumeSound = '';
  pageOutputRetry.dataset.lessonUi = ''; pageOutputRetry.dataset.liveSharePrivate = '';
  function setPlaybackRetryVisible(visible: boolean) {
    outputRetry.hidden = !visible;
    pageOutputRetry.hidden = !visible || root.ownerDocument === doc;
  }
  const compact = control('缩小', 'data-lesson-compact');
  const leave = control('离开课堂', 'data-lesson-media-leave'); leave.className = 'is-danger';
  const grip = control('', 'data-lesson-resize');
  grip.title = '拖动调整摄像头窗口大小，也可使用方向键';
  grip.setAttribute('aria-label', grip.title);
  const exitOverlay = el('div', 'lesson-media__exit'); exitOverlay.hidden = true; exitOverlay.dataset.lessonExitDialog = '';
  exitOverlay.setAttribute('role', 'dialog'); exitOverlay.setAttribute('aria-modal', 'true'); exitOverlay.setAttribute('aria-label', '确认退出课堂');
  const exitCard = el('div', 'lesson-media__exit-card'); const exitTitle = el('strong'); const exitDetail = el('p');
  const exitActions = el('div', 'lesson-media__exit-actions');
  const exitCancel = el('button', '', '继续上课'); exitCancel.type = 'button'; exitCancel.dataset.lessonExitCancel = '';
  const exitConfirm = el('button', 'is-danger', '确认退出'); exitConfirm.type = 'button'; exitConfirm.dataset.lessonExitConfirm = '';
  exitActions.append(exitCancel, exitConfirm); exitCard.append(exitTitle, exitDetail, exitActions); exitOverlay.append(exitCard);
  const content = el('div', 'lesson-media__content'); content.append(grid, screenStatus, status);
  const browser = macBrowser(win.navigator);
  const macScreenHelp = el('details', 'lesson-media__screen-consent');
  if (browser) {
    macScreenHelp.hidden = true;
    macScreenHelp.append(el('summary', '', '在 Mac 上检查屏幕录制权限'));
    if (browser === 'Safari') macScreenHelp.append(el('p', '', '在「Safari 浏览器 → 设置 → 网站 → 屏幕共享」中，把课堂网站设为「询问」或「请求」。'));
    macScreenHelp.append(el('p', '', macSystemPermission(browser, '屏幕录制')), el('p', '', '设置好后回到课堂，点「选择整个屏幕」。'));
    screenStatus.after(macScreenHelp);
  }
  // The default placement leaves little room to drag towards the bottom right.
  const startGrip = el('span', 'lesson-media__resize-start');
  startGrip.title = grip.title; startGrip.setAttribute('aria-hidden', 'true');
  root.append(header, outputRetry, content, controls, startGrip, exitOverlay); doc.body.append(root, pageOutputRetry);

  let current: LessonMediaRoom | null = null;
  let connected = false;
  let peerOnline = false;
  let disposed = false;
  let generation = 0;
  let provider: 'pending' | 'legacy' | 'trtc' = 'pending';
  let rtc: ReturnType<typeof createLessonTrtc> | null = null;
  let rtcTicket: TrtcTicket | undefined;
  let cloudRetiring: Promise<void> | null = null;
  let cloudScreenNeeded = false;
  let cloudScreenAvailable = false;
  let directScreenBlocked = false;
  let screenRoutesEnabled = false;
  let screenPreviewEnabled = false;
  let cloudScreenTrack: MediaStreamTrack | null = null;
  let cloudLocked = false;
  let cloudCameraAvailable = false;
  let cloudPrimaryReady = false;
  let cloudAudioPlaying = false;
  let cloudAudioBlocked = false;
  let cloudCameraBlocked = false;
  let cloudScreenBlocked = false;
  let legacyAudioBlocked = false;
  let legacyHasSpeech = false;
  let legacyOutputAttempt = 0;
  const directBlocked = { audio: false, video: false };
  const directAttempts = { audio: 0, video: 0 };
  function showPlaybackRetry() {
    const audible = provider === 'legacy' ? legacyAudioBlocked && legacyHasSpeech
      : directBlocked.audio || (avTransport === 'trtc' && cloudAudioBlocked);
    setPlaybackRetryVisible(!!current && !disposed && !separateCallActive && audible);
    cameraRetry.hidden = !(directBlocked.video || cloudCameraBlocked);
    learnerScreenRetry.hidden = !(cloudScreenBlocked || directScreenBlocked) || current?.teacherUid !== config.uid;
  }
  let avTransport: 'direct' | 'trtc' = 'trtc';
  let direct: ReturnType<typeof createLessonDirect> | null = null;
  let directLease = '';
  let directState = '';
  let fallbackReason = '';
  let fallbackEvidence: DirectQualityEvidence | undefined;
  let diagnosticsEnabled = false;
  let pathDiagnostics = false;
  let setupCheckDiagnostics = false;
  let setupCheckIncoming = false;
  let audioDiagnostics = false;
  let videoDiagnostics = false;
  let cameraReliefDiagnostics = false;
  let fallbackContext: ReturnType<typeof incidentContext>;
  let pendingQuality: { targetStreamId: string; evidence: DirectQualityEvidence; context?: ReturnType<typeof incidentContext> } | undefined;
  let fallbackTimer = 0;
  let rtcState = '';
  let rtcFailure = '';
  let rtcGrace = 0;
  let pendingMicrophone = false;
  let sentCamera: MediaStreamTrack | null = null;
  let beautyTrack: MediaStreamTrack | null = null;
  let triedBeautyCapture = false;
  let cameraStream: MediaStream | null = null;
  let cameraWanted = true;
  let muted = false;
  let noiseWanted = true;
  let noiseError = false;
  let noiseInput: MediaStreamTrack | null = null;
  let noiseTrack: MediaStreamTrack | null = null;
  let noiseFilter: ReturnType<typeof createLessonNoiseFilter> | undefined;
  let noiseContext: AudioContext | undefined;
  let cameraStarting = false;
  let audioStarting = false;
  let audioResuming = false;
  let cameraFailure = '';
  let audioFailure = '';
  let inputPaused = false;
  let desktopFailure = '';
  let beautyFailure = '';
  let beautySettings: CameraBeautySettings = { ...DEFAULT_TEACHER_BEAUTY };
  let beautyProcessor: ReturnType<typeof createTeacherCameraBeauty> | null = null;
  let beautyPreview = false;
  let beautyExpanded = false;
  let beautyDesktopSize: { window: PictureInPictureWindow; width: number; height: number } | null = null;
  let exitLessonId = '';
  let sequence = Date.now() * 100;
  let remoteSequence = -1;
  let remoteAudioSequence = -1;
  let remoteAudioStream = '';
  let remoteVideoStream = '';
  let remoteAt = 0;
  let remotePending = false;
  let decodingTicket: number | undefined;
  let newestVideo: { data: string; ticket?: number } | null = null;
  const cameraFlow = new LessonCameraFlow();
  const displayStats = new LessonDisplayStats();
  const visibleCamera = () => !doc.hidden || !!pip && !pip.closed || !!fallbackVideo;
  function recordCameraFrame() {
    if (visibleCamera()) displayStats.frame(win.performance.now());
  }
  function resetHiddenStats() { if (!visibleCamera()) displayStats.reset(); }
  let negotiatedFlow = false;
  let supportsNativeCamera = false;
  let peerWantsNativeCamera = false;
  let lastCameraKeySequence = -1;
  const nativeCamera = createLessonCameraCodec(doc, {
    send(packet, ticket) {
      if (!current || !connected || !peerOnline || !cameraStream || !peerWantsNativeCamera || options.canSendCamera?.() === false) return false;
      const seq = sequence++;
      if (!options.send({ ...packet, type: 'video', lessonId: current._id, seq, ticket })) return false;
      if (packet.key) lastCameraKeySequence = seq;
      cameraFlow.sent(seq, packet.data.length + 256);
      return true;
    },
    publish(canvas, ticket) {
      if (!current || !connected || !peerOnline || !cameraFlow.fresh(ticket)) return;
      if (nativeCanvas !== canvas) {
        nativeCanvas?.remove(); nativeCanvas = canvas;
        canvas.dataset.lessonDecodedCamera = ''; canvas.setAttribute('aria-label', '对方的实时摄像头画面');
        remoteTile.insertBefore(canvas, remoteName);
      }
      remotePending = false; newestVideo = null; remoteVideo.hidden = true;
      canvas.hidden = false; recordCameraFrame(); cameraFlow.displayed(ticket); remoteAt = Date.now();
      if (!remoteReady) { remoteReady = true; render(); }
    },
  }, { constantBitrate: true });
  let authoritativePeer = '';
  let remoteReady = false;
  let position: { x: number; y: number } | null = null;
  let drag: { x: number; y: number; left: number; top: number; pointerId: number } | null = null;
  let sizing: { id: number, x: number, y: number, bounds: DOMRect } | null = null;
  let panelWidth = PANEL_WIDTH;
  let returnToDesktop: { width: number, height: number } | null = null;
  let pip: PictureInPictureWindow | null = null;
  let pipPending = false;
  let dockResizeFrame = 0;
  let dockResizeHost: Window | null = null;
  let screenDesktopSize: { window: Window; oldWidth: number; oldHeight: number; newHeight: number; newWidth: number } | null = null;
  let desktopReservation: LessonDesktopReservation | null = null;
  const reservations = new Set<LessonDesktopReservation>();
  let captureBudget = VIDEO_FRAME_TARGET * 2;
  let captureBudgetAt = Date.now();
  let jpegQuality = .72;
  let lastEncodedWidth = 0;
  let lastProfileWidth = 0;
  let nextResolutionProbe = 0;
  let captureTimer = 0;
  let desktopClock = 0;
  let screenTimer = 0;
  let screenRetry = 0;
  let lastCameraTick = -Infinity;
  let captureTimerWindow: Window = win;
  let fallbackVideo: PictureVideo | null = null;
  let fallbackStream: MediaStream | null = null;
  let composite: HTMLCanvasElement | null = null;
  let compositeTimer = 0;
  const captureCanvas = doc.createElement('canvas'); captureCanvas.width = VIDEO_WIDTH; captureCanvas.height = VIDEO_HEIGHT;
  let captureContext: CanvasRenderingContext2D | null = null;
  let screen: ReturnType<typeof mountLessonScreen> | undefined;
  let supportsTeacherScreen = false;
  let teacherShareVersion = 0;
  let lastShareSignal = 0;
  let stopRetries = 0;
  const teacherDesktop = createTeacherScreen(doc, syncTeacherDesktop, () => {
    closeDesktop(); win.focus(); teacherDesktop.button.focus();
  }, userGesture => {
    if (!current || config.uid !== current.studentUid || !teacherDesktop.receiving) return;
    if (!screenRoutes.wantsCloud('teacher')) { screenRoutes.retry('teacher'); return; }
    if (userGesture && cloudScreenBlocked) { void restoreOutput(); return; }
    ensureCloud(true);
    const owner = rtc;
    if (owner) void owner.retryRemoteScreen().catch(error => rtcError(owner, error));
  }, undefined, () => screenRoutes.canDirect());
  icon(teacherDesktop.button, 'M3 4h18v13H3zM8 21h8m-4-4v4m0-8V7m-3 3 3-3 3 3');
  tileControls.insertBefore(teacherDesktop.button, camera);

  const screenRoutes: ReturnType<typeof createScreenRoutes> = createScreenRoutes({
    doc, factory: options.screenDirectFactory, onSlowSetup: prepareLessonTrtc,
    publishing: publisher => !!current && (publisher === 'teacher' ? config.uid === current.teacherUid : config.uid === current.studentUid),
    host: publisher => publisher === 'teacher' ? teacherDesktop.host : screenRoutes.wantsPreview('student') ? screenView.previewHost : screenView.trtcHost,
    send: message => !!current && connected && options.send({ ...message, lessonId: current._id }),
    change(publisher) {
      if (!current || !connected) return;
      if (publisher === 'teacher') syncTeacherDesktop(false);
      else {
        screen?.refreshPreviewRoute();
        if (cloudScreenNeeded && (cloudScreenTrack || current.teacherUid === config.uid)) screenRoutes.start('student', cloudScreenTrack);
        screen?.setTrtcRemote(screenRoutes.wantsCloud('student') ? cloudScreenAvailable
          : !screenRoutes.wantsPreview('student') && screenRoutes.ready('student'));
        updateScreenRoom();
        if (rtc && cloudScreenNeeded && cloudScreenTrack && screenRoutes.wantsCloud('student')) {
          const owner = rtc;
          void owner.setScreen(cloudScreenTrack).catch(error => rtcError(owner, error));
        } else if (rtc && cloudScreenNeeded && config.uid === current.teacherUid && cloudScreenAvailable && screenRoutes.wantsCloud('student')) {
          const owner = rtc;
          void owner.setRemoteView('screen', screenView.trtcHost).catch(error => rtcError(owner, error));
        }
      }
    },
    blocked(publisher, blocked) {
      if (publisher === 'teacher') teacherDesktop.blocked(blocked);
      else { directScreenBlocked = blocked; showPlaybackRetry(); }
    },
  });
  function recordCloudFrame(event: Event) {
    const video = event.target as HTMLVideoElement;
    if (video.tagName !== 'VIDEO' || video.dataset.lessonDirectScreen || video.readyState < 2) return;
    screenRoutes.cloudFrame(event.currentTarget === teacherDesktop.host ? 'teacher' : 'student');
  }
  for (const host of [teacherDesktop.host, screenView.trtcHost]) host.addEventListener('playing', recordCloudFrame, true);
  function announceTeacherScreen() {
    if (!supportsTeacherScreen || !connected || !peerOnline || !authoritativePeer || config.uid !== current?.teacherUid) return;
    const screenId = screenRoutes.teacherAction('teacher', !!teacherDesktop.track);
    if (options.send({ type: 'teacher-screen', lessonId: current._id, targetStreamId: authoritativePeer,
      sharing: !!teacherDesktop.track, ...(screenId && { screenId }) })) {
      lastShareSignal = Date.now();
      if (!teacherDesktop.track && stopRetries) stopRetries--;
    }
  }
  function needsCloudScreen() {
    if (!connected || !peerOnline || !authoritativePeer) return false;
    return (cloudScreenNeeded && screenRoutes.wantsCloud('student'))
      || ((!!teacherDesktop.track || teacherDesktop.receiving) && screenRoutes.wantsCloud('teacher'));
  }
  function updateScreenRoom() {
    if (provider !== 'trtc' || avTransport !== 'direct') return;
    if (needsCloudScreen()) ensureCloud(); else closeCloud();
  }
  function bindTeacherDesktop(owner: NonNullable<typeof rtc>) {
    if (!current || !supportsTeacherScreen) return;
    const activeCloud = connected && peerOnline && !!authoritativePeer && screenRoutes.wantsCloud('teacher');
    const action = config.uid === current.teacherUid ? owner.setScreen(activeCloud ? teacherDesktop.track : null)
      : owner.setRemoteView('screen', activeCloud && teacherDesktop.receiving ? teacherDesktop.host : null);
    void action.catch(error => rtcError(owner, error));
  }
  function syncTeacherDesktop(announce = true) {
    if (!current || disposed || !supportsTeacherScreen) return;
    if (announce && config.uid === current.teacherUid) { stopRetries = teacherDesktop.track ? 0 : 3; announceTeacherScreen(); }
    if (teacherDesktop.track || teacherDesktop.receiving) screenRoutes.start('teacher', teacherDesktop.track);
    if (teacherDesktop.receiving) teacherDesktop.available(screenRoutes.wantsCloud('teacher') ? cloudScreenAvailable : screenRoutes.ready('teacher'));
    const existing = rtc;
    updateScreenRoom();
    if (rtc && existing === rtc) bindTeacherDesktop(rtc);
    render();
  }
  const approveScreen = (source: Window) => { void screen?.startSharing(source); };
  const declineScreen = () => screen?.declineSharing();
  // The main classroom remains actionable even when the camera panel lives in a separate window.
  const pageConsent = createScreenConsent(doc, approveScreen, declineScreen);
  let desktopConsent: ReturnType<typeof createScreenConsent> | undefined;
  let hasScreenRequest = false;
  screen = mountLessonScreen(config, {
    remoteVideoHost: screenView.trtcHost,
    wantsDirectDetail: () => screenRoutes.canDirect() && !screenRoutes.wantsCloud('student'),
    directPreview: {
      wanted: () => screenRoutes.wantsPreview('student'),
      ready: () => screenRoutes.ready('student'),
      start: track => screenRoutes.start('student', track),
      unpublish: () => screenRoutes.unpublish('student'),
    },
    onCloudRoomNeeded(needed) {
      if (cloudScreenNeeded === needed) return;
      cloudScreenNeeded = needed;
      if (needed && config.uid === current?.teacherUid) screenRoutes.start('student', null);
      updateScreenRoom();
    },
    send(message) {
      if (message.type === 'screen-view') {
        const screenId = screenRoutes.teacherAction('student', message.watching, message.mode === 'preview' ? 'preview' : 'detail');
        const sent = options.send(screenId ? { ...message, screenId } : message);
        // A cloud screen may have arrived while its docked subscription was off.
        // Re-evaluate readiness on every mode change, even when no new SDK event follows.
        screen?.setTrtcRemote(message.watching && message.mode === 'detail'
          && (screenRoutes.wantsCloud('student') ? cloudScreenAvailable : screenRoutes.ready('student')));
        return sent;
      }
      return options.send(message);
    }, canSendPicture: options.canSendScreen, onChange: () => { if (screen) render(); },
    displayDetail(canvas) {
      if (detailCanvas === canvas) return;
      detailCanvas?.remove(); detailCanvas = canvas;
      if (canvas) {
        canvas.dataset.lessonScreenDetail = ''; canvas.setAttribute('aria-label', '学员共享屏幕高清画面');
        screenView.picture.append(canvas);
      }
      screenView.setDetail(!!canvas);
    },
    async preparePicture(data) {
      const image = createScreenImage();
      const owner = image.ownerDocument;
      const startedHidden = owner.hidden;
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown) => {
          image.removeEventListener('load', onReady);
          image.removeEventListener('error', onError);
          owner.removeEventListener('visibilitychange', onReady);
          if (error) reject(error); else resolve();
        };
        // Video PiP keeps the composite visible while the presenting page is
        // hidden. Chromium can indefinitely defer img.decode() until its next
        // page paint, although the loaded JPEG is already drawable in PiP.
        const onReady = () => { if ((startedHidden || owner.hidden) && image.complete && image.naturalWidth) finish(); };
        const onError = () => finish(new Error('屏幕画面载入失败'));
        image.addEventListener('load', onReady);
        image.addEventListener('error', onError);
        owner.addEventListener('visibilitychange', onReady);
        image.src = data;
        if (startedHidden) onReady();
        else void image.decode().then(() => finish(), finish);
      });
      return () => { image.hidden = remoteScreen.hidden; remoteScreen.replaceWith(image); remoteScreen = image; };
    },
  });
  let separateCallActive = win.__onebyoneVoiceAudioUid === config.uid;
  function renewCameraWindow() {
    if (provider === 'legacy' && current && connected && peerOnline && negotiatedFlow) {
      const native = supportsNativeCamera && nativeCamera.canDecode();
      const missingKey = native && nativeCamera.needsKey();
      cameraFlow.request((seq, level, seen) => options.send({ type: 'camera-window', lessonId: current!._id, seq, level, seen,
        ...(native ? { codec: 'vp8', ...(missingKey && { key: true }) } : {}) }), missingKey);
    }
  }
  const audioOptions = {
    onInputEnded: microphoneLost,
    onInputPaused(paused: boolean) { inputPaused = paused; if (current && !disposed) render(); },
    onPlaybackPaused(paused: boolean) {
      if (!current || disposed || provider !== 'legacy') return;
      if (paused && legacyHasSpeech) void restoreOutput();
      if (!paused) { legacyAudioBlocked = false; showPlaybackRetry(); }
    },
    onFrame(data: string) {
      if (provider !== 'legacy' || !current || !connected || disposed || separateCallActive) return;
      renewCameraWindow();
      const ticket = negotiatedFlow ? cameraFlow.speechTicket() : undefined;
      if (ticket !== null) options.send({ type: 'audio', lessonId: current._id, seq: sequence++, data, ...(ticket !== undefined && { ticket }) });
      advanceBackgroundMedia();
    },
    onError(cause: Error) {
      audioFailure = microphoneError(cause); releaseNoise(); audio.stop(); legacyOutputAttempt++; legacyAudioBlocked = false; showPlaybackRetry(); render();
    },
  };
  const audio = options.audioFactory ? options.audioFactory(audioOptions) : new VoiceAudio(audioOptions);
  let pendingOutput: ReturnType<VoiceAudio['reserveOutput']> | undefined;
  function useReservedOutput(legacy: boolean) {
    if (!legacy && current && config.uid === current.teacherUid && noiseWanted && !noiseContext && provider === 'trtc') {
      noiseContext = pendingOutput?.('transfer');
    } else pendingOutput?.(legacy);
    pendingOutput = undefined;
  }
  function discardPreparedPlayback() {
    useReservedOutput(false);
    if (directAudio.hasAttribute('src')) {
      directAudio.removeAttribute('src');
      if (!directAudio.srcObject) directAudio.load();
    }
  }
  function preparePlayback() {
    if (disposed || current) return;
    discardPreparedPlayback();
    // Fetch the local backup code at entry, before an impaired link has to
    // carry it. This cannot create a client, join a room or publish any media.
    if (options.negotiateTransport) prepareLessonTrtc?.();
    pendingOutput = audio.reserveOutput?.();
    // A 10 ms silent PCM clip unlocks this same unmuted element on Safari even when
    // the peer has not joined yet. A muted element or play() without a source cannot do this.
    directAudio.src = 'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';
    directAudio.muted = false;
    try { void directAudio.play()?.catch(() => {}); } catch { /* Only a failed peer playback warrants a prompt. */ }
  }
  const microphoneReady = () => provider === 'trtc' ? !!audio.inputTrack : audio.ready;
  function rtcError(owner: typeof rtc, cause: unknown) {
    if (!owner || rtc !== owner) return;
    rtcFailure = cause instanceof Error ? cause.message : '腾讯课堂音视频暂时不可用，请点击重试。';
    render();
  }
  function publishMicrophone() {
    const track = separateCallActive || muted ? null : noiseTrack || audio.inputTrack;
    const peer = direct?.setAudio(track);
    if (rtc && avTransport === 'trtc') {
      const owner = rtc;
      const cloud = owner.setAudio(track).catch(error => rtcError(owner, error));
      return Promise.all([peer, cloud]);
    }
    return peer;
  }
  function releaseNoise(afterSwap?: Promise<unknown>) {
    const old = noiseFilter;
    noiseFilter = undefined;
    // Both transports can still be sending the processed track during a
    // handoff. Avoid silencing it while replaceTrack/updateLocalAudio waits.
    if (old && afterSwap) {
      const deadline = win.setTimeout(old.dispose, 3000);
      void afterSwap.finally(() => { win.clearTimeout(deadline); old.dispose(); });
    } else old?.dispose();
    noiseTrack = null; noiseInput = null;
    if (noiseContext) void noiseContext.close().catch(() => {});
    noiseContext = undefined;
  }
  function syncNoise() {
    const input = audio.inputTrack;
    if (!current || config.uid !== current.teacherUid || !noiseWanted || !input) return;
    if (noiseFilter && noiseInput === input) return;
    const reserved = noiseContext; noiseContext = undefined;
    releaseNoise();
    noiseInput = input; noiseError = false;
    const owner = createLessonNoiseFilter(input, (output) => {
      if (owner !== noiseFilter || !current || disposed || input !== audio.inputTrack) return;
      if (provider === 'legacy') {
        try { audio.setCaptureInput(output); } catch { output = null; }
      }
      noiseTrack = output;
      if (!output) { releaseNoise(); noiseError = true; noiseWanted = false; }
      publishMicrophone(); render();
    }, reserved);
    noiseFilter = owner;
  }
  function publishCamera(track: MediaStreamTrack | null) {
    if (track === sentCamera) return;
    sentCamera = track;
    direct?.setCamera(track);
    if (rtc && avTransport === 'trtc') {
      const owner = rtc;
      void owner.setCamera(track).catch(error => rtcError(owner, error));
    }
  }
  function closeDirect() {
    const old = direct; direct = null;
    clearDirectReport();
    old?.dispose();
    directAttempts.audio++; directAttempts.video++;
    directBlocked.audio = false; directBlocked.video = false; showPlaybackRetry();
    for (const element of [directVideo, directAudio]) if (element.srcObject) element.srcObject = null;
    directState = ''; directVideo.hidden = true;
    if (old) remoteReady = cloudCameraAvailable;
  }
  function clearDirectReport() {
    fallbackReason = ''; fallbackEvidence = undefined; fallbackContext = undefined; pendingQuality = undefined;
    win.clearTimeout(fallbackTimer); fallbackTimer = 0;
  }
  function finishCloudHandoff() {
    if (!direct || avTransport !== 'trtc' || rtcState !== 'connected' || !cloudPrimaryReady) return;
    const live = (element: HTMLMediaElement) => (element.srcObject as MediaStream | null)
      ?.getTracks().some(track => track.readyState === 'live' && !track.muted);
    if (peerOnline && directState !== 'disconnected') {
      if (live(directAudio) && !separateCallActive && !cloudAudioPlaying) return;
      if (live(directVideo) && !cloudCameraAvailable) return;
    }
    rtcFailure = '';
    closeDirect(); render();
  }
  async function playDirect(kind: 'audio' | 'video') {
    const element = kind === 'audio' ? directAudio : directVideo;
    const stream = element.srcObject;
    if (!direct || !stream) return;
    const attempt = ++directAttempts[kind];
    let blocked = false;
    try { await element.play(); }
    catch (error) { blocked = error?.name === 'NotAllowedError'; }
    if (attempt !== directAttempts[kind] || element.srcObject !== stream) return;
    directBlocked[kind] = blocked;
    showPlaybackRetry();
  }
  directAudio.addEventListener('playing', () => {
    if (direct && directAudio.srcObject && !directAudio.paused) {
      directAttempts.audio++; directBlocked.audio = false; showPlaybackRetry();
    }
  });
  function endpointSample() {
    if (!audioDiagnostics || !current || !connected || !peerOnline || !authoritativePeer || avTransport !== 'direct') return;
    try {
      const av = direct?.diagnosticSample?.();
      // A malformed device counter must never invalidate a pulse or a fallback request.
      const metric = (value: number | undefined, max: number) => value !== undefined && Number.isSafeInteger(value)
        && value >= 0 && value <= max ? value : undefined;
      const screenRate = (publisher: 'teacher' | 'student') => {
        const rate = screenRoutes.bandwidth(publisher, rtc?.screenBandwidth, screen?.snapshotBandwidth);
        return { mode: rate.mode, kbps: metric(rate.kbps, 1000000) };
      };
      const rttMs = metric(av?.rttMs, 60000);
      const cameraReliefKbps = cameraReliefDiagnostics && metric(av?.cameraReliefKbps, 1000000);
      return { at: av?.at ?? Date.now(), targetStreamId: authoritativePeer, audioSendKbps: metric(av?.audioSendKbps, 1000000), rttMs,
        ...(videoDiagnostics && { cameraSendKbps: metric(av?.cameraSendKbps, 1000000) }),
        ...(cameraReliefKbps && { cameraReliefKbps }),
        ...(pathDiagnostics && rttMs !== undefined && { recentMinRttMs: metric(av?.recentMinRttMs, rttMs), pathProtocol: av?.pathProtocol }),
        teacherScreen: screenRate('teacher'), studentScreen: screenRate('student') };
    } catch { return undefined; } // A disappearing track must not interrupt a heartbeat or a media handoff.
  }
  function endpointMessage(sample: ReturnType<typeof endpointSample>, now: number) {
    if (!sample || sample.targetStreamId !== authoritativePeer) return undefined;
    const { at, ...fields } = sample;
    const ageMs = now - at;
    return ageMs >= 0 && ageMs <= 10000 ? { ...fields, ageMs } : undefined;
  }
  function incidentContext(evidence?: DirectQualityEvidence) {
    if (audioDiagnostics && evidence && (evidence.trigger === 'sample' || evidence.trigger.startsWith('audio-')
      || videoDiagnostics && evidence.trigger.startsWith('video-'))) {
      return { at: Date.now(), endpoint: endpointSample() };
    }
    return undefined;
  }
  function incidentMessage(context: ReturnType<typeof incidentContext>) {
    if (!context) return {};
    const now = Date.now();
    return { ageMs: Math.min(60000, Math.max(0, now - context.at)), endpoint: endpointMessage(context.endpoint, now) };
  }
  function requestCloud() {
    win.clearTimeout(fallbackTimer); fallbackTimer = 0;
    if (!current || !fallbackReason || avTransport !== 'direct' || !connected || !peerOnline || !authoritativePeer) return;
    options.send({ type: 'av-fallback', lessonId: current._id, targetStreamId: authoritativePeer, reason: fallbackReason,
      ...(diagnosticsEnabled && fallbackEvidence && { evidence: fallbackEvidence, ...incidentMessage(fallbackContext) }) });
    fallbackTimer = win.setTimeout(requestCloud, 2500);
  }
  function startDirect(routing: LessonRouting) {
    if (!current || direct) return;
    const owner = (options.directFactory || createLessonDirect)({
      teacher: config.uid === current.teacherUid, iceServers: routing.iceServers || [], diagnostics: diagnosticsEnabled,
      pathDiagnostics, setupCheckDiagnostics, setupCheckIncoming, isCameraVisible: visibleCamera,
      onSlowSetup: prepareLessonTrtc, redundantAudio: routing.redundantAudio === true,
      voiceProtection: routing.voiceProtection === true, cameraLossRelief: routing.cameraLossRelief === true,
      checkVoiceUplink: routing.checkVoiceUplink === true,
      send: signal => !!current && connected && options.send({ ...signal, type: 'av-signal', lessonId: current._id }),
      onRemoteTrack(kind, track) {
        if (direct !== owner) return;
        const element = kind === 'audio' ? directAudio : directVideo;
        const stream = track ? new MediaStream([track]) : null;
        if (kind === 'audio' && stream) directAudio.removeAttribute('src');
        element.srcObject = stream;
        directAttempts[kind]++; directBlocked[kind] = false; showPlaybackRetry();
        if (kind === 'video') remoteReady = !!track;
        if (kind === 'audio') directAudio.muted = separateCallActive || (avTransport === 'trtc' && cloudAudioPlaying);
        render();
        if (stream) void playDirect(kind);
      },
      onConnection(state) { if (direct === owner) { directState = state; render(); } },
      onAudioPressure() {
        if (direct === owner && avTransport === 'direct' && connected && authoritativePeer) screenRoutes.protectAudio();
      },
      onQuality(evidence) {
        if (direct === owner && diagnosticsEnabled && avTransport === 'direct' && connected && authoritativePeer) {
          pendingQuality = { targetStreamId: authoritativePeer, evidence, context: incidentContext(evidence) };
        }
      },
      onFallback(reason, evidence) {
        if (direct !== owner || avTransport !== 'direct') return;
        fallbackReason = reason; fallbackEvidence = evidence; fallbackContext = incidentContext(evidence); requestCloud(); render();
      },
    });
    direct = owner; owner.setCamera(sentCamera); publishMicrophone();
  }
  function closeCloud() {
    const old = rtc; rtc = null;
    if (old) {
      const retiring = old.dispose().catch(() => {});
      const previous = cloudRetiring;
      const done = previous ? Promise.all([previous, retiring]).then(() => {}) : retiring;
      cloudRetiring = done;
      void done.then(() => { if (cloudRetiring === done) cloudRetiring = null; });
    }
    cloudPrimaryReady = false; cloudAudioPlaying = false;
    if (direct) directAudio.muted = separateCallActive;
    cloudCameraAvailable = false; cloudAudioBlocked = false; cloudCameraBlocked = false; cloudScreenBlocked = false; showPlaybackRetry();
    if (!direct) remoteReady = false;
    rtcCameraHost.hidden = true; rtcState = ''; rtcFailure = '';
    cloudScreenAvailable = false;
    if (screenRoutes.wantsCloud('student')) screen?.setTrtcRemote(false);
    if (screenRoutes.wantsCloud('teacher')) { teacherDesktop.available(false); teacherDesktop.blocked(false); }
  }
  function closeRtc() {
    win.clearTimeout(rtcGrace); rtcGrace = 0;
    screenRoutes.configure(false, '', []); screenRoutesEnabled = false; screenPreviewEnabled = false;
    supportsTeacherScreen = false; teacherShareVersion = 0; lastShareSignal = 0; stopRetries = 0; teacherDesktop.reset();
    cloudScreenNeeded = false; cloudScreenTrack = null; cloudLocked = false; diagnosticsEnabled = false; audioDiagnostics = false; videoDiagnostics = false; cameraReliefDiagnostics = false; directLease = '';
    screen?.setTrtc(null); closeDirect(); closeCloud();
    beautyTrack?.stop(); beautyTrack = null; triedBeautyCapture = false; sentCamera = null;
  }
  const screenTransport = {
    setScreen(track: MediaStreamTrack | null) {
      if (config.uid !== current?.studentUid) return Promise.resolve();
      cloudScreenTrack = track;
      if (track) screenRoutes.start('student', track); else if (!screenRoutes.wantsPreview('student')) screenRoutes.unpublish('student');
      if (track && !screenRoutes.wantsCloud('student')) return Promise.resolve();
      return rtc?.setScreen(track) || Promise.resolve();
    },
    setRemoteView(kind: 'screen', host: HTMLElement | null) {
      if (config.uid !== current?.teacherUid) return Promise.resolve();
      if (host && !screenRoutes.wantsCloud('student')) return Promise.resolve();
      return rtc?.setRemoteView(kind, host) || Promise.resolve();
    },
  };
  function setupCloudMedia(owner: NonNullable<typeof rtc>) {
    const full = avTransport === 'trtc';
    void owner.setRemoteView('camera', full ? rtcCameraHost : null).catch(error => rtcError(owner, error));
    void owner.setRemoteAudioMuted(!full || separateCallActive).catch(error => rtcError(owner, error));
    if (full) {
      void owner.setCamera(sentCamera).catch(error => rtcError(owner, error));
      publishMicrophone();
    }
  }
  function joinCloud(owner: NonNullable<typeof rtc>, ticket: TrtcTicket) {
    const join = () => { if (rtc === owner && rtcTicket === ticket) return owner.join(ticket); };
    void Promise.resolve(cloudRetiring ? cloudRetiring.then(join) : join()).catch(error => rtcError(owner, error));
  }
  function ensureCloud(renew = false) {
    if (!rtcTicket || !current) return;
    if (rtc) { if (renew) joinCloud(rtc, rtcTicket); return; }
    const owner = (options.trtcFactory || createLessonTrtc)({
      screenPublisher: config.uid === current.teacherUid ? 'teacher' : 'student',
      onConnection(state) {
        if (rtc !== owner) return;
        rtcState = state;
        if (state === 'connected') rtcFailure = '';
        render();
      },
      onNetworkPressure() {
        if (rtc === owner && avTransport === 'trtc') screenRoutes.protectAudio();
      },
      onPrimaryReady(ready) {
        if (rtc !== owner) return;
        cloudPrimaryReady = ready;
        if (ready) void Promise.resolve().then(finishCloudHandoff);
      },
      onRemoteAudioReady(playing) {
        if (rtc !== owner) return;
        cloudAudioPlaying = playing;
        if (direct && avTransport === 'trtc') {
          directAudio.muted = separateCallActive || playing;
          finishCloudHandoff();
        }
      },
      onRemoteVideo(kind, available) {
        if (rtc !== owner) return;
        if (kind === 'screen') {
          cloudScreenAvailable = available;
          if (config.uid === current?.teacherUid) {
            if (screenRoutes.wantsCloud('student')) screen?.setTrtcRemote(available);
          } else if (screenRoutes.wantsCloud('teacher')) teacherDesktop.available(available);
        }
        else {
          cloudCameraAvailable = available;
          if (available) finishCloudHandoff();
          if (avTransport === 'trtc' && !direct) { remoteReady = available; render(); }
        }
      },
      onAutoplayBlocked(blocked, kind) {
        if (rtc !== owner) return;
        if (kind === 'audio') cloudAudioBlocked = blocked;
        else if (kind === 'camera') cloudCameraBlocked = blocked;
        else if (kind === 'screen') { cloudScreenBlocked = blocked; teacherDesktop.blocked(blocked); }
        showPlaybackRetry();
      },
      onError(error) { rtcError(owner, error); },
    });
    rtc = owner; rtcState = 'connecting';
    setupCloudMedia(owner); bindTeacherDesktop(owner);
    if (cloudScreenNeeded && screenRoutes.wantsCloud('student') && cloudScreenTrack?.readyState === 'live') {
      void owner.setScreen(cloudScreenTrack).catch(error => rtcError(owner, error));
    }
    joinCloud(owner, rtcTicket);
  }
  function switchToCloud() {
    const upgrading = avTransport === 'direct';
    avTransport = 'trtc'; cloudLocked = true; clearDirectReport();
    if (upgrading && rtc) setupCloudMedia(rtc);
    ensureCloud(); render();
  }
  function configureTransport(next: 'legacy' | 'trtc', ticket?: TrtcTicket,
    routing?: LessonRouting) {
    if (!current || disposed) return;
    win.clearTimeout(rtcGrace); rtcGrace = 0;
    const changed = provider !== next;
    if (provider !== 'pending' && changed) { closeRtc(); releaseNoise(); audio.stop(); clearRemote(); }
    provider = next; rtcTicket = ticket;
    useReservedOutput(provider === 'legacy');
    if (changed) startCaptureClock(captureTimerWindow);
    if (next === 'legacy') return;
    if (!ticket) { closeRtc(); rtcFailure = '课堂没有收到腾讯音视频凭证，请重新进入。'; render(); return; }
    const existing = rtc;
    if (routing) {
      diagnosticsEnabled = routing.avDiagnostics === true;
      audioDiagnostics = diagnosticsEnabled && routing.audioDiagnostics === true;
      videoDiagnostics = audioDiagnostics && routing.videoDiagnostics === true;
      cameraReliefDiagnostics = videoDiagnostics && routing.cameraReliefDiagnostics === true;
      pathDiagnostics = routing.pathDiagnostics === true;
      setupCheckDiagnostics = pathDiagnostics && routing.setupCheckDiagnostics === true;
      setupCheckIncoming = setupCheckDiagnostics && routing.setupCheckIncoming === true;
      screenRoutesEnabled = routing.screenDirect === true;
      screenPreviewEnabled = screenRoutesEnabled && routing.screenPreviewDirect === true;
      screenRoutes.configure(screenRoutesEnabled, routing.ownStreamId || '', routing.iceServers || [], pathDiagnostics, setupCheckDiagnostics, setupCheckIncoming);
    }
    if (routing?.avTransport === 'direct' && !cloudLocked) {
      avTransport = 'direct';
      if (directLease !== routing.ownStreamId) { closeDirect(); directLease = routing.ownStreamId || ''; }
      startDirect(routing);
    } else if (routing || changed) switchToCloud();
    screen?.setTrtc(screenTransport);
    if (avTransport === 'trtc' || needsCloudScreen()) ensureCloud(!!existing);
    render();
  }
  async function restoreOutput() {
    if (provider === 'pending') return;
    if (provider === 'trtc') {
      // Execute all pending players inside the same click, including a cloud
      // screen alongside direct sound. Each player reports its own recovery.
      if (directScreenBlocked) screenRoutes.retry('student');
      await Promise.allSettled([rtc?.resumePlayback(), playDirect('audio'), playDirect('video')]);
      return;
    }
    if (!current || disposed || !audio.listen || separateCallActive) return;
    const attempt = ++legacyOutputAttempt;
    let blocked = false;
    try { await audio.listen(); }
    catch (error) { blocked = error?.name === 'VoicePlaybackBlockedError' && error.browserBlocked === true; }
    if (attempt === legacyOutputAttempt) { legacyAudioBlocked = blocked; showPlaybackRetry(); }
  }
  function syncCallAudio() {
    const active = win.__onebyoneVoiceAudioUid === config.uid;
    if (active === separateCallActive) return;
    separateCallActive = active;
    showPlaybackRetry();
    // Drop already scheduled speech so the two conversations cannot overlap.
    audio.resetReceive();
    audio.setTransmitting(provider === 'legacy' && !!current && connected && audio.ready && !active && !audioResuming);
    directAudio.muted = active || (avTransport === 'trtc' && cloudAudioPlaying); publishMicrophone();
    if (rtc) {
      const owner = rtc;
      void owner.setRemoteAudioMuted(active || avTransport === 'direct').catch(error => rtcError(owner, error));
    }
    if (!active && current) void restoreOutput();
    if (current) render();
  }
  win.addEventListener('onebyone:voice-audio-change', syncCallAudio);
  const canRecover = () => !!current && connected && !disposed && (!doc.hidden || !!pip && !pip.closed);
  function devicePermissionHint(device: '麦克风' | '摄像头') {
    const settings = browser === 'Safari' ? 'Safari 设置中的「网站」' : '地址栏的网站设置';
    return `${device}权限未开启。请在${settings}中允许${device}，然后重试。`;
  }
  const recoverCamera = watchLostDevice('camera', {
    active: () => canRecover() && cameraWanted && !cameraStream,
    restart: async () => { await startCamera(); return !!cameraStream; }, denied() { cameraFailure = devicePermissionHint('摄像头'); render(); },
  });
  const recoverAudio = watchLostDevice('microphone', {
    active: () => canRecover() && !muted && !microphoneReady(),
    restart: async () => { await startAudio(); return microphoneReady(); }, denied() { audioFailure = devicePermissionHint('麦克风'); render(); },
  });

  function cameraLost(stream: MediaStream) {
    if (cameraStream !== stream) return;
    stopCamera(); cameraFailure = '摄像头已断开。接好设备后，可点摄像头按钮重新开启。';
    render(); recoverCamera.lost();
  }
  function microphoneLost() {
    if (!current || disposed) return;
    releaseNoise(); audio.releaseInput(); publishMicrophone(); audioFailure = '麦克风已断开。接好设备后，可点麦克风按钮重新开启。';
    render(); recoverAudio.lost();
  }
  function checkDevices() {
    if ((rtc || direct) && cameraStream && captureTimerWindow.document.hidden) publishCamera(cameraStream.getVideoTracks()[0] || null);
    if (!canRecover()) return;
    if (cameraStream?.getVideoTracks().some(track => track.readyState === 'ended')) cameraLost(cameraStream);
    if (audio.inputEnded) microphoneLost();
    if (audio.needsResume) void restoreOutput();
    if (cameraStream && localVideo.paused) void localVideo.play().catch(() => {});
    void recoverCamera.check(); void recoverAudio.check();
  }
  doc.addEventListener('visibilitychange', resetHiddenStats);
  doc.addEventListener('visibilitychange', checkDevices);
  win.addEventListener('pageshow', checkDevices);
  win.addEventListener('focus', checkDevices);
  win.navigator.mediaDevices?.addEventListener?.('devicechange', checkDevices);

  function devicePreferences(lesson: LessonMediaRoom) {
    try {
      const value = JSON.parse(win.localStorage.getItem(`onebyone.lesson.devices.v1:${config.uid}:${lesson._id}`) || 'null');
      return value && typeof value.cameraWanted === 'boolean' && typeof value.muted === 'boolean'
        ? { cameraWanted: value.cameraWanted as boolean, muted: value.muted as boolean, noise: value.noise !== false } : undefined;
    } catch { return undefined; }
  }
  function saveDevicePreferences() {
    if (!current) return;
    try {
      win.localStorage.setItem(`onebyone.lesson.devices.v1:${config.uid}:${current._id}`,
        JSON.stringify({ cameraWanted, muted, ...(config.uid === current.teacherUid && !noiseWanted && !noiseError && { noise: false }) }));
    } catch { /* Optional preferences must never prevent a live class. */ }
  }
  function loadBeautyPreferences() {
    try {
      beautySettings = normalizeBeautySettings(JSON.parse(win.localStorage.getItem(`onebyone.lesson.beauty.v1:${config.uid}`) || 'null'));
    } catch { beautySettings = { ...DEFAULT_TEACHER_BEAUTY }; }
    for (const { key, input, output } of beautySliders) {
      input.value = String(beautySettings[key]);
      output.textContent = input.value;
    }
  }
  const hasBeauty = () => beautySliders.some(({ key }) => beautySettings[key] > 0);
  function stopBeauty() {
    beautyProcessor?.dispose(); beautyProcessor = null; beautyPreview = false; beautyFailure = ''; localPreview.hidden = true;
  }
  function localCameraFrame(targetWidth: number): HTMLVideoElement | HTMLCanvasElement {
    if (!current || config.uid !== current.teacherUid || !hasBeauty()) {
      if (beautyPreview) { beautyPreview = false; render(); }
      return localVideo;
    }
    let source: HTMLCanvasElement | HTMLVideoElement = localVideo;
    try {
      if (!beautyProcessor) {
        const attempt = generation;
        beautyProcessor = (options.beautyFactory || createTeacherCameraBeauty)(localPreview, message => {
          if (disposed || attempt !== generation || !current) return;
          beautyFailure = message; if (message) beautyPreview = false; render();
        });
      }
      source = beautyProcessor.process(localVideo, beautySettings, targetWidth);
    } catch {
      // A failing device/GPU filter must not interrupt the unfiltered camera.
      if (!beautyFailure) { beautyFailure = '美颜暂不可用，当前使用原画。'; render(); }
    }
    const filtered = source === localPreview;
    if (filtered !== beautyPreview) { beautyPreview = filtered; render(); }
    return source;
  }
  for (const { key, input, output } of beautySliders) {
    input.addEventListener('input', () => {
      if (!current || config.uid !== current.teacherUid) return;
      beautySettings[key] = input.valueAsNumber;
      output.textContent = input.value;
      try { win.localStorage.setItem(`onebyone.lesson.beauty.v1:${config.uid}`, JSON.stringify(beautySettings)); } catch { /* Optional settings. */ }
      if (!hasBeauty()) stopBeauty();
      render();
    });
  }

  function updatePanelSizeButton() {
    const minimized = !pip && (panelWidth < PANEL_WIDTH || !!returnToDesktop);
    root.classList.toggle('is-mini', minimized);
    compact.textContent = minimized ? '还原' : '缩小';
    compact.setAttribute('aria-pressed', String(minimized));
    compact.title = returnToDesktop ? '还原到桌面置顶悬浮窗' : minimized ? '还原摄像头窗口大小'
      : pip ? '缩小到网页内，可随时还原桌面置顶' : '缩小摄像头窗口';
  }
  function render() {
    if (disposed) return;
    setPlaybackRetryVisible(!outputRetry.hidden);
    const cameraOn = !!cameraStream;
    localVideo.hidden = !cameraOn || beautyPreview; localPreview.hidden = !cameraOn || !beautyPreview; localPlaceholder.hidden = cameraOn;
    const isTeacher = !!current && config.uid === current.teacherUid;
    const teacherButton = isTeacher && supportsTeacherScreen;
    teacherDesktop.button.hidden = !teacherButton;
    teacherDesktop.enable(teacherButton && connected && peerOnline);
    const screenState = screen!.snapshot();
    screenView.setDetail(!!detailCanvas || screenState.trtcVisible);
    const showingScreen = isTeacher && screenState.watching && (!!screenState.remoteSource || screenState.trtcVisible || screenState.previewVisible);
    screenView.previewHost.hidden = !screenState.previewVisible;
    localTile.classList.toggle('is-compact', !cameraOn && remoteReady);
    remoteTile.classList.toggle('is-compact', !remoteReady && cameraOn);
    grid.classList.toggle('has-two-pictures', cameraOn && remoteReady && !beautyExpanded);
    remoteVideo.hidden = provider === 'trtc' || !remoteReady || !!nativeCanvas;
    directVideo.hidden = !direct || !remoteReady;
    rtcCameraHost.hidden = !!direct || !rtc || !remoteReady;
    if (nativeCanvas) nativeCanvas.hidden = !remoteReady;
    remotePlaceholder.hidden = remoteReady;
    const watching = isTeacher && screenState.watching;
    if (watching && !root.classList.contains('is-viewing-screen')) {
      root.classList.toggle('is-wide-screen', !!pip && pip.innerWidth >= 320 && pip.innerWidth / pip.innerHeight >= 1.5);
    }
    root.classList.toggle('is-viewing-screen', watching);
    if (observingDock !== watching) {
      observingDock = watching;
      if (watching) for (const node of [root, grid, header, outputRetry, controls, screenStatus, status, beautyControls]) dockObserver?.observe(node);
      else dockObserver?.disconnect();
    }
    screenView.update(isTeacher && screenState.watching, screenState.peerSharing, showingScreen, screenState.waitingForDetail, screenState.delayedDetail);
    remoteScreen.hidden = !showingScreen || !screenState.remoteSource || screenState.previewVisible;
    if (!remoteScreen.hidden) { if (remoteScreen.getAttribute('src') !== screenState.remoteSource) remoteScreen.src = screenState.remoteSource!; }
    else remoteScreen.removeAttribute('src');
    remoteName.textContent = current ? `${isTeacher ? current.studentName : current.teacherName} · ${isTeacher ? '学员' : '老师'}` : '对方';
    screenToggle.hidden = !isTeacher;
    screenToggle.disabled = !connected || !peerOnline;
    const screenLabel = screenState.watching ? '停止查看学员屏幕' : '查看学员整个屏幕';
    screenToggle.title = screenLabel; screenToggle.setAttribute('aria-label', screenLabel);
    screenToggle.setAttribute('aria-pressed', String(screenState.watching));
    localTile.style.setProperty('--controls-space', teacherButton ? '147px' : isTeacher ? '119px' : '70px');
    remoteTile.style.setProperty('--controls-space', isTeacher ? '38px' : '6px');
    if (hasScreenRequest !== screenState.requested) {
      hasScreenRequest = screenState.requested;
      // The browser may throttle the background tab's PiP canvas timer.
      if (composite) drawComposite();
    }
    pageConsent.update(screenState);
    desktopConsent?.update(screenState);
    if (watching && screenStatus.parentNode !== screenView.dock) screenView.dock.append(screenStatus);
    else if (!watching && screenStatus.parentNode === screenView.dock) grid.after(screenStatus);
    screenStatus.textContent = screenState.statusText || screenState.error;
    screenStatus.hidden = !screenStatus.textContent;
    if (browser) {
      macScreenHelp.hidden = !screenState.permissionHelp;
      if (macScreenHelp.hidden) macScreenHelp.open = false;
    }
    beautyToggle.hidden = !isTeacher; beautyControls.hidden = !isTeacher || !beautyExpanded;
    beautyToggle.setAttribute('aria-expanded', String(isTeacher && beautyExpanded));
    const cameraLabel = cameraOn ? '摄像头已开启，点击关闭' : '摄像头已关闭，点击开启';
    camera.title = cameraLabel; camera.setAttribute('aria-label', cameraLabel); camera.dataset.state = cameraOn ? 'on' : 'off';
    camera.setAttribute('aria-pressed', String(cameraOn)); camera.disabled = cameraStarting;
    const microphoneLabel = !microphoneReady() ? '麦克风未开启，点击开启' : muted ? '麦克风已静音，点击取消静音' : '麦克风已开启，点击静音';
    microphone.title = microphoneLabel; microphone.setAttribute('aria-label', microphoneLabel); microphone.dataset.state = microphoneReady() && !muted ? 'on' : 'off';
    microphone.setAttribute('aria-pressed', String(microphoneReady() && !muted)); microphone.disabled = audioStarting;
    noise.hidden = !isTeacher;
    const noiseLabel = noiseError ? '增强降噪不可用，已恢复原声，点击重试'
      : !noiseWanted ? '麦克风增强降噪已关闭，点击开启'
        : noiseTrack ? '麦克风增强降噪已开启，点击关闭'
          : noiseFilter ? '增强降噪正在启动，点击关闭' : '增强降噪已设为开启，等待麦克风，点击关闭';
    noise.title = noiseLabel; noise.setAttribute('aria-label', noiseLabel);
    noise.dataset.state = noiseWanted ? 'on' : 'off';
    noise.setAttribute('aria-pressed', String(noiseWanted));
    desktop.hidden = !!pip || !!fallbackVideo || pipPending || !desktopFailure;
    desktop.disabled = pipPending;
    compact.disabled = pipPending;
    updatePanelSizeButton();
    retry.hidden = !rtcFailure && !cameraFailure && !audioFailure && (!!cameraStream || !cameraWanted) && microphoneReady();
    peerLabel.textContent = peerOnline ? '双方已连接' : '等待对方';
    peerLabel.title = peerLabel.textContent;
    peerLabel.classList.toggle('is-online', peerOnline);
    const base = !connected ? '正在恢复连接…' : separateCallActive ? '独立语音通话中，挂断后自动恢复课堂声音。' : '';
    const inputStatus = inputPaused && !muted && !separateCallActive ? '麦克风暂时收不到声音，请检查耳机连接或系统的输入设备。' : '';
    const connectionStatus = fallbackReason || avTransport === 'trtc' && direct ? '直连不稳定，正在切换到腾讯课堂…'
      : direct && peerOnline && directState !== 'connected' ? '正在建立师生直连…' : rtc && avTransport === 'trtc' && rtcState !== 'connected' && !rtcFailure ? '正在连接腾讯课堂音视频…' : '';
    status.textContent = [base, connectionStatus, teacherDesktop.error, rtcFailure, cameraFailure, audioFailure, inputStatus, desktopFailure, beautyFailure].filter(Boolean).join(' ');
    status.hidden = !status.textContent;
  }
  // Give the new desktop row its own space. If the OS limits the window, use
  // any spare teacher-tile height before scaling the two learner views together.
  function screenLayout(measureOnly = false) {
    if (screenView.dock.hidden || root.hidden || !root.isConnected) return 0;
    const host = root.ownerDocument.defaultView!;
    const width = grid.clientWidth;
    if (!width) return 0;
    const wide = !!pip && root.classList.contains('is-wide-screen') && grid.classList.contains('has-two-pictures') && width >= 320;
    const teacher = localTile.classList.contains('is-compact') ? 40 : (wide ? (width - 1) / 2 : width) * 9 / 16;
    const learner = remoteTile.classList.contains('is-compact') ? 40 : (wide ? (width - 1) / 2 : width) * 9 / 16;
    const maximum = pip ? pip.innerHeight : parseFloat(host.getComputedStyle(root).maxHeight);
    if (!Number.isFinite(maximum) || maximum <= 0) return 0;
    let remaining = maximum - header.offsetHeight - outputRetry.offsetHeight - controls.offsetHeight - (root.offsetHeight - root.clientHeight);
    for (const row of Array.from(content.children) as HTMLElement[]) {
      if (row === grid || row.hidden) continue;
      const style = host.getComputedStyle(row);
      remaining -= row.offsetHeight + Number.parseFloat(style.marginTop || '0') + Number.parseFloat(style.marginBottom || '0');
    }
    if (!beautyControls.hidden) remaining -= beautyControls.offsetHeight + 1;
    remaining -= wide ? 1 : 2;
    const desired = wide ? 2 * learner : teacher + 2 * learner;
    if (measureOnly) return Math.max(0, Math.ceil(desired - remaining));
    const self = wide ? 0 : Math.min(teacher, Math.max(Math.min(32, teacher), remaining - learner * 2));
    const view = Math.max(1, Math.min(learner, (remaining - self) / 2));
    grid.style.setProperty('--watch-teacher-height', (wide ? view : self) + 'px');
    grid.style.setProperty('--watch-learner-height', view + 'px');
    return 0;
  }
  function clearRemote() {
    displayStats.reset();
    newestVideo = null; decodingTicket = undefined; cameraFlow.reset();
    nativeCamera.reset(); peerWantsNativeCamera = false; lastCameraKeySequence = -1;
    nativeCanvas?.remove(); nativeCanvas = null;
    remoteAt = 0; remotePending = false; remoteReady = false; remoteSequence = -1;
    remoteVideo.removeAttribute('src'); remoteVideo.hidden = true;
    remotePlaceholder.hidden = false; remotePlaceholder.textContent = peerOnline ? '等待对方的摄像头画面' : '等待对方加入';
    audio.resetReceive(); remoteAudioStream = ''; remoteVideoStream = ''; remoteAudioSequence = -1;
    legacyOutputAttempt++; legacyHasSpeech = false; legacyAudioBlocked = false; showPlaybackRetry();
  }
  function place(next: { x: number; y: number }) {
    // Pointer coordinates and viewport bounds are visual pixels, unlike offsetWidth after scaling.
    const { width, height } = root.getBoundingClientRect();
    position = { x: Math.max(8, Math.min(Math.max(8, win.innerWidth - width - 8), next.x)),
      y: Math.max(8, Math.min(Math.max(8, win.innerHeight - height - 8), next.y)) };
    root.style.transformOrigin = 'top left';
    root.style.left = `${position.x}px`; root.style.top = `${position.y}px`; root.style.right = 'auto'; root.style.bottom = 'auto';
  }
  function setPanelWidth(width: number, anchor?: DOMRect) {
    panelWidth = Math.max(MINI_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(width)));
    if (panelWidth === PANEL_WIDTH) root.style.removeProperty('--lesson-scale');
    else root.style.setProperty('--lesson-scale', String(panelWidth / PANEL_WIDTH));
    updatePanelSizeButton();
    if (!position || pip || root.hidden) return;
    if (!anchor) {
      place(position);
      return;
    }
    const bounds = root.getBoundingClientRect();
    place({ x: anchor.right - bounds.width, y: anchor.bottom - bounds.height });
  }
  function stopCamera() {
    publishCamera(null); beautyTrack?.stop(); beautyTrack = null; triedBeautyCapture = false;
    stopBeauty();
    const previous = cameraStream; cameraStream = null;
    previous?.getTracks().forEach((track) => track.stop()); localVideo.srcObject = null; localVideo.hidden = true;
  }
  async function startCamera(attempt = generation) {
    if (!current || disposed || cameraStream || cameraStarting || !cameraWanted) return;
    cameraStarting = true; cameraFailure = ''; render();
    try {
      if (!win.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('摄像头需要 HTTPS 或本机 localhost 安全连接。');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
        width: { ideal: VIDEO_WIDTH }, height: { ideal: VIDEO_HEIGHT }, frameRate: { ideal: VIDEO_FPS, max: VIDEO_FPS }, facingMode: 'user',
      } });
      if (attempt !== generation || disposed || !current || !cameraWanted) { stream.getTracks().forEach((track) => track.stop()); return; }
      cameraStream = stream; localVideo.srcObject = stream; publishCamera(stream.getVideoTracks()[0] || null);
      for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => cameraLost(stream));
      // WebKit can defer playback until a video is visible and has a frame.
      // The device is available as soon as its track is attached.
      void localVideo.play().catch(() => {});
    } catch (cause) {
      if (attempt === generation && current) {
        cameraFailure = permissionDenied(cause) ? devicePermissionHint('摄像头') : cameraError(cause);
      }
    }
    finally { if (attempt === generation) { cameraStarting = false; render(); } }
  }
  async function startAudio(attempt = generation) {
    if (!current || disposed || audioStarting || audioResuming) return;
    if (provider === 'pending') { pendingMicrophone = true; return; }
    pendingMicrophone = false;
    if (provider === 'legacy' && !audio.ready) void restoreOutput();
    if (microphoneReady()) audioResuming = true; else audioStarting = true;
    audio.setTransmitting(false); audioFailure = ''; render();
    try {
      await audio.start(provider === 'trtc');
      if (attempt !== generation || disposed || !current || !microphoneReady()) return;
      audio.setMuted(muted); audio.setTransmitting(provider === 'legacy' && connected && !separateCallActive);
      syncNoise();
      publishMicrophone();
    } catch (cause) {
      if (attempt === generation && current) {
        if (!microphoneReady()) releaseNoise();
        audioFailure = permissionDenied(cause) ? devicePermissionHint('麦克风') : microphoneError(cause);
      }
    }
    finally { if (attempt === generation) { audioStarting = false; audioResuming = false; render(); } }
  }
  function stopFallback() {
    win.clearInterval(compositeTimer); compositeTimer = 0;
    fallbackStream?.getTracks().forEach((track) => track.stop()); fallbackStream = null;
    if (fallbackVideo) { fallbackVideo.srcObject = null; fallbackVideo.remove(); fallbackVideo = null; }
    composite = null;
  }
  function restorePanel() {
    desktopConsent?.dispose(); desktopConsent = undefined;
    if (root.ownerDocument !== doc && !disposed) doc.body.append(root);
    dockResizeHost?.cancelAnimationFrame(dockResizeFrame); dockResizeFrame = 0; dockResizeHost = null;
    screenDesktopSize = null; beautyDesktopSize = null; beautyExpanded = false;
    pip = null; root.classList.remove('is-desktop'); startCaptureClock(win); render();
    if (position) place(position);
  }
  function closeDesktop() {
    const previous = pip; pip = null;
    try { previous?.close(); } catch { /* The browser may already have closed PiP. */ }
    restorePanel();
    if ((doc as Document & { pictureInPictureElement?: Element }).pictureInPictureElement === fallbackVideo) {
      void (doc as Document & { exitPictureInPicture?: () => Promise<void> }).exitPictureInPicture?.().catch(() => {});
    }
    if (fallbackVideo?.webkitSetPresentationMode) {
      try { fallbackVideo.webkitSetPresentationMode('inline'); } catch { /* Unsupported presentation mode. */ }
    }
    stopFallback();
  }
  function drawComposite() {
    if (!composite || !current) return;
    const context = composite.getContext('2d'); if (!context) return;
    const isTeacher = config.uid === current.teacherUid;
    const local = cameraStream && localVideo.readyState >= 2 ? (beautyPreview ? localPreview : localVideo) : null;
    const rtcVideo = rtcCameraHost.querySelector('video');
    const remotePicture = direct && remoteReady && directVideo.readyState >= 2 ? directVideo : rtc && remoteReady && rtcVideo && rtcVideo.readyState >= 2 ? rtcVideo : nativeCanvas && !nativeCanvas.hidden ? nativeCanvas
      : !remoteVideo.hidden && remoteVideo.complete && remoteVideo.naturalWidth ? remoteVideo : null;
    const previewVideo = screenView.previewHost.querySelector('video');
    const sharedScreen = !screenView.previewHost.hidden && previewVideo && previewVideo.readyState >= 2 ? previewVideo
      : !remoteScreen.hidden && remoteScreen.complete && remoteScreen.naturalWidth ? remoteScreen : null;
    const screenSlot = isTeacher && !screenView.dock.hidden;
    const tiles = [
      { source: isTeacher ? local : remotePicture, label: `${current.teacherName} · 老师` },
      { source: isTeacher ? remotePicture : local, label: `${current.studentName} · 学员`, reserve: screenSlot },
      { source: screenSlot && !screenView.expanded ? sharedScreen : null, label: '学员屏幕', reserve: screenSlot },
    ].filter(tile => tile.source || tile.reserve);
    const height = 180 * Math.max(1, tiles.length);
    const clock = options.countdown?.tick();
    const fullHeight = height + (clock ? 32 : 0);
    if (composite.height !== fullHeight) composite.height = fullHeight;
    // Video-only PiP has no HTML header. Keep the clock clear of consent notices and camera tiles.
    if (clock) {
      context.fillStyle = '#111b2d'; context.fillRect(0, height, 320, 32);
      context.fillStyle = clock.urgent ? '#ff858c' : '#80ead8'; context.font = 'bold 18px system-ui';
      context.fillText(clock.remaining, 12, height + 22);
      context.fillStyle = clock.urgent ? '#ff858c' : '#d5dfef'; context.font = '14px system-ui';
      context.fillText(`${clock.end} 下课`, 228, height + 21);
    }
    context.fillStyle = '#243044'; context.fillRect(0, 0, 320, height);
    context.font = '14px sans-serif';
    if (!tiles.length) { context.fillStyle = '#cbd5e1'; context.fillText('等待摄像头画面', 12, 92); }
    tiles.forEach(({ source, label }, index) => {
      const top = 180 * index;
      if (!source) return;
      try {
        const sw = 'videoWidth' in source ? source.videoWidth : 'naturalWidth' in source ? source.naturalWidth : source.width;
        const sh = 'videoHeight' in source ? source.videoHeight : 'naturalHeight' in source ? source.naturalHeight : source.height;
        if (sw && sh) {
          const scale = Math.min(320 / sw, 180 / sh);
          const width = sw * scale; const h = sh * scale;
          context.drawImage(source, (320 - width) / 2, top + (180 - h) / 2, width, h);
        }
      } catch { /* First frame may still be decoding. */ }
      context.fillStyle = '#111827cc'; context.fillRect(5, top + 154, Math.min(310, context.measureText(label).width + 12), 21);
      context.fillStyle = '#f8fafc'; context.fillText(label, 11, top + 169, 298);
    });
    if (!isTeacher && !hasScreenRequest && (screen?.hasMarks() || teacherDesktop.receiving)) {
      context.fillStyle = '#12283a'; context.fillRect(0, 0, 320, 34);
      context.fillStyle = '#fff'; context.font = 'bold 14px sans-serif';
      context.fillText(screen?.hasMarks() ? '老师在你的屏幕上做了标注，回到课堂查看' : '老师正在分享整个屏幕，回到课堂查看', 8, 22);
    }
    if (hasScreenRequest) {
      context.fillStyle = '#12283a'; context.fillRect(0, 0, 320, 53);
      context.fillStyle = '#fff'; context.font = 'bold 16px sans-serif';
      context.fillText('老师请求查看你的屏幕', 12, 22);
      context.font = '13px sans-serif'; context.fillText('请返回课堂网页，选择共享或暂不共享。', 12, 43);
    }
  }
  function cancelDesktop(reservation?: LessonDesktopReservation) {
    if (!reservation || reservation.cancelled) return;
    reservation.cancelled = true; reservations.delete(reservation); win.clearTimeout(reservation.timer); reservation.abort?.();
    if (desktopReservation === reservation) desktopReservation = null;
    try { reservation.window?.close(); } catch { /* The user may already have closed it. */ }
  }
  function prepareDesktop(size = { width: PANEL_WIDTH, height: 350 }): LessonDesktopReservation | undefined {
    if (disposed) return;
    const picture = (win as DesktopWindow).documentPictureInPicture;
    if (!picture?.requestWindow) return;
    const reservation: LessonDesktopReservation = { cancelled: false, claimed: false, window: null,
      promise: null as unknown as Promise<PictureInPictureWindow>, timer: 0 };
    reservations.add(reservation);
    // This call must run synchronously in the join click, before its REST await.
    try {
      reservation.promise = picture.requestWindow({ ...size, preferInitialWindowPlacement: true });
    } catch (cause) {
      reservation.promise = Promise.reject(cause);
    }
    const request = reservation.promise.then(next => {
      reservation.window = next;
      if (disposed || reservation.cancelled || next.closed) { next.close(); return next; }
      const style = next.document.createElement('style'); style.textContent = PIP_STYLE; next.document.head.append(style);
      next.document.title = 'OneByOne 上课';
      const waiting = next.document.createElement('p'); waiting.textContent = '正在进入课堂…';
      waiting.style.cssText = 'padding:24px;margin:0;color:#cbd5e1'; next.document.body.append(waiting);
      next.addEventListener('pagehide', () => {
        reservation.cancelled = true; reservations.delete(reservation); win.clearTimeout(reservation.timer);
        if (desktopReservation === reservation) desktopReservation = null;
        if (pip === next) {
          desktopFailure = current ? '桌面悬浮已关闭，可点击重新打开悬浮窗。' : '';
          restorePanel();
        }
      }, { once: true });
      return next;
    });
    const cancelled = new Promise<PictureInPictureWindow>((_resolve, reject) => {
      reservation.abort = () => reject(new Error('桌面悬浮未能开启，请点击重新打开悬浮窗。'));
    });
    reservation.promise = Promise.race([request, cancelled]);
    // A rejected browser request is inspected on join, never an unhandled rejection.
    void reservation.promise.catch(() => {});
    reservation.timer = win.setTimeout(() => {
      if (!reservation.window || !reservation.claimed) cancelDesktop(reservation);
    }, 30000);
    return reservation;
  }
  async function adoptDesktop(reservation: LessonDesktopReservation, attempt = generation) {
    reservation.claimed = true; desktopReservation = reservation;
    desktopFailure = ''; pipPending = true; render();
    try {
      const next = await reservation.promise;
      win.clearTimeout(reservation.timer);
      if (disposed || reservation.cancelled || next.closed || !current || generation !== attempt
        || desktopReservation !== reservation) {
        if (!disposed && current && generation === attempt && (reservation.cancelled || next.closed)) {
          desktopFailure = '桌面悬浮已关闭，可点击重新打开悬浮窗。';
        }
        cancelDesktop(reservation); return;
      }
      // Document PiP resizes asynchronously in its own window. The opener's
      // ResizeObserver can pause after its observed nodes move to that document.
      next.addEventListener('resize', () => { if (pip === next) screenLayout(); });
      pip = next; next.document.body.replaceChildren(root); root.classList.add('is-desktop'); startCaptureClock(next);
      desktopConsent = createScreenConsent(next.document, approveScreen, declineScreen, () => {
        closeDesktop(); win.focus(); pageConsent.focus();
      });
    } catch (cause: any) {
      if (attempt === generation && current && !disposed) {
        desktopFailure = cause?.name === 'NotAllowedError'
          ? '浏览器拦截了桌面悬浮，请点击重新打开悬浮窗。' : cause?.message || '桌面悬浮未能开启，请点击重新打开悬浮窗。';
      }
      cancelDesktop(reservation);
    } finally { if (attempt === generation) { pipPending = false; render(); } }
  }
  async function openDesktop(size?: { width: number, height: number }) {
    if (!current || disposed || pipPending || pip || fallbackVideo) return;
    const attempt = generation;
    const reservation = prepareDesktop(size);
    if (reservation) { await adoptDesktop(reservation, attempt); return; }
    desktopFailure = ''; pipPending = true; render();
    try {
      // Standard video PiP has no HTML controls; the controls stay on the page.
      composite = doc.createElement('canvas'); composite.width = 320; composite.height = 180;
      if (!composite.captureStream) throw new Error('当前浏览器不支持桌面悬浮，请使用支持画中画的浏览器。');
      const video = el('video', 'lesson-media__pip-composite') as PictureVideo;
      video.muted = true; video.autoplay = true; video.playsInline = true;
      if (!video.requestPictureInPicture && !video.webkitSetPresentationMode) throw new Error('当前浏览器不支持桌面悬浮，请使用支持画中画的浏览器。');
      fallbackStream = composite.captureStream(VIDEO_FPS); video.srcObject = fallbackStream; fallbackVideo = video; root.append(video);
      drawComposite(); compositeTimer = win.setInterval(drawComposite, VIDEO_INTERVAL);
      await video.play();
      if (disposed || generation !== attempt || !current || fallbackVideo !== video) return;
      const leftVideoWindow = () => {
        if (fallbackVideo !== video) return;
        stopFallback(); desktopFailure = current ? '桌面悬浮已关闭，可点击重新打开悬浮窗。' : ''; render();
      };
      video.addEventListener('leavepictureinpicture', leftVideoWindow, { once: true });
      video.addEventListener('webkitpresentationmodechanged', () => {
        if (video.webkitPresentationMode === 'inline') leftVideoWindow();
      });
      if (video.requestPictureInPicture) {
        try {
          await video.requestPictureInPicture();
          if (fallbackVideo !== video && doc.pictureInPictureElement === video) await doc.exitPictureInPicture();
          return;
        } catch (cause: any) {
          if (cause?.name !== 'NotSupportedError' || !video.webkitSetPresentationMode) throw cause;
        }
      }
      if (disposed || generation !== attempt || !current || fallbackVideo !== video) return;
      if (!video.webkitSetPresentationMode || video.webkitSupportsPresentationMode?.('picture-in-picture') === false) {
        throw new Error('这个浏览器暂时无法打开视频画中画，可继续使用网页摄像头。');
      }
      video.webkitSetPresentationMode('picture-in-picture');
      win.setTimeout(() => {
        if (fallbackVideo !== video || video.webkitPresentationMode !== 'inline') return;
        stopFallback(); desktopFailure = '画中画未打开，可在网页中重新打开悬浮窗。'; render();
      }, 1000);
    } catch (cause: any) {
      if (generation !== attempt || disposed || !current) return;
      closeDesktop();
      desktopFailure = cause?.name === 'NotAllowedError' ? '浏览器拦截了桌面悬浮，请点击重新打开悬浮窗。'
        : cause?.message || '桌面悬浮未能开启，请点击重新打开悬浮窗。';
    } finally { if (attempt === generation) { pipPending = false; render(); } }
  }
  function release(preserve?: LessonDesktopReservation) {
    legacyAudioBlocked = false; legacyHasSpeech = false; setPlaybackRetryVisible(false);
    recoverCamera.clear(); recoverAudio.clear();
    for (const reservation of reservations) if (reservation !== preserve) cancelDesktop(reservation);
    generation++; cameraStarting = false; audioStarting = false; audioResuming = false; pipPending = false;
    closeRtc(); rtcTicket = undefined; pendingMicrophone = false; provider = options.negotiateTransport ? 'pending' : 'legacy';
    authoritativePeer = ''; negotiatedFlow = false; screen?.stop(); stopCamera(); releaseNoise(); audio.stop(); clearRemote(); closeDesktop();
  }
  function stop(preserve?: LessonDesktopReservation, starting = false) {
    if (!starting) discardPreparedPlayback();
    dismissExit(); beautyExpanded = false;
    release(preserve); current = null; connected = false; peerOnline = false; root.hidden = true;
    drag = null;
    sizing = null;
    returnToDesktop = null;
    setPanelWidth(PANEL_WIDTH);
  }
  function dismissExit() {
    exitLessonId = ''; exitOverlay.hidden = true;
    header.inert = false; grid.inert = false; controls.inert = false;
  }
  function requestExit() {
    if (!current || disposed || exitLessonId) return;
    exitLessonId = current._id;
    const isTeacher = config.uid === current.teacherUid;
    exitTitle.textContent = isTeacher ? '结束本次上课？' : '离开课堂？';
    exitDetail.textContent = isTeacher ? '确认后老师和学员都会结束本次课堂。' : '确认后将关闭你的摄像头和麦克风。';
    exitConfirm.textContent = isTeacher ? '确认结束' : '确认离开';
    header.inert = true; grid.inert = true; controls.inert = true;
    exitOverlay.hidden = false; exitCancel.focus();
  }
  exitCancel.addEventListener('click', () => { dismissExit(); if (current) leave.focus(); });
  exitConfirm.addEventListener('click', () => {
    const lessonId = exitLessonId;
    if (!lessonId || disposed || current?._id !== lessonId) { dismissExit(); return; }
    dismissExit();
    options.onLeave({ confirmed: true, lessonId });
  });
  exitOverlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); exitCancel.click(); }
    if (event.key === 'Tab') {
      event.preventDefault();
      (root.ownerDocument.activeElement === exitCancel ? exitConfirm : exitCancel).focus();
    }
  });
  function resizeBeautyDesktop(expanded: boolean) {
    if (!expanded) {
      const previous = beautyDesktopSize; beautyDesktopSize = null;
      if (previous && pip === previous.window && !pip.closed) {
        try { pip.resizeTo(pip.outerWidth || previous.width, previous.height); } catch { /* A compact window can always scroll instead. */ }
      }
      return;
    }
    if (!pip || beautyDesktopSize || !(pip.outerHeight > 0)) return;
    const previous = { window: pip, width: pip.outerWidth, height: pip.outerHeight };
    try {
      // Called only from the local icon's user gesture; browsers may deny resizing.
      pip.resizeBy(0, beautyControls.offsetHeight + 1); beautyDesktopSize = previous;
    } catch { /* The independent panel remains reachable in the scroll area. */ }
  }
  beautyToggle.addEventListener('click', () => {
    if (!current || config.uid !== current.teacherUid) return;
    beautyExpanded = !beautyExpanded; render(); resizeBeautyDesktop(beautyExpanded);
  });
  screenToggle.addEventListener('click', () => {
    screen?.toggleView();
    if (screenView.dock.hidden) {
      const saved = screenDesktopSize; screenDesktopSize = null;
      // A user-resized window keeps its new dimensions when the preview closes.
      if (saved && pip === saved.window && Math.abs(pip.outerWidth - saved.newWidth) <= 2 && Math.abs(pip.outerHeight - saved.newHeight) <= 2) {
        try { pip.resizeTo(saved.oldWidth, saved.oldHeight); } catch { /* The browser controls the desktop window. */ }
      }
    } else if (pip) {
      // Chromium scales *both* dimensions if the requested window exceeds
      // one quarter of the display. Bound the height to keep the camera width.
      const display = pip.screen;
      const maxHeight = (width: number) => Math.floor(Math.min(display.height * .8, display.width * display.height / (4 * width)));
      const oldWidth = pip.outerWidth; const oldHeight = pip.outerHeight;
      let newWidth = oldWidth;
      let newHeight = oldHeight + screenLayout(true);
      if (newHeight > maxHeight(oldWidth) && root.classList.contains('is-wide-screen') && grid.classList.contains('has-two-pictures')) {
        // A short, wide desktop fits a taller single column at the original
        // camera width even when the OS disallows adding a second full row.
        newWidth = Math.ceil(remoteTile.clientWidth + oldWidth - pip.innerWidth);
        newHeight += Math.ceil(remoteTile.clientWidth * 9 / 16) + 1;
      }
      newHeight = Math.min(newHeight, maxHeight(newWidth));
      if (newHeight > oldHeight && newWidth > 0) {
        try {
          pip.resizeTo(newWidth, newHeight);
          if (newWidth !== oldWidth) root.classList.remove('is-wide-screen');
          screenDesktopSize = { window: pip, oldWidth, oldHeight, newWidth, newHeight };
        } catch { /* A constrained window uses the fitted rows below. */ }
      }
    }
    screenLayout();
    if (position && !pip) place(position);
  });
  beautyControls.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); beautyExpanded = false; render(); resizeBeautyDesktop(false); beautyToggle.focus(); }
  });
  camera.addEventListener('click', () => {
    if (!current) return;
    recoverCamera.clear();
    if (cameraStream) { cameraWanted = false; saveDevicePreferences(); stopCamera(); cameraFailure = ''; render(); }
    else if (connected) { cameraWanted = true; saveDevicePreferences(); void startCamera(); }
  });
  noise.addEventListener('click', () => {
    if (!current || disposed || current.teacherUid !== config.uid) return;
    noiseWanted = !noiseWanted; noiseError = false;
    if (noiseWanted) syncNoise();
    else {
      if (provider === 'legacy' && noiseTrack) audio.setCaptureInput(null);
      const switching = noiseTrack && !muted && !separateCallActive;
      noiseTrack = null;
      const swap = publishMicrophone();
      releaseNoise(switching ? swap : undefined);
    }
    saveDevicePreferences(); render();
  });
  microphone.addEventListener('click', () => {
    if (!current) return;
    recoverAudio.clear();
    if (!microphoneReady()) { if (connected) { muted = false; saveDevicePreferences(); void startAudio(); } }
    else { muted = !muted; saveDevicePreferences(); audio.setMuted(muted); publishMicrophone(); render(); }
  });
  desktop.addEventListener('click', () => { void openDesktop(); });
  retry.addEventListener('click', () => {
    if (!current || !connected) return;
    recoverCamera.clear(); recoverAudio.clear();
    if (provider === 'trtc' && rtcTicket && rtcFailure) { closeCloud(); if (avTransport === 'trtc' || needsCloudScreen()) ensureCloud(); }
    void Promise.all([startCamera(), startAudio()]);
  });
  leave.addEventListener('click', requestExit);
  compact.addEventListener('click', () => {
    if (pipPending || !current || disposed) return;
    if (pip) {
      // Native PiP has a browser-enforced minimum width. Move the *same* live
      // panel back to the page, without rejoining or touching any device track.
      returnToDesktop = { width: pip.innerWidth, height: pip.innerHeight };
      closeDesktop();
      setPanelWidth(MINI_WIDTH);
      win.focus();
      compact.focus({ preventScroll: true });
    } else if (returnToDesktop) {
      const size = returnToDesktop;
      returnToDesktop = null;
      setPanelWidth(PANEL_WIDTH);
      void openDesktop(size); // Keep requestWindow inside this trusted click.
    } else {
      setPanelWidth(panelWidth < PANEL_WIDTH ? PANEL_WIDTH : MINI_WIDTH);
    }
  });
  function bindResizeGrip(handle: HTMLElement) {
    const reverse = handle === startGrip;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || pip || sizing || exitLessonId) return;
      const bounds = root.getBoundingClientRect();
      if (!reverse) place(bounds);
      sizing = { id: event.pointerId, x: event.clientX, y: event.clientY, bounds };
      handle.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (sizing?.id !== event.pointerId || pip) return;
      const { bounds, x, y } = sizing;
      const dx = event.clientX - x;
      const dy = (event.clientY - y) * bounds.width / bounds.height;
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      setPanelWidth(bounds.width + (reverse ? -delta : delta), reverse ? bounds : undefined);
    });
    const endSize = () => { sizing = null; };
    handle.addEventListener('pointerup', endSize);
    handle.addEventListener('pointercancel', endSize);
    handle.addEventListener('lostpointercapture', endSize);
  }
  bindResizeGrip(grip);
  bindResizeGrip(startGrip);
  grip.addEventListener('keydown', (event) => {
    if (pip || !/^Arrow(?:Left|Right|Up|Down)$/.test(event.key)) return;
    event.preventDefault();
    setPanelWidth(panelWidth + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 10 : -10));
  });
  header.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pip) return;
    const bounds = root.getBoundingClientRect(); drag = { x: event.clientX, y: event.clientY, left: bounds.left, top: bounds.top, pointerId: event.pointerId };
    header.setPointerCapture?.(event.pointerId); event.preventDefault();
  });
  header.addEventListener('pointermove', (event) => {
    if (drag && event.pointerId === drag.pointerId) place({ x: drag.left + event.clientX - drag.x, y: drag.top + event.clientY - drag.y });
  });
  const drop = () => { drag = null; };
  header.addEventListener('pointerup', drop); header.addEventListener('pointercancel', drop);
  header.addEventListener('keydown', (event) => {
    if (!event.altKey || !/^Arrow(?:Left|Right|Up|Down)$/.test(event.key) || pip) return;
    const bounds = root.getBoundingClientRect(); event.preventDefault();
    place({ x: bounds.left + (event.key === 'ArrowRight' ? 20 : event.key === 'ArrowLeft' ? -20 : 0),
      y: bounds.top + (event.key === 'ArrowDown' ? 20 : event.key === 'ArrowUp' ? -20 : 0) });
  });
  const resize = () => { if (position && !pip && !root.hidden) place(position); };
  win.addEventListener('resize', resize);
  // A peer joining, an error message or a beauty panel can change the height
  // without a viewport resize. Keep the controls inside the page in that case.
  const panelObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
  panelObserver?.observe(root);
  let observingDock = false;
  const dockObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    const host = root.ownerDocument.defaultView;
    if (!host || dockResizeFrame || screenView.dock.hidden) return;
    dockResizeHost = host;
    dockResizeFrame = host.requestAnimationFrame(() => {
      dockResizeFrame = 0; dockResizeHost = null; screenLayout();
      if (position && !pip && !screenView.dock.hidden) place(position);
    });
  });
  function captureFrame() {
    const tick = win.performance.now();
    if (captureTimerWindow.document.hidden && tick - lastCameraTick < VIDEO_INTERVAL - 3) return;
    lastCameraTick = tick;
    renewCameraWindow();
    if (!current || disposed || !cameraStream || localVideo.readyState < 2) return;
    if (provider === 'trtc') {
      if (!rtc && !direct) return;
      const raw = cameraStream.getVideoTracks()[0];
      // WebKit can throttle a background canvas. Keep the live camera track
      // available when the window containing its beauty preview is hidden.
      const frame = captureTimerWindow.document.hidden ? localVideo : localCameraFrame(VIDEO_WIDTH);
      if (frame === localPreview && localPreview.captureStream) {
        if (!triedBeautyCapture) {
          triedBeautyCapture = true;
          try { beautyTrack = localPreview.captureStream(VIDEO_FPS).getVideoTracks()[0] || null; } catch { /* Use the camera directly. */ }
        }
        publishCamera(beautyTrack || raw);
      } else publishCamera(raw);
      return;
    }
    if (provider !== 'legacy') return;
    const canSend = connected && (!negotiatedFlow || peerOnline) && options.canSendCamera?.() !== false;
    const useNative = peerWantsNativeCamera && nativeCamera.canEncode();
    const mode = canSend && negotiatedFlow ? cameraFlow.nextPicture(useNative) : undefined;
    // Keep a sharp local preview, including a resized PiP. Rendering beauty at
    // 540p for a 360p encoder or a small preview wastes over half the shaded pixels.
    const previewWidth = localTile.clientWidth * (captureTimerWindow.devicePixelRatio || 1);
    const previewTier = previewWidth > 640 ? VIDEO_WIDTH : 640;
    const encodedWidth = canSend && !useNative ? VIDEO_WIDTH : 640;
    const frame = localCameraFrame(Math.max(previewTier, encodedWidth));
    if (!canSend || mode === null) return;
    if (mode && useNative) {
      // The two small face tiles share the ordered link with speech. Bigger
      // periodic keyframes can block both directions even at a low average bitrate.
      const width = Math.min(640, mode.profile.width);
      const height = Math.min(360, mode.profile.height);
      const fps = width <= 320 ? 16 : CAMERA_TARGET_FPS;
      // Leave room on the shared upload for speech and control messages.
      const bitrate = Math.min(205000, Math.max(80000, width * height * fps * .035));
      if (nativeCamera.encode(frame, width, height, fps, Math.round(bitrate), mode.ticket)) return;
    }
    const now = Date.now();
    // A JPEG thumbnail can otherwise fill more than a second of a 768 kbps
    // connection before the first delayed acknowledgement reaches the learner.
    const sharingDetail = !!screen?.isSendingDetail();
    const cameraRate = sharingDetail ? 42000 : VIDEO_BYTES_PER_SECOND;
    captureBudget = Math.min(sharingDetail ? 12000 : VIDEO_FRAME_TARGET * 2,
      captureBudget + Math.max(0, now - captureBudgetAt) * cameraRate / 1000);
    captureBudgetAt = now;
    const limit = Math.min(sharingDetail ? 8500 : VIDEO_FRAME_TARGET, mode?.profile.bytes ?? VIDEO_FRAME_TARGET, Math.floor(captureBudget) - 256);
    if (limit < 2048) return;
    try {
      let data = '';
      let quality = jpegQuality;
      const profileWidth = Math.min(VIDEO_WIDTH, mode?.profile.width ?? VIDEO_WIDTH);
      const probe = profileWidth !== lastProfileWidth || now >= nextResolutionProbe;
      const maxWidth = probe ? profileWidth : lastEncodedWidth;
      // Hair, foliage and other fine textures can exceed the low-link budget
      // even at minimum JPEG quality. Send a smaller fresh image in that case.
      const sizes = [[VIDEO_WIDTH, VIDEO_HEIGHT], [640, 360], [480, 270], [320, 180], [240, 135], [160, 90], [96, 54], [64, 36]];
      for (const [width, height] of sizes) {
        if (width > maxWidth) continue;
        if (captureCanvas.width !== width) captureCanvas.width = width;
        if (captureCanvas.height !== height) captureCanvas.height = height;
        captureContext ||= captureCanvas.getContext('2d'); if (!captureContext) return;
        captureContext.drawImage(frame, 0, 0, width, height);
        for (let attempt = 0; attempt < 4; attempt++) {
          data = captureCanvas.toDataURL('image/jpeg', quality);
          if (data.length <= limit) break;
          quality = Math.max(.18, quality * .7);
        }
        if (data.length <= limit) break;
        quality = .4;
      }
      if (data.length > limit || data.length > MAX_VIDEO_LENGTH) return;
      const seq = sequence++;
      if (options.send({ type: 'video', lessonId: current._id, seq, data, ...(mode && { ticket: mode.ticket }) })) {
        lastEncodedWidth = captureCanvas.width; lastProfileWidth = profileWidth;
        if (probe) nextResolutionProbe = now + 1000;
        if (mode) cameraFlow.sent(seq, data.length + 256);
        captureBudget -= data.length + 256;
        jpegQuality = Math.min(.72, quality + .02);
      }
    } catch { /* Drop an undecoded or oversize frame, never queue stale video. */ }
  }
  function advanceBackgroundMedia() {
    // Network and audio events still arrive when the browser throttles a hidden tab's timers.
    if (current && connected && captureTimerWindow.document.hidden) {
      captureFrame();
      screen?.capture();
    }
  }
  function startCaptureClock(host: Window) {
    resetHiddenStats();
    stopCaptureClocks();
    captureTimerWindow = host;
    if (!disposed) {
      // Background tabs can throttle their timers while the desktop window stays visible.
      if (host !== win && options.countdown) desktopClock = host.setInterval(options.countdown.tick, 1000);
      captureTimer = host.setInterval(captureFrame, provider === 'trtc' && config.uid !== current?.teacherUid ? 1000 : VIDEO_INTERVAL);
      if (provider === 'trtc') {
        // The SDK drives expanded video. This clock maintains controls and samples docked previews.
        screenTimer = host.setInterval(() => screen?.capture(), 500);
        return;
      }
      // Camera and desktop share the socket. Start the screen clock half a frame later
      // so healthy simultaneous streams do not repeatedly see the camera's queued bytes.
      const sampleScreen = () => {
        if (screen?.capture()) screenRetry = host.setTimeout(() => screen?.capture(), 8);
      };
      screenTimer = host.setInterval(() => {
        host.clearInterval(screenTimer);
        screenTimer = host.setInterval(sampleScreen, SCREEN_INTERVAL);
        sampleScreen();
      }, SCREEN_INTERVAL / 2);
    }
  }
  function stopCaptureClocks() {
    try {
      captureTimerWindow.clearInterval(desktopClock); desktopClock = 0;
      captureTimerWindow.clearTimeout(screenRetry);
      captureTimerWindow.clearInterval(captureTimer); captureTimerWindow.clearInterval(screenTimer);
    } catch { /* Its desktop window may already be gone. */ }
  }
  startCaptureClock(win);
  function markDecodedCamera() {
    if (!remotePending) return;
    remotePending = false;
    if (current && connected && remoteAt && Date.now() - remoteAt <= STALE_VIDEO_MS && cameraFlow.fresh(decodingTicket)) {
      if (nativeCanvas) { nativeCanvas.remove(); nativeCanvas = null; remoteVideo.hidden = false; }
      recordCameraFrame(); cameraFlow.displayed(decodingTicket);
      if (!remoteReady) { remoteReady = true; render(); }
    } else if (remoteReady) { remoteReady = false; render(); }
  }
  function showNewestVideo() {
    if (!newestVideo) return;
    if (remotePending && remoteVideo.complete && remoteVideo.naturalWidth) markDecodedCamera();
    if (remotePending) return;
    const next = newestVideo; newestVideo = null;
    if (!cameraFlow.fresh(next.ticket)) return;
    remotePending = true; decodingTicket = next.ticket;
    remoteAt = Date.now();
    if (remoteVideo.getAttribute('src') === next.data && remoteVideo.complete && remoteVideo.naturalWidth) markDecodedCamera();
    else remoteVideo.src = next.data;
  }
  const staleTimer = win.setInterval(() => {
    if (screenRoutesEnabled && current && connected) screenRoutes.tick();
    // Track mute/end and peer departure may arrive while the SDK is preparing the replacement.
    if (direct && avTransport === 'trtc' && cloudPrimaryReady) finishCloudHandoff();
    if ((teacherDesktop.track || stopRetries) && Date.now() - lastShareSignal >= 4000) announceTeacherScreen();
    if (remoteAt && Date.now() - remoteAt > STALE_VIDEO_MS) {
      remoteReady = false; remoteVideo.removeAttribute('src'); remoteVideo.hidden = true; remotePlaceholder.hidden = false;
      remotePlaceholder.textContent = peerOnline ? '暂时没有收到新画面，正在等待…' : '等待对方加入'; remoteAt = 0; remotePending = false;
      render(); showNewestVideo();
    }
  }, 300);
  remoteVideo.addEventListener('load', () => {
    markDecodedCamera(); showNewestVideo();
  });
  remoteVideo.addEventListener('error', () => { remoteReady = false; remotePending = false; render(); showNewestVideo(); });

  return {
    configureTransport,
    diagnosticEndpoint() { return endpointMessage(endpointSample(), Date.now()); },
    takeDirectQuality() {
      const report = pendingQuality; pendingQuality = undefined;
      if (!report || !connected || !diagnosticsEnabled || avTransport !== 'direct' || report.targetStreamId !== authoritativePeer) return undefined;
      if (report.context && Date.now() - report.context.at > 10000) return undefined;
      return { targetStreamId: report.targetStreamId, evidence: report.evidence, ...incidentMessage(report.context) };
    },
    usage() {
      if (!current || !connected || provider === 'pending') return undefined;
      return { directAv: direct?.activeMedia?.() || false,
        ...(screenRoutesEnabled && screenRoutes.ready('teacher') && { directTeacherScreen: true }),
        ...(screenRoutesEnabled && !screenRoutes.wantsPreview('student') && screenRoutes.ready('student') && { directStudentScreen: true }),
        ...(rtc?.usage?.() || { trtcJoined: false, trtcAv: false, trtcScreen: false, trtcCameraPixels: 0, trtcScreenPixels: 0 }) };
    },
    takeDisplayStats() { return provider === 'legacy' && visibleCamera() && peerOnline ? displayStats.sample(win.performance.now()) : undefined; },
    async start(lesson: LessonMediaRoom, reservation?: LessonDesktopReservation) {
      if (disposed) return;
      stop(reservation, true); current = lesson;
      if (provider === 'legacy') useReservedOutput(true);
      const attempt = generation;
      screen?.start(lesson);
      const preferences = devicePreferences(lesson);
      cameraWanted = preferences?.cameraWanted ?? true; muted = preferences?.muted ?? false;
      cameraFailure = ''; audioFailure = ''; desktopFailure = ''; root.hidden = false;
      const isTeacher = config.uid === lesson.teacherUid;
      noiseWanted = isTeacher && (preferences?.noise ?? true); noiseError = false;
      if (isTeacher) loadBeautyPreferences();
      localName.textContent = `${isTeacher ? lesson.teacherName : lesson.studentName} · ${isTeacher ? '老师' : '学员'}`;
      remoteName.textContent = `${isTeacher ? lesson.studentName : lesson.teacherName} · ${isTeacher ? '学员' : '老师'}`;
      localTile.dataset.lessonParticipant = isTeacher ? 'teacher' : 'student';
      tileControls.classList.toggle('is-teacher', isTeacher);
      remoteTile.dataset.lessonParticipant = isTeacher ? 'student' : 'teacher';
      grid.replaceChildren(...(isTeacher ? [localTile, beautyControls, remoteTile, screenView.dock] : [remoteTile, beautyControls, localTile]));
      captureBudget = VIDEO_FRAME_TARGET * 2; captureBudgetAt = Date.now(); jpegQuality = .72;
      lastEncodedWidth = 0; lastProfileWidth = 0; nextResolutionProbe = 0;
      leave.textContent = config.uid === lesson.teacherUid ? '结束上课' : '离开课堂'; render();
      if (reservation) void adoptDesktop(reservation); else void openDesktop();
      await Promise.all([startAudio(attempt), startCamera(attempt)]);
    },
    receive(message: any) {
      if (disposed || !current) return;
      if (message.type === 'av-transport' && message.lessonId === current._id && message.avTransport === 'trtc' && provider === 'trtc') {
        switchToCloud(); return;
      }
      if (message.type === 'peer') {
        peerOnline = !!message.online;
        const nextPeer = peerOnline ? message.streamId || authoritativePeer : '';
        const replaced = !peerOnline || nextPeer !== authoritativePeer;
        authoritativePeer = nextPeer;
        screenRoutes.peer(nextPeer, message.screenDirect, screenPreviewEnabled && message.screenPreviewDirect);
        if (typeof message.teacherScreen === 'boolean') supportsTeacherScreen = provider === 'trtc' && message.teacherScreen;
        if (replaced) {
          clearDirectReport();
          teacherShareVersion = 0; cloudScreenAvailable = false; teacherDesktop.receive(false);
        }
        if (typeof message.cameraFlow === 'boolean') negotiatedFlow = message.cameraFlow;
        if (typeof message.cameraVp8 === 'boolean') supportsNativeCamera = message.cameraVp8;
        screen?.setPeerOnline(peerOnline, message.streamId, message.screenFlow, message.screenModes, message.screenTiles, message.screenVp8, message.screenSharp, message.screenSnapshots, message.screenMarks);
        if (provider !== 'trtc' && replaced) clearRemote();
        if (teacherDesktop.track || stopRetries) syncTeacherDesktop();
        if (avTransport === 'direct') { direct?.setPeer(authoritativePeer || null); if (fallbackReason) requestCloud(); }
        render(); return;
      }
      if (message.type === 'screen-transport' && connected && current._id === message.lessonId) { screenRoutes.receive(message); return; }
      const peerUid = config.uid === current.teacherUid ? current.studentUid : current.teacherUid;
      if (!connected || message.lessonId !== current._id || message.uid !== peerUid) return;
      if (message.type === 'teacher-screen' && supportsTeacherScreen && config.uid === current.studentUid && peerOnline
        && message.streamId === authoritativePeer && Number.isSafeInteger(message.version) && message.version > teacherShareVersion
        && typeof message.sharing === 'boolean') {
        teacherShareVersion = message.version;
        screenRoutes.teacherNotice('teacher', message.sharing, message.screenId);
        teacherDesktop.receive(message.sharing);
        if (message.sharing && teacherDesktop.receiving) screenRoutes.start('teacher', null);
        return;
      }
      if (message.type === 'screen-signal') { screenRoutes.receive(message); return; }
      if (message.type === 'screen-view' && current.studentUid === config.uid && message.streamId === authoritativePeer) {
        screenRoutes.teacherNotice('student', !!message.watching, message.screenId, message.mode === 'preview' ? 'preview' : 'detail');
      }
      if (message.type === 'av-signal' && avTransport === 'direct' && message.streamId === authoritativePeer
        && message.targetStreamId === directLease) { direct?.receive(message); return; }
      if (['screen', 'screen-snapshot', 'screen-state', 'screen-view', 'screen-window', 'screen-mark'].includes(message.type)) { screen?.receive(message); return; }
      if (provider !== 'legacy') return;
      if (authoritativePeer && message.streamId !== authoritativePeer) return;
      if (negotiatedFlow && !peerOnline) return;
      if (message.type === 'camera-window') {
        if (negotiatedFlow) {
          peerWantsNativeCamera = supportsNativeCamera && message.codec === 'vp8';
          if (peerWantsNativeCamera && message.key === true) {
            // A request already in flight when we sent a new key should not
            // trigger another large key. A peer past that key with a gap needs
            // a replacement promptly, even on a recently recovered link.
            nativeCamera.requestKey(lastCameraKeySequence >= 0 && message.seen > lastCameraKeySequence);
          }
          cameraFlow.acceptWindow(message.seq, message.level, message.seen); renewCameraWindow(); advanceBackgroundMedia(); }
        return;
      }
      if (message.type === 'video') {
        if (message.codec === 'vp8') {
          if (!supportsNativeCamera || !Number.isSafeInteger(message.seq) || message.seq <= remoteSequence
            || !Number.isSafeInteger(message.ticket)) return;
          cameraFlow.arrived(message.seq, message.ticket);
          // A late delta may still be the exact dependency of the next fresh
          // frame. Decode short-lived references without displaying late images.
          if (nativeCamera.decode(message, message.ticket, ticket => cameraFlow.fresh(ticket),
            ticket => cameraFlow.fresh(ticket, 1700))) remoteSequence = message.seq;
          else if (nativeCamera.needsKey()) renewCameraWindow();
          return;
        }
        if (typeof message.data !== 'string' || message.data.length > MAX_VIDEO_LENGTH
          || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(message.data)
          || !Number.isSafeInteger(message.seq) || message.seq < 0) return;
        if (typeof message.streamId === 'string' && message.streamId !== remoteVideoStream) {
          remoteVideoStream = message.streamId; remoteSequence = -1;
        }
        cameraFlow.arrived(message.seq, message.ticket);
        if (message.seq <= remoteSequence || !cameraFlow.fresh(message.ticket)) return;
        remoteSequence = message.seq; newestVideo = { data: message.data, ticket: message.ticket }; showNewestVideo();
      } else if (message.type === 'audio') {
        if (!Number.isSafeInteger(message.seq) || message.seq < 0) return;
        if (typeof message.streamId === 'string' && message.streamId !== remoteAudioStream) {
          remoteAudioStream = message.streamId; remoteAudioSequence = -1; audio.resetReceive();
        }
        if (message.seq <= remoteAudioSequence) return;
        remoteAudioSequence = message.seq;
        if (!separateCallActive && cameraFlow.acceptSpeech(message.ticket)) {
          const firstSpeech = !legacyHasSpeech;
          legacyHasSpeech = true;
          if (audio.receive(message.seq, message.data)) {
            if (legacyAudioBlocked) { legacyAudioBlocked = false; showPlaybackRetry(); }
          } else if (firstSpeech) void restoreOutput();
        }
        advanceBackgroundMedia();
      }
    },
    setConnected(value: boolean) {
      if (disposed) return;
      const wasConnected = connected;
      connected = value && !!current;
      if (!connected && wasConnected) {
        screenRoutes.reset();
        if (rtc && supportsTeacherScreen) bindTeacherDesktop(rtc);
      }
      screen?.setConnected(connected);
      if (provider === 'trtc') {
        win.clearTimeout(rtcGrace);
        if (connected) {
          if (!wasConnected) {
            checkDevices();
            if (pendingMicrophone) void startAudio();
          }
        } else if (rtc || direct) {
          // Brief signaling gaps leave the independent cloud media connection intact.
          // A longer gap requires fresh classroom authorization before publishing again.
          rtcGrace = win.setTimeout(() => { if (!connected) { closeDirect(); closeCloud(); render(); } }, 20000);
        }
        render(); return;
      }
      // Renewing a transport lease does not end the accepted classroom or
      // discard devices that the user has already permitted for this class.
      if (!connected) { peerOnline = false; authoritativePeer = ''; negotiatedFlow = false; supportsNativeCamera = false; audio.setTransmitting(false); clearRemote(); }
      else {
        if (!wasConnected) checkDevices();
        if (!wasConnected && (audio.ready || pendingMicrophone)) void startAudio();
        else if (!audioResuming) audio.setTransmitting(audio.ready && !separateCallActive);
      }
      render();
    },
    prepareDesktop, preparePlayback, discardPreparedPlayback,
    cancelDesktop,
    openDesktop,
    stop,
    dispose() {
      if (disposed) return;
      stop(); disposed = true;
      win.removeEventListener('onebyone:voice-audio-change', syncCallAudio);
      doc.removeEventListener('visibilitychange', resetHiddenStats);
      doc.removeEventListener('visibilitychange', checkDevices);
      win.removeEventListener('pageshow', checkDevices); win.removeEventListener('focus', checkDevices);
      win.navigator.mediaDevices?.removeEventListener?.('devicechange', checkDevices);
      pageConsent.dispose(); desktopConsent?.dispose(); screen?.dispose();
      panelObserver?.disconnect();
      dockObserver?.disconnect();
      teacherDesktop.dispose();
      screenView.dispose();
      nativeCamera.dispose();
      stopCaptureClocks();
      win.clearInterval(staleTimer);
      win.removeEventListener('resize', resize); root.remove(); directAudio.remove(); pageOutputRetry.remove(); mediaStyle.remove();
    },
  };
}
