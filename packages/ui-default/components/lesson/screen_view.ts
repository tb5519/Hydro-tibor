import { attachLessonScreenDrawing, type LessonScreenMark } from './screen_drawing';

const css = `
.lesson-screen-dock{position:relative;box-sizing:border-box;width:100%;min-width:0;aspect-ratio:16/9;background:#111b2d;color:#dce8f5}
.lesson-media__tile.is-compact+.lesson-screen-dock{aspect-ratio:auto;height:40px}
.lesson-screen-view{box-sizing:border-box;overflow:hidden;border:1px solid #415472;border-radius:8px;background:#101826;color:#eaf2fc;font:12px/1.4 system-ui,sans-serif;text-align:left;touch-action:none;user-select:none;cursor:grab}
.lesson-screen-view *{box-sizing:border-box}
.lesson-screen-view[hidden],.lesson-screen-dock[hidden],.lesson-screen-view [hidden],.lesson-screen-dock [hidden]{display:none!important}
.lesson-screen-view.is-expanded{position:fixed;z-index:2147483006;border-radius:12px;box-shadow:0 10px 40px #0a17294d}
.lesson-media.is-viewing-screen .lesson-media__content{overflow:clip}
.lesson-media.is-viewing-screen [data-lesson-participant=teacher]{height:var(--watch-teacher-height,auto)}
.lesson-media.is-viewing-screen [data-lesson-participant=student],.lesson-media.is-viewing-screen .lesson-screen-dock{height:var(--watch-learner-height,auto)}
.lesson-screen-dock>.lesson-media__screen-status{position:absolute;bottom:0;left:0;right:0;z-index:2;padding:3px 6px;margin:0;color:white;background:#172437db;pointer-events:none;text-align:center}
.lesson-screen-dock:has(.lesson-screen-view__picture>span:not([hidden]))>.lesson-media__screen-status{inset:31px 0 0;display:grid;place-items:center;background:#111b2d}
.lesson-screen-dock:has(.lesson-screen-dock__recall:not([hidden]))>.lesson-media__screen-status{display:none}
.lesson-screen-dock:has(.lesson-screen-view__picture>span[hidden]):not(:hover):not(:focus-within)>.lesson-media__screen-status{opacity:0}
.lesson-screen-dock .lesson-screen-view{position:absolute;inset:0;border:0;border-radius:0}
.lesson-screen-dock .lesson-screen-view__bar{position:absolute;top:0;left:0;right:0;z-index:1;background:linear-gradient(#132035cf,transparent)}
.lesson-screen-dock .lesson-screen-view__picture{height:100%;aspect-ratio:auto}
.lesson-screen-view__bar{height:31px;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:2px 6px 2px 9px;background:#1d2d43}
.lesson-screen-view__bar strong{color:#edf5ff;font:600 12px/1.4 system-ui,sans-serif}
.lesson-screen-view__bar [role=status]{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e6cea1;font-size:11px}
.lesson-screen-view button,.lesson-screen-dock__recall{font:600 11px/1.3 system-ui,sans-serif;min-height:24px;background:#2d4059;border:1px solid #647b96;border-radius:5px;color:#edf5ff;cursor:pointer;margin:0;padding:2px 7px}
.lesson-screen-view button:focus-visible,.lesson-screen-dock__recall:focus-visible,.lesson-screen-view__bar:focus-visible{outline:2px solid #9ed2ff;outline-offset:-2px}
.lesson-screen-view__picture{position:relative;display:grid;place-items:center;width:100%;aspect-ratio:16/9;background:#0b1220;overflow:hidden}
.lesson-screen-view__picture :is(img,canvas){position:absolute;inset:0;width:100%;height:100%;max-width:none;object-fit:contain;transform:none;pointer-events:none}
.lesson-screen-view__stream,.lesson-screen-view__preview{position:absolute;inset:0;pointer-events:none}
.lesson-screen-view__stream video,.lesson-screen-view__preview video{object-fit:contain!important}
.lesson-screen-view__picture.is-original{display:block;overflow:auto;overscroll-behavior:contain;touch-action:pan-x pan-y;cursor:auto}
.lesson-screen-view__picture.is-original canvas{position:relative;inset:auto;width:auto;height:auto;display:block}
.lesson-screen-view__picture.is-original .lesson-screen-view__stream{position:relative;inset:auto;width:var(--lesson-screen-native-width,100%);height:var(--lesson-screen-native-height,100%)}
.lesson-screen-ink{position:absolute;z-index:2;overflow:hidden;cursor:crosshair}
.lesson-screen-ink>[data-lesson-screen-ink]{position:absolute;left:0;top:0;transform-origin:0 0;outline:none}
.lesson-screen-view__picture span{color:#bfcde0;font:12px/1.5 system-ui,sans-serif}
.lesson-screen-view button.lesson-screen-view__resize{position:absolute;z-index:3;bottom:0;right:0;min-width:28px;min-height:28px;cursor:nwse-resize;background:#17283bde;border-radius:7px 0 0 0;color:#fff;font-size:16px}
.lesson-screen-dock .lesson-screen-dock__recall{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:0;background:transparent;color:transparent}
.lesson-screen-dock .lesson-screen-dock__recall:focus-visible{color:#edf5ff}
`;

function installStyle(doc: Document) {
  if (doc.querySelector('style[data-lesson-screen-view-style]')) return;
  const style = doc.createElement('style');
  style.dataset.lessonScreenViewStyle = ''; style.textContent = css; doc.head.append(style);
}

interface Point { x: number; y: number }
interface Bounds extends Point { width: number }

function between(value: number, low: number, high: number) {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

export function mountLessonScreenView(doc: Document, studentTile: HTMLElement, onExpanded: (value: boolean) => void,
  onMark?: (mark: LessonScreenMark) => void) {
  const page = doc.defaultView!;
  installStyle(doc);
  const dock = doc.createElement('div'); dock.className = 'lesson-screen-dock'; dock.dataset.lessonScreenDock = ''; dock.hidden = true;
  const panel = doc.createElement('section'); panel.className = 'lesson-screen-view'; panel.dataset.lessonScreenView = 'docked';
  panel.dataset.lessonUi = ''; panel.dataset.liveSharePrivate = ''; panel.setAttribute('aria-label', '学员共享屏幕');
  panel.dataset.drawingBoundary = '';
  const bar = doc.createElement('div'); bar.className = 'lesson-screen-view__bar'; bar.tabIndex = 0;
  bar.title = '拖动屏幕，或按 Alt 加方向键移动'; bar.dataset.lessonScreenGrip = '';
  const title = doc.createElement('strong'); title.textContent = '学员屏幕';
  const progress = doc.createElement('span'); progress.setAttribute('role', 'status'); progress.hidden = true;
  const original = doc.createElement('button'); original.type = 'button'; original.textContent = '原始大小'; original.hidden = true;
  original.setAttribute('aria-label', '按采集像素查看学员屏幕'); original.setAttribute('aria-pressed','false');
  original.dataset.lessonScreenOriginal = '';
  const toggle = doc.createElement('button'); toggle.type = 'button'; toggle.dataset.lessonScreenFloat = '';
  const picture = doc.createElement('div'); picture.className = 'lesson-screen-view__picture';
  const previewHost = doc.createElement('div'); previewHost.className = 'lesson-screen-view__preview'; previewHost.hidden = true;
  previewHost.dataset.lessonPreviewStream = ''; previewHost.setAttribute('aria-label', '学员屏幕实时预览');
  const trtcHost = doc.createElement('div'); trtcHost.className = 'lesson-screen-view__stream'; trtcHost.hidden = true;
  trtcHost.setAttribute('aria-label', '学员共享屏幕');
  const setStreamSize = (event: Event) => {
    const video = event.target as HTMLVideoElement;
    if (video.tagName !== 'VIDEO' || !video.videoWidth || !video.videoHeight) return;
    trtcHost.style.setProperty('--lesson-screen-native-width', `${video.videoWidth}px`);
    trtcHost.style.setProperty('--lesson-screen-native-height', `${video.videoHeight}px`);
  };
  trtcHost.addEventListener('loadedmetadata', setStreamSize, true); trtcHost.addEventListener('resize', setStreamSize, true);
  const waiting = doc.createElement('span');
  const resize = doc.createElement('button'); resize.className = 'lesson-screen-view__resize'; resize.type = 'button'; resize.hidden = true;
  resize.dataset.lessonScreenResize = ''; resize.textContent = '⤡'; resize.title = '拖动调整大小，或使用方向键'; resize.setAttribute('aria-label', '调整共享屏幕大小');
  const recall = doc.createElement('button'); recall.className = 'lesson-screen-dock__recall'; recall.type = 'button'; recall.hidden = true;
  recall.dataset.lessonScreenRecall = ''; recall.textContent = '将学员屏幕收回这里';
  bar.append(title, progress, original, toggle); picture.append(waiting, previewHost, trtcHost); panel.append(bar, picture, resize); dock.append(panel, recall);
  const drawing = attachLessonScreenDrawing(picture, panel, onMark);

  let expanded = false;
  let hasDetail = false;
  function setOriginal(next: boolean) {
    picture.classList.toggle('is-original', next);
    original.setAttribute('aria-pressed', String(next));
    original.textContent = next ? '适应窗口' : '原始大小';
    picture.tabIndex = next ? 0 : -1;
    if (!next) { picture.scrollTop = 0; picture.scrollLeft = 0; }
  }
  function updateOriginal() {
    original.hidden = !expanded || !hasDetail;
    if (original.hidden && picture.classList.contains('is-original')) setOriginal(false);
  }
  let bounds: Bounds = { x: 0, y: 0, width: 640 };
  let lastWidth = 0;
  const openingWidth = () => lastWidth || Math.max(640, Math.min(page.innerWidth * .78, (page.innerHeight - 48) * 1.45));
  let stopDragging: (() => void) | undefined;
  const decorations = new WeakMap<Window, Point>();
  function inWindow(event: PointerEvent, source: Window, target: Window): Point {
    // The main window and the small desktop window have different title bars.
    // A known pointer gives their true content origin even on a second monitor.
    decorations.set(source, { x: event.screenX - event.clientX - source.screenX, y: event.screenY - event.clientY - source.screenY });
    if (source === target) return { x: event.clientX, y: event.clientY };
    const border = Math.max(0, (target.outerWidth - target.innerWidth) / 2);
    const offset = decorations.get(target) || { x: border, y: Math.max(0, target.outerHeight - target.innerHeight - border) };
    return { x: event.screenX - target.screenX - offset.x, y: event.screenY - target.screenY - offset.y };
  }
  function apply(next: Bounds) {
    const maxWidth = Math.max(1, Math.min(page.innerWidth - 12, (page.innerHeight - 48) * 16 / 9));
    const width = between(next.width, Math.min(216, maxWidth), maxWidth);
    bounds = { width, x: between(next.x, 6, page.innerWidth - width - 6),
      y: between(next.y, 6, page.innerHeight - width * 9 / 16 - 40) };
    Object.assign(panel.style, { left: bounds.x + 'px', top: bounds.y + 'px', width: width + 'px' });
  }
  function openingBounds(): Bounds {
    let width = openingWidth();
    let x = (page.innerWidth - width) / 2;
    // A centered learner screen can cover the teacher's share and mic switches.
    // Use the free side of the page when possible. An independent PiP window
    // needs no reserved space, and a manual drag always wins.
    const camera = studentTile.ownerDocument === doc && studentTile.closest('[data-lesson-media]');
    if (camera) {
      const box = camera.getBoundingClientRect();
      const left = box.left - 14;
      const right = page.innerWidth - box.right - 14;
      const available = Math.max(left, right);
      if (box.width && available >= Math.min(width, 480) && available >= width * .75) {
        width = Math.min(width, available);
        x = left >= right ? Math.min(x, box.left - width - 8) : Math.max(x, box.right + 8);
      }
    }
    return { width, x, y: (page.innerHeight - width * 9 / 16 - 32) / 2 };
  }
  function float(next: boolean, preferred?: Bounds) {
    if (expanded === next || (next && toggle.disabled)) return;
    expanded = next;
    updateOriginal();
    panel.dataset.lessonScreenView = next ? 'expanded' : 'docked';
    panel.classList.toggle('is-expanded', next);
    resize.hidden = !next; recall.hidden = !next;
    toggle.textContent = next ? '收回' : '放大';
    bar.title = next ? '拖回学员摄像头下方的空位即可收回。按 Alt 加方向键也可以移动。' : '拖出可放大屏幕，或点「放大」';
    toggle.setAttribute('aria-expanded', String(next));
    if (next) {
      doc.body.append(panel);
      apply(preferred || openingBounds());
    } else {
      lastWidth = bounds.width;
      dock.prepend(panel); panel.style.removeProperty('width'); panel.style.removeProperty('left'); panel.style.removeProperty('top');
    }
    drawing.setActive(next && waiting.hidden);
    onExpanded(next);
  }
  function hitDock(event: PointerEvent, source: Window) {
    const host = studentTile.ownerDocument.defaultView;
    if (!host) return false;
    const { x, y } = inWindow(event, source, host);
    const box = dock.getBoundingClientRect();
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  }
  function start(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || toggle.disabled) return;
    if (picture.classList.contains('is-original') && picture.contains(event.target as Node)) return;
    stopDragging?.();
    const resizing = resize.contains(event.target as Node);
    if (!resizing && (event.target as Element).closest('button,[data-share-drawing-note]')) return;
    const host = panel.ownerDocument.defaultView!;
    const target = host.document.documentElement;
    const pointer = event.pointerId; const initial = inWindow(event, host, page);
    const windows = new Set([host, page, dock.ownerDocument.defaultView!]);
    const rect = panel.getBoundingClientRect();
    const fractionX = between((event.clientX - rect.left) / rect.width, 0, 1);
    const fractionY = between((event.clientY - rect.top) / rect.height, 0, 1);
    let origin = { ...bounds }; let anchor = initial; let moved = false;
    let outside = !hitDock(event, host);
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      if (!(e.buttons & 1)) { cancel(); return; }
      const source = e.view || host;
      const point = inWindow(e, source, page);
      if (!moved && Math.hypot(point.x - initial.x, point.y - initial.y) < 6) return;
      moved = true;
      const inside = hitDock(e, source);
      if (!expanded) {
        if (inside) return;
        const width = Math.min(openingWidth(), page.innerWidth - 12, (page.innerHeight - 48) * 16 / 9);
        float(true, { x: point.x - fractionX * width, y: point.y - fractionY * (32 + width * 9 / 16), width });
        origin = { ...bounds }; anchor = point;
      }
      if (!resizing && outside && inside) { cancel(); float(false); e.preventDefault(); return; }
      if (!inside) outside = true;
      const dx = point.x - anchor.x; const dy = point.y - anchor.y;
      if (resizing) apply({ ...origin, width: origin.width + (Math.abs(dx) > Math.abs(dy * 16 / 9) ? dx : dy * 16 / 9) });
      else apply({ ...origin, x: origin.x + dx, y: origin.y + dy });
      e.preventDefault();
    };
    const finish = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      const snap = e.type === 'pointerup' && moved && !resizing && hitDock(e, e.view || host);
      cancel();
      if (snap) float(false);
      else if (moved && expanded && host !== page) page.focus();
    };
    const cancel = () => {
      stopDragging = undefined;
      for (const view of windows) {
        view.removeEventListener('pointermove', move, true); view.removeEventListener('pointerup', finish, true);
        view.removeEventListener('pointercancel', finish, true); view.removeEventListener('pagehide', cancel);
      }
      try { if (target.hasPointerCapture(pointer)) target.releasePointerCapture(pointer); } catch { /* Window closed. */ }
    };
    stopDragging = cancel;
    for (const view of windows) {
      view.addEventListener('pointermove', move, true); view.addEventListener('pointerup', finish, true);
      view.addEventListener('pointercancel', finish, true); view.addEventListener('pagehide', cancel);
    }
    try { target.setPointerCapture(pointer); } catch { /* Document listeners still cover this viewport. */ }
    event.preventDefault();
  }
  function keyboard(event: KeyboardEvent) {
    if (toggle.disabled || !event.key.startsWith('Arrow') || (!event.altKey && event.target !== resize)) return;
    if (!expanded) float(true);
    const amount = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -24 : 24;
    if (event.target === resize) apply({ ...bounds, width: bounds.width + amount });
    else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) apply({ ...bounds, x: bounds.x + amount });
    else apply({ ...bounds, y: bounds.y + amount });
    event.preventDefault();
  }
  const onResize = () => { if (expanded) apply(bounds); };
  toggle.textContent = '放大'; toggle.setAttribute('aria-expanded', 'false');
  dock.addEventListener('pointerdown', event => {
    const host = dock.ownerDocument.defaultView;
    if (host) inWindow(event, host, host);
  }, true);
  toggle.addEventListener('click', () => { float(!expanded); panel.ownerDocument.defaultView?.focus(); toggle.focus(); });
  original.addEventListener('click', () => { setOriginal(!picture.classList.contains('is-original')); });
  recall.addEventListener('click', () => { float(false); toggle.focus(); });
  panel.addEventListener('keydown', keyboard); panel.addEventListener('pointerdown', start); page.addEventListener('resize', onResize);
  let hostDoc = doc;
  return { dock, picture, trtcHost, previewHost, get expanded() { return expanded; },
    setDetail(available: boolean) { hasDetail = available; updateOriginal(); },
    update(watching: boolean, sharing: boolean, showing: boolean, waitingForDetail = false, delayed = false) {
      if (hostDoc !== dock.ownerDocument) { hostDoc = dock.ownerDocument; installStyle(hostDoc); }
      if (!watching || !sharing) { stopDragging?.(); if (expanded) float(false); }
      toggle.disabled = !watching || !sharing;
      dock.hidden = !watching;
      waiting.hidden = showing;
      drawing.setActive(expanded && showing && sharing && watching);
      progress.hidden = !expanded || !delayed;
      if (!progress.hidden && !progress.textContent) progress.textContent = '正在更新 · 显示上一幅高清画面';
      const text = waitingForDetail ? '正在接收首幅高清画面…' : sharing ? '正在接收屏幕画面…' : '等待学员共享屏幕…';
      if (waiting.textContent !== text) waiting.textContent = text;
    },
    dispose() { stopDragging?.(); drawing.dispose(); page.removeEventListener('resize', onResize); panel.remove(); dock.remove(); },
  };
}
