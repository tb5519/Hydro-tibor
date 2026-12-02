import type { attachTemporaryDrawing, DrawingPacket } from '../live_share/drawing';

export interface LessonScreenMark { width: number; height: number; packet: DrawingPacket }

/** The inner surface stays in capture coordinates as the teacher moves, resizes or scrolls the view. */
export function attachLessonScreenDrawing(picture: HTMLElement, panel: HTMLElement, send?: (mark: LessonScreenMark) => void) {
  const doc = picture.ownerDocument;
  const win = doc.defaultView!;
  const frame = doc.createElement('div');
  frame.className = 'lesson-screen-ink';
  frame.hidden = true;
  const surface = doc.createElement('div');
  surface.dataset.lessonScreenInk = '';
  surface.setAttribute('aria-label', '学员屏幕批注');
  surface.title = '按住右键画线，Shift＋回车写字';
  frame.append(surface); picture.append(frame);

  let active = false;
  let width = 0;
  let height = 0;
  let pendingLayout = 0;
  let lastPosition: [number, number] | null = null;
  let pointerInside = false;
  let attach: typeof attachTemporaryDrawing | undefined;
  let loading = false;
  let ink: ReturnType<typeof attachTemporaryDrawing> | undefined;

  function layout() {
    if (!active) return;
    // Select the displayed frame, not an old screenshot under the subscriber.
    const video = picture.querySelector<HTMLVideoElement>('.lesson-screen-view__stream:not([hidden]) video');
    const canvas = picture.querySelector<HTMLCanvasElement>('canvas[data-lesson-screen-detail]:not([hidden])');
    const image = picture.querySelector<HTMLImageElement>('img[data-lesson-remote-screen]:not([hidden])');
    const media = video?.videoWidth ? video : canvas || (image?.naturalWidth ? image : null);
    if (!media) { frame.hidden = true; return; }
    const w = media === video ? video.videoWidth : media === canvas ? canvas.width : image!.naturalWidth;
    const h = media === video ? video.videoHeight : media === canvas ? canvas.height : image!.naturalHeight;
    const box = media.getBoundingClientRect();
    if (!w || !h || !box.width || !box.height) { frame.hidden = true; return; }
    const factor = 1280 / Math.max(w, h);
    const canonicalW = Math.max(1, Math.round(w * factor));
    const canonicalH = Math.max(1, Math.round(h * factor));
    if (width !== canonicalW || height !== canonicalH) {
      ink?.dispose(); ink = undefined; lastPosition = null;
      width = canonicalW; height = canonicalH;
      surface.style.width = width + 'px'; surface.style.height = height + 'px';
    }
    const fit = Math.min(box.width / w, box.height / h);
    const viewport = picture.getBoundingClientRect();
    const x = box.left - viewport.left + picture.scrollLeft + (box.width - w * fit) / 2;
    const y = box.top - viewport.top + picture.scrollTop + (box.height - h * fit) / 2;
    Object.assign(frame.style, { left: x + 'px', top: y + 'px', width: w * fit + 'px', height: h * fit + 'px' });
    surface.style.transform = `scale(${w * fit / width},${h * fit / height})`;
    if (!ink && attach) ink = attach({ container: surface, teacher: true, imageSurface: true,
      pageId: 'lesson-expanded-screen', handleNoteShortcut: false, send: packet => send?.({ width, height, packet }) });
    frame.hidden = !ink;
  }
  function queueLayout() {
    if (!active || pendingLayout) return;
    pendingLayout = win.requestAnimationFrame(() => { pendingLayout = 0; layout(); });
  }
  // Media may arrive after the view opens. TRTC can replace its video element
  // or change the intrinsic size in place, independently of the classroom UI.
  const resize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(queueLayout) : null;
  const mutations = new win.MutationObserver(records => {
    if (records.some(r => r.target !== frame && !frame.contains(r.target))) queueLayout();
  });
  function remember(event: PointerEvent) {
    const box = surface.getBoundingClientRect();
    if (!box.width || !box.height) return;
    pointerInside = true;
    lastPosition = [Math.min(width, Math.max(0, (event.clientX - box.left) * width / box.width)),
      Math.min(height, Math.max(0, (event.clientY - box.top) * height / box.height))];
  }
  const blockMenu = (event: MouseEvent) => {
    if (!(event.target as Element | null)?.closest?.('textarea,input')) event.preventDefault();
  };
  const pointerLeave = () => { pointerInside = false; };
  function shortcut(event: KeyboardEvent) {
    if (!ink || frame.hidden || event.defaultPrevented || event.key !== 'Enter' || !event.shiftKey
      || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.keyCode === 229 || event.repeat) return;
    const target = event.target as Element | null;
    if (target?.closest?.('textarea,input,[contenteditable="true"]')
      || (!panel.contains(target) && !pointerInside)) return;
    // Only claim the shortcut when interacting with the floating desktop.
    // A keyboard user opening it from the toolbar can write at its visible center.
    const box = frame.getBoundingClientRect(); const view = picture.getBoundingClientRect();
    const centerX = (Math.max(box.left, view.left) + Math.min(box.right, view.right)) / 2;
    const centerY = (Math.max(box.top, view.top) + Math.min(box.bottom, view.bottom)) / 2;
    const point: [number, number] = lastPosition || [(centerX - box.left) / box.width * width, (centerY - box.top) / box.height * height];
    if (ink.pinLatest() || ink.pinAt(point)) { event.preventDefault(); event.stopPropagation(); }
  }
  function setActive(enabled: boolean) {
    if (enabled === active) return;
    active = enabled;
    if (active) {
      resize?.observe(picture);
      mutations.observe(picture, { attributes: true, attributeFilter: ['width', 'height', 'class', 'style', 'hidden'],
        childList: true, subtree: true });
      picture.addEventListener('resize', queueLayout, true); picture.addEventListener('loadedmetadata', queueLayout, true);
      picture.addEventListener('load', queueLayout, true);
      picture.addEventListener('contextmenu', blockMenu);
      surface.addEventListener('pointermove', remember);
      surface.addEventListener('pointerdown', remember);
      surface.addEventListener('pointerleave', pointerLeave);
      doc.addEventListener('keydown', shortcut);
      if (!attach && !loading) {
        loading = true;
        import(/* webpackChunkName: "live-share-drawing" */ '../live_share/drawing')
          .then(module => { attach = module.attachTemporaryDrawing; layout(); })
          .catch(() => { /* A failed annotation download leaves the classroom video usable. */ })
          .finally(() => { loading = false; });
      }
      layout();
    } else {
      mutations.disconnect(); resize?.disconnect();
      picture.removeEventListener('resize', queueLayout, true); picture.removeEventListener('loadedmetadata', queueLayout, true);
      picture.removeEventListener('load', queueLayout, true);
      picture.removeEventListener('contextmenu', blockMenu);
      surface.removeEventListener('pointermove', remember); surface.removeEventListener('pointerdown', remember);
      surface.removeEventListener('pointerleave', pointerLeave);
      doc.removeEventListener('keydown', shortcut);
      win.cancelAnimationFrame(pendingLayout); pendingLayout = 0;
      ink?.dispose(); ink = undefined; frame.hidden = true; lastPosition = null; pointerInside = false;
    }
  }
  return { setActive, dispose() { setActive(false); frame.remove(); } };
}
