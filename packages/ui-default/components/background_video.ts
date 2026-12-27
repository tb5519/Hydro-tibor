import { rememberBackgroundVideoReady } from '../utils/background-video-warmup';
import { createSeamlessVideoLoop } from '../utils/seamless-video-loop';
import { bindProfileWebp } from './profile_webp';

const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_BADGE_WEBP_BYTES = 100 * 1024 * 1024;
const POSTER_MAX_EDGE = 1920;
const bindings = new WeakMap<Element, { dispose: () => void }>();

type MediaWindow = Window & typeof globalThis;
export interface BackgroundBinding { dispose: () => void }
export interface BackgroundUploadServices {
  capture?: typeof captureBackgroundPoster;
  navigate?: (url: string) => void;
}

function httpUrl(value: string, win: Window, sameOrigin = false) {
  try {
    const url = new URL(value, win.location.href);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || (sameOrigin && url.origin !== win.location.origin)) return null;
    return url.href;
  } catch { return null; }
}

/** Adopt the parser-loaded video without restarting its download or decoded frames. */
export function bindLoopBackground(root: HTMLElement, win = root.ownerDocument.defaultView as MediaWindow): BackgroundBinding {
  const source = httpUrl(root.dataset.backgroundVideoSrc || '', win);
  if (!root.dataset.backgroundVideoSrc || !source) return { dispose() {} };
  const doc = root.ownerDocument;
  let video = root.querySelector<HTMLVideoElement>('video.loop-background__video') || doc.createElement('video');
  const initialVideo = video;
  video.classList.add('loop-background__video');
  video.setAttribute('data-loop-current', 'true');
  video.muted = true;
  video.defaultMuted = true;
  video.loop = true;
  video.playsInline = true;
  video.controls = false;
  video.preload = 'auto';
  video.tabIndex = -1;
  video.setAttribute('aria-hidden', 'true');
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('disablepictureinpicture', '');
  video.setAttribute('disableremoteplayback', '');
  if (video.parentElement !== root) root.append(video);
  const motion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const desktopOnly = root.hasAttribute('data-home-desktop-media') || !!root.closest('.ui-v2-home__hero');
  const narrow = desktopOnly ? win.matchMedia?.('(max-width: 767px)') : null;
  const desktopPoster = video.dataset.desktopPoster || video.getAttribute('poster') || '';
  const bounds = root.getBoundingClientRect();
  let visible = !win.IntersectionObserver || (bounds.bottom > 0 && bounds.top < win.innerHeight + 100);
  let disposed = false;
  let failed = false;
  let loaded = !!video.getAttribute('src') && httpUrl(video.getAttribute('src'), win) === source;
  let starting = false;
  let frameCallback = 0;
  let animationFrame = 0;
  let frameVideo: HTMLVideoElement | null = null;
  let viewportSuspended = false;
  const active = () => !disposed && !failed && visible && doc.visibilityState !== 'hidden' && !motion?.matches && !narrow?.matches;
  const cancelReveal = () => {
    if (frameCallback && frameVideo?.cancelVideoFrameCallback) frameVideo.cancelVideoFrameCallback(frameCallback);
    if (animationFrame) win.cancelAnimationFrame(animationFrame);
    frameCallback = 0;
    animationFrame = 0;
    frameVideo = null;
  };
  const hide = () => { cancelReveal(); root.classList.remove('is-video-playing', 'is-video-restoring'); };
  const show = (target: HTMLVideoElement) => {
    if (target === video && active() && !target.paused && target.readyState >= 2) {
      root.classList.remove('is-video-restoring');
      root.classList.add('is-video-playing');
      root.closest('.ui-v2-home__hero')?.classList.add('ui-v2-home__hero--poster-ready');
      rememberBackgroundVideoReady(source, win);
    }
  };
  const reveal = () => {
    cancelReveal();
    const target = video;
    // SSR may have already rendered a frame before the application loaded.
    if (root.classList.contains('is-video-playing') || target.dataset.backgroundFrameReady === 'true'
      || (target.readyState >= 2 && target.getVideoPlaybackQuality?.().totalVideoFrames > 0)) {
      show(target);
      return;
    }
    frameVideo = target;
    if (target.requestVideoFrameCallback) frameCallback = target.requestVideoFrameCallback(() => show(target));
    else animationFrame = win.requestAnimationFrame(() => { animationFrame = win.requestAnimationFrame(() => show(target)); });
  };
  const createLoop = () => createSeamlessVideoLoop(video, win, {
    isActive: active,
    onSwitch(next) {
      cancelReveal();
      detach(video);
      video = next;
      attach(video);
      // The loop controller only switches after a real decoded frame.
      video.dataset.backgroundFrameReady = 'true';
      show(video);
    },
  });
  let loop = createLoop();
  const update = () => {
    if (narrow?.matches) {
      if (!viewportSuspended) {
        viewportSuspended = true;
        loop.dispose();
        // Cancel both decoders so a hidden homepage cannot keep downloading on
        // phones. Badge/profile players never enter this homepage-only branch.
        for (const target of root.querySelectorAll<HTMLVideoElement>('video.loop-background__video')) {
          target.pause();
          target.removeAttribute('poster');
          target.removeAttribute('autoplay');
          target.preload = 'none';
          if (target.getAttribute('src')) { target.removeAttribute('src'); target.load(); }
          if (target !== video) target.remove();
        }
        loaded = false;
        starting = false;
      }
      hide();
      return;
    }
    if (viewportSuspended) {
      viewportSuspended = false;
      if (video.parentElement !== root) root.append(video);
      video.preload = 'auto';
      if (desktopPoster) video.poster = desktopPoster;
      loop = createLoop();
    }
    if (!active()) {
      loop.pause();
      video.pause();
      cancelReveal();
      if (motion?.matches) hide();
      return;
    }
    if (!loaded) {
      loaded = true;
      video.src = source;
      video.load();
    }
    loop.resume();
    if (video.readyState < 2 || starting) return;
    if (!video.paused) { reveal(); return; }
    starting = true;
    const target = video;
    try {
      Promise.resolve(target.play()).then(() => {
        if (!disposed && target === video && !target.paused) reveal();
      }).catch(() => { if (target === video) hide(); }).finally(() => { starting = false; });
    } catch {
      starting = false;
      hide();
    }
  };
  const onReady = () => update();
  const onError = () => { failed = true; loop.pause(); video.pause(); hide(); };
  function attach(target: HTMLVideoElement) {
    target.addEventListener('loadeddata', onReady);
    target.addEventListener('canplay', onReady);
    target.addEventListener('playing', reveal);
    target.addEventListener('error', onError);
  }
  function detach(target: HTMLVideoElement) {
    target.removeEventListener('loadeddata', onReady);
    target.removeEventListener('canplay', onReady);
    target.removeEventListener('playing', reveal);
    target.removeEventListener('error', onError);
  }
  attach(video);
  // Retire the tiny first-paint bootstrap after the complete player has adopted it.
  video.dispatchEvent(new win.Event('hydro-background-managed'));
  doc.addEventListener('visibilitychange', update);
  doc.addEventListener('pointerdown', update, { passive: true });
  doc.addEventListener('keydown', update);
  win.addEventListener('pageshow', update);
  motion?.addEventListener?.('change', update);
  narrow?.addEventListener?.('change', update);
  const observer = win.IntersectionObserver && new win.IntersectionObserver((entries) => {
    const entry = entries.find((item) => item.target === root);
    if (entry) { visible = entry.isIntersecting; update(); }
  }, { rootMargin: '100px', threshold: 0 });
  observer?.observe(root);
  update();
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      doc.removeEventListener('visibilitychange', update);
      doc.removeEventListener('pointerdown', update);
      doc.removeEventListener('keydown', update);
      win.removeEventListener('pageshow', update);
      motion?.removeEventListener?.('change', update);
      narrow?.removeEventListener?.('change', update);
      detach(video);
      hide();
      loop.dispose();
      for (const target of new Set([initialVideo, video])) {
        target.pause();
        target.removeAttribute('src');
        target.load();
        target.remove();
      }
    },
  };
}

function validateBackgroundFile(file: File, allowWebP = false) {
  if (allowWebP && /\.webp$/i.test(file.name)) {
    if (!file.size || file.size > MAX_BADGE_WEBP_BYTES) throw new Error('请选择不超过 100 MB 的 WebP 图片。');
    return 'webp';
  }
  if (!file.size || file.size > MAX_VIDEO_BYTES) throw new Error('请选择不超过 40 MB 的视频。');
  const quickTimeMp4 = /\.mp4$/i.test(file.name) && file.type === 'video/quicktime';
  if (!/\.(mp4|webm)$/i.test(file.name) || (file.type && !['video/mp4', 'video/webm'].includes(file.type) && !quickTimeMp4)) {
    throw new Error(allowWebP ? '请选择 MP4、WebM 视频或 WebP 图片。' : '请选择 MP4 或 WebM 视频。');
  }
  return 'video';
}

/** Decode for validation only. Re-encoding a WebP on a canvas would lose its animation. */
async function checkWebP(file: File, win: MediaWindow, signal: AbortSignal) {
  const image = win.document.createElement('img');
  const source = win.URL.createObjectURL(file);
  let cleanUp: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error('无法读取这张 WebP 图片，请检查文件是否完整，或换一张图片。'));
      const loaded = () => { if (image.naturalWidth && image.naturalHeight) resolve(); else failed(); };
      const aborted = () => reject(new win.DOMException('已取消', 'AbortError'));
      const timer = win.setTimeout(() => reject(new Error('读取 WebP 图片超时，请重新选择图片。')), 30000);
      cleanUp = () => {
        win.clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
      };
      signal.addEventListener('abort', aborted, { once: true });
      image.onerror = failed;
      if (!image.decode) image.onload = loaded;
      image.src = source;
      if (image.decode) void image.decode().then(loaded, failed);
    });
  } finally {
    cleanUp?.();
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    win.URL.revokeObjectURL(source);
  }
}

/** Decode the uploaded file locally; neither the original video nor its frames leave the browser until upload. */
export async function captureBackgroundPoster(file: File, win: MediaWindow, signal?: AbortSignal): Promise<Blob> {
  validateBackgroundFile(file);
  if (signal?.aborted) throw new win.DOMException('已取消', 'AbortError');
  const video = win.document.createElement('video');
  const source = win.URL.createObjectURL(file);
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.style.cssText = 'position:fixed;width:1px;height:1px;left:-10000px;top:0;pointer-events:none;';
  video.setAttribute('aria-hidden', 'true');
  win.document.body.append(video);
  try {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        win.clearTimeout(timer);
        video.removeEventListener('loadeddata', loaded);
        video.removeEventListener('error', failed);
        signal?.removeEventListener('abort', aborted);
        if (error) reject(error); else resolve();
      };
      const loaded = () => {
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        finish();
      };
      const failed = () => finish(new Error('无法读取这个视频，请使用浏览器可播放的 MP4 或 WebM。'));
      const aborted = () => finish(new win.DOMException('已取消', 'AbortError'));
      const timer = win.setTimeout(() => finish(new Error('视频首帧读取超时，请重新选择视频。')), 30000);
      video.addEventListener('loadeddata', loaded);
      video.addEventListener('error', failed);
      signal?.addEventListener('abort', aborted, { once: true });
      video.src = source;
      video.load();
    });
    if (signal?.aborted) throw new win.DOMException('已取消', 'AbortError');
    const scale = Math.min(1, POSTER_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = win.document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前浏览器无法生成视频封面，请换一个浏览器重试。');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob?.size) throw new Error('视频封面生成失败，请重新选择视频。');
    return blob;
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    win.URL.revokeObjectURL(source);
  }
}

export function bindBackgroundVideoUpload(
  form: HTMLFormElement,
  win = form.ownerDocument.defaultView as MediaWindow,
  services: BackgroundUploadServices = {},
): BackgroundBinding {
  const input = form.querySelector<HTMLInputElement>('input[type="file"][name="file"]');
  if (!input) return { dispose() {} };
  const allowWebP = form.hasAttribute('data-allow-webp');
  let status = form.querySelector<HTMLElement>('[data-video-upload-status]');
  if (!status) {
    status = form.ownerDocument.createElement('p');
    status.dataset.videoUploadStatus = '';
    form.append(status);
  }
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  let request: AbortController | null = null;
  let disposed = false;
  const controls = [...form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('input, button, select')];
  const disabled = new Map(controls.map((control) => [control, control.disabled]));
  const watchedForm = form.dataset.backgroundVideoWatchForm
    ? form.ownerDocument.querySelector<HTMLFormElement>(form.dataset.backgroundVideoWatchForm) : null;
  const originalSelections = new Map([...watchedForm?.querySelectorAll('select') || []].map((select) => [select, [...select.options].map((option) => option.selected)]));
  const otherEditsPending = () => watchedForm && [...watchedForm.elements].some((element) => {
    if (element instanceof win.HTMLInputElement) {
      if (element.type === 'file') return !!element.files?.length;
      if (['checkbox', 'radio'].includes(element.type)) return element.checked !== element.defaultChecked;
      return !['hidden', 'submit', 'button'].includes(element.type) && element.value !== element.defaultValue;
    }
    if (element instanceof win.HTMLTextAreaElement) return element.value !== element.defaultValue;
    if (element instanceof win.HTMLSelectElement) return [...element.options].some((option, index) => option.selected !== originalSelections.get(element)?.[index]);
    return false;
  });
  const unlock = () => {
    for (const control of controls) control.disabled = disabled.get(control);
    form.removeAttribute('aria-busy');
  };
  const showStatus = (message: string, error = false) => {
    status.textContent = message;
    status.classList.toggle('is-error', error);
  };
  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (request || disposed) return;
    if (otherEditsPending()) {
      showStatus('上方徽章信息还有未保存的修改，请先保存，再上传背景。', true);
      return;
    }
    const file = input.files?.[0];
    if (!file) { showStatus(allowWebP ? '请先选择视频或 WebP 图片。' : '请先选择一个视频。', true); input.focus(); return; }
    let isWebP: boolean;
    try { isWebP = validateBackgroundFile(file, allowWebP) === 'webp'; } catch (error) { showStatus(error.message, true); return; }
    const webpUrl = isWebP && form.dataset.webpUploadUrl?.trim();
    const endpoint = httpUrl(webpUrl || form.action || win.location.href, win, true);
    if (!endpoint) { showStatus('上传地址无效，请刷新页面后重试。', true); return; }
    const media = isWebP ? 'WebP 图片' : '视频';
    const controller = new win.AbortController();
    request = controller;
    const data = new win.FormData(form);
    data.set('file', file);
    const submitter = event.submitter as HTMLButtonElement | null;
    if (submitter?.name) data.set(submitter.name, submitter.value);
    for (const control of controls) control.disabled = true;
    form.setAttribute('aria-busy', 'true');
    try {
      if (isWebP) {
        showStatus('正在检查 WebP 图片…');
        data.delete('poster');
        await checkWebP(file, win, controller.signal);
      } else {
        showStatus('正在读取视频首帧…');
        const poster = await (services.capture || captureBackgroundPoster)(file, win, controller.signal);
        data.set('poster', poster, 'video-poster.jpg');
      }
      if (disposed || controller.signal.aborted) return;
      showStatus(isWebP ? '正在上传 WebP 图片，请稍候…' : '正在上传视频与封面，请稍候…');
      const response = await win.fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: data,
      });
      if (disposed || controller.signal.aborted) return;
      const result = await response.json().catch(() => null);
      if (disposed || controller.signal.aborted) return;
      const redirect = typeof result?.url === 'string' ? httpUrl(result.url, win, true) : null;
      const error = result?.error;
      if (response.status === 401 || (redirect && /\/login\/?$/.test(new URL(redirect).pathname))) {
        throw new Error(`请先登录，再上传${media}。`);
      }
      if (error?.name === 'CsrfTokenError') throw new Error('页面验证失败，请刷新编辑页后重试。');
      if (error?.name === 'FileTooLargeError' || response.status === 413) throw new Error(`上传文件过大，请选择较小的${media}后重试。`);
      if (error?.name === 'ValidationError') {
        const detail = error.params?.[2];
        if (!detail && error.params?.[0] === 'backgroundVideo') throw new Error('背景刚刚被更新，请刷新页面后重试。');
        throw new Error(typeof detail === 'string' && detail ? detail : `${isWebP ? media : '视频或封面'}未通过校验，请检查文件后重试。`);
      }
      if (error?.name === 'PermissionError' || error?.name === 'PrivilegeError') throw new Error('当前账号没有修改此背景的权限。');
      if (response.status === 403) throw new Error('服务器拒绝了本次上传。请检查当前账号的管理权限。');
      if (!response.ok || error) throw new Error(`${media}上传失败，请稍后重试。`);
      if (result?.success !== true && result?.saved !== true) throw new Error(`未收到${media}保存成功的确认，请刷新页面核对。`);
      showStatus(`${media}已保存。`);
      (services.navigate || ((url) => win.location.assign(url)))(redirect || win.location.href);
    } catch (error) {
      if (!disposed && !controller.signal.aborted) showStatus(error.message || '上传失败，请重试。', true);
    } finally {
      if (request === controller) request = null;
      if (!disposed) unlock();
    }
  };
  form.addEventListener('submit', onSubmit);
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      request?.abort();
      request = null;
      form.removeEventListener('submit', onSubmit);
      unlock();
    },
  };
}

function matching(root: ParentNode, selector: string): Element[] {
  return [...((root as Node).nodeType === 1 && (root as Element).matches(selector) ? [root as Element] : []),
    ...root.querySelectorAll(selector)];
}

const mediaSelector = '[data-loop-background], [data-background-webp-src], form[data-background-video-upload]';

export function bindBackgroundMedia(root: ParentNode = document) {
  for (const node of matching(root, mediaSelector)) {
    if (bindings.has(node)) continue;
    if (node.matches('form')) bindings.set(node, bindBackgroundVideoUpload(node as HTMLFormElement));
    else if (node.hasAttribute('data-background-webp-src')) bindings.set(node, bindProfileWebp(node as HTMLElement));
    else bindings.set(node, bindLoopBackground(node as HTMLElement));
  }
}

export function disposeBackgroundMedia(root: ParentNode = document) {
  for (const node of matching(root, mediaSelector)) {
    bindings.get(node)?.dispose();
    bindings.delete(node);
  }
}
