import { attachTemporaryDrawing } from '../live_share/drawing';
import type { LessonScreenMark } from './screen_drawing';
import { createScreenAnchors, screenProjection } from './screen_projection';

/** Ink lives on the learner's actual page. Only the authorized capture is sampled, locally,
 * to find the page inside the shared monitor. Never display that capture inside itself. */
export function showLessonScreenMarks(stream: MediaStream, source: HTMLVideoElement, first: LessonScreenMark, onEmpty: () => void) {
  const { width, height } = first;
  const doc = source.ownerDocument;
  const win = doc.defaultView!;
  const host = doc.createElement('div');
  host.dataset.lessonStudentMarks = ''; host.dataset.liveSharePrivate = ''; host.dataset.lessonUi = '';
  host.setAttribute('aria-hidden', 'true'); host.inert = true;
  host.style.cssText = 'all:initial;display:block;position:fixed;inset:0;width:auto;height:auto;max-width:none;max-height:none;' +
    'margin:0;padding:0;border:0;overflow:hidden;background:transparent;pointer-events:none;z-index:2147483646';
  (doc.fullscreenElement || doc.body).append(host);
  // A lesson can be taking place inside a modal or fullscreen exercise.
  if (host.showPopover) {
    host.setAttribute('popover', 'manual');
    try { host.showPopover(); } catch { host.removeAttribute('popover'); }
  }
  const anchors = createScreenAnchors(host);
  const surface = doc.createElement('div'); surface.dataset.lessonInkProjection = '';
  surface.style.cssText = 'all:initial;display:block;position:absolute;top:0;left:0;transform-origin:0 0;pointer-events:none;' +
    'width:' + width + 'px;height:' + height + 'px;visibility:hidden';
  host.append(surface);
  const ink = attachTemporaryDrawing({ container: surface, teacher: false, imageSurface: true, pageId: 'lesson-student-desktop' });
  const track = stream.getVideoTracks()[0];
  const ownsVideo = source.srcObject !== stream;
  const video = ownsVideo ? doc.createElement('video') : source;
  const probe = doc.createElement('canvas'); probe.width = width; probe.height = height;
  const context = probe.getContext('2d', { willReadFrequently: true });
  const pending: LessonScreenMark[] = [];
  const startingGeometry = geometry();
  let disposed = false;
  let calibrated = false;
  let timer = 0;
  let checks = 0;

  function geometry() {
    const view = win.visualViewport;
    return [win.screenX, win.screenY, win.outerWidth, win.outerHeight, win.innerWidth, win.innerHeight,
      win.devicePixelRatio, view?.offsetLeft, view?.offsetTop, view?.scale, view?.width, view?.height].join('/');
  }
  function releaseProbe() {
    for (const { bar } of anchors) bar.remove();
    probe.width = 0; probe.height = 0;
    if (ownsVideo && video.srcObject) { video.pause(); video.srcObject = null; }
  }
  function end() {
    if (disposed) return;
    dispose(); onEmpty();
  }
  function checkGeometry() {
    if (doc.hidden || !host.isConnected || geometry() !== startingGeometry) end();
  }
  function calibrate() {
    if (disposed) return;
    checkGeometry();
    if (disposed) return;
    if (!context || !track || track.readyState === 'ended') { end(); return; }
    if (video.readyState >= 2 && video.videoWidth && video.videoHeight && Math.abs(video.videoWidth / video.videoHeight / (width / height) - 1) < .02) {
      try {
        context.drawImage(video, 0, 0, width, height);
        const transform = screenProjection(context.getImageData(0, 0, width, height), host, anchors);
        if (transform) {
          calibrated = true;
          surface.style.transform = 'matrix(' + [transform.scaleX, 0, 0, transform.scaleY, transform.x, transform.y].join(',') + ')';
          surface.style.visibility = 'visible';
          releaseProbe();
          for (const mark of pending.splice(0)) ink.receive(mark.packet, 'teacher');
          // Moving a desktop window between monitors need not dispatch a resize.
          // After registration we only compare geometry, without reading more frames.
          timer = win.setInterval(checkGeometry, 180);
          return;
        }
      } catch { end(); return; }
    }
    if (++checks >= 12) { end(); return; }
    timer = win.setTimeout(calibrate, 90);
  }
  const observer = new win.MutationObserver(() => {
    if (!disposed && !surface.querySelector('[data-share-drawing-stroke]')) end();
  });
  observer.observe(surface, { childList: true, subtree: true });
  if (ownsVideo) {
    video.muted = true; video.playsInline = true; video.srcObject = stream;
    void video.play().catch(() => {});
  }
  function onScroll(event: Event) {
    if (!(event.target instanceof win.Node) || !host.contains(event.target)) end();
  }
  win.addEventListener('blur', end); doc.addEventListener('visibilitychange', end);
  doc.addEventListener('fullscreenchange', end); doc.addEventListener('scroll', onScroll, true);
  track?.addEventListener('ended', end);
  timer = win.setTimeout(calibrate, 0);
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (calibrated) win.clearInterval(timer); else win.clearTimeout(timer);
    observer.disconnect(); win.removeEventListener('blur', end); doc.removeEventListener('visibilitychange', end);
    doc.removeEventListener('fullscreenchange', end); doc.removeEventListener('scroll', onScroll, true);
    track?.removeEventListener('ended', end);
    pending.length = 0; releaseProbe(); ink.dispose(); host.remove();
  }
  return {
    receive(mark: LessonScreenMark) {
      if (disposed || mark.width !== width || mark.height !== height) return;
      checkGeometry();
      if (disposed) return;
      if (calibrated) ink.receive(mark.packet, 'teacher');
      else if (pending.length < 160) pending.push(mark);
    },
    dispose,
  };
}
