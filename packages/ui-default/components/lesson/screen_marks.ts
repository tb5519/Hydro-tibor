import { attachTemporaryDrawing } from '../live_share/drawing';
import type { LessonScreenMark } from './screen_drawing';

/** A browser cannot place ink over another application's window. Keep pen and
 * pixels in the same capture coordinate space in a read-only local inset. */
export function showLessonScreenMarks(stream: MediaStream, source: HTMLVideoElement, first: LessonScreenMark, onEmpty: () => void) {
  const { width, height } = first;
  const snapshot = document.createElement('canvas');
  snapshot.width = width; snapshot.height = height;
  const video = source.srcObject === stream ? source : document.createElement('video');
  const ownsVideo = video !== source;
  let disposed = false;
  let ready = false;
  let sampling = false;
  let sampledAt = -Infinity;
  let timeout = 0;
  const pending: LessonScreenMark[] = [];
  const surfaces: Array<{ ink: ReturnType<typeof attachTemporaryDrawing>; image: HTMLCanvasElement; close(): void }> = [];

  function mount(doc: Document) {
    const win = doc.defaultView!;
    const panel = doc.createElement('aside');
    panel.dataset.lessonStudentMarks = ''; panel.dataset.liveSharePrivate = '';
    panel.setAttribute('aria-label', '老师的屏幕批注');
    panel.style.cssText = 'position:fixed;bottom:12px;left:12px;z-index:2147482400;pointer-events:none;overflow:hidden;border-radius:10px;background:#172436;color:white;box-shadow:0 4px 20px #09132066';
    const title = doc.createElement('div');
    title.textContent = '老师的屏幕批注';
    title.style.cssText = 'padding:4px 10px;font:600 12px/18px system-ui;color:#fff';
    const viewport = doc.createElement('div'); viewport.style.cssText = 'position:relative;overflow:hidden';
    const surface = doc.createElement('div');
    surface.style.cssText = `position:relative;transform-origin:top left;width:${width}px;height:${height}px;pointer-events:none`;
    const image = doc.createElement('canvas'); image.width = width; image.height = height;
    image.style.cssText = 'display:block;width:100%;height:100%';
    image.getContext('2d')?.drawImage(snapshot, 0, 0);
    surface.append(image); viewport.append(surface); panel.append(title, viewport);
    function layout() {
      const scale = Math.min(1, (win.innerWidth - 24) / width, (win.innerHeight * .46) / height, 620 / width);
      viewport.style.width = width * scale + 'px'; viewport.style.height = height * scale + 'px';
      surface.style.transform = 'scale(' + scale + ')';
    }
    layout(); win.addEventListener('resize', layout);
    doc.body.append(panel);
    const ink = attachTemporaryDrawing({ container: surface, teacher: false, imageSurface: true, pageId: 'lesson-student-desktop' });
    const observer = new win.MutationObserver(() => {
      if (!disposed && doc === document && !surface.querySelector('[data-share-drawing-stroke]')) onEmpty();
    });
    observer.observe(surface, { childList: true, subtree: true });
    surfaces.push({ ink, image, close() { observer.disconnect(); ink.dispose(); win.removeEventListener('resize', layout); panel.remove(); } });
  }
  function releaseVideo() {
    video.removeEventListener('loadeddata', capture); video.removeEventListener('playing', capture);
    if (ownsVideo) { video.pause(); video.srcObject = null; }
  }
  function capture() {
    if (disposed || !sampling || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    // A resolution change can race ink for the previous aspect ratio. Never
    // stretch the captured desktop to fit marks from a different geometry.
    if (Math.abs((video.videoWidth / video.videoHeight) / (width / height) - 1) > .02) return;
    const context = snapshot.getContext('2d');
    if (!context) return;
    try { context.drawImage(video, 0, 0, width, height); } catch { return; }
    sampling = false; sampledAt = window.performance.now();
    releaseVideo(); window.clearTimeout(timeout);
    if (ready) {
      for (const { image } of surfaces) image.getContext('2d')?.drawImage(snapshot, 0, 0);
      return;
    }
    ready = true; mount(document);
    const pip = (window as Window & { documentPictureInPicture?: { window?: Window } }).documentPictureInPicture?.window;
    if (pip && !pip.closed && pip.document.body) mount(pip.document);
    for (const mark of pending.splice(0)) deliver(mark);
  }
  function deliver(mark: LessonScreenMark) {
    for (const surface of surfaces) surface.ink.receive(mark.packet, 'teacher');
  }
  function sample() {
    if (sampling || disposed) return;
    sampling = true;
    timeout = window.setTimeout(() => {
      sampling = false; releaseVideo();
      if (!ready) onEmpty();
    }, 3000);
    if (ownsVideo) {
      video.muted = true; video.playsInline = true; video.srcObject = stream;
      void video.play().catch(() => {});
    }
    video.addEventListener('loadeddata', capture); video.addEventListener('playing', capture);
    capture();
  }
  sample();
  return {
    receive(mark: LessonScreenMark) {
      if (disposed || mark.width !== width || mark.height !== height) return;
      if (ready) {
        // A pinned note can outlive a page scroll or app change. A new
        // gesture takes a fresh local frame without running a mirror loop.
        if (mark.packet.phase === 'start' && window.performance.now() - sampledAt > 500) sample();
        deliver(mark);
      }
      else if (pending.length < 160) pending.push(mark);
    },
    dispose() {
      disposed = true; window.clearTimeout(timeout); releaseVideo();
      for (const surface of surfaces.splice(0)) surface.close();
      pending.length = 0; snapshot.width = 0; snapshot.height = 0;
    },
  };
}
