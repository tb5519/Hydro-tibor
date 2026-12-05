import type { createWhiteboardEditor, WhiteboardItem } from './whiteboard';

type Editor = ReturnType<typeof createWhiteboardEditor>;
interface Room { sessionId: string; connectionId?: string }
interface Edit { requestId: string; id: string; base: number; item?: WhiteboardItem; imageData?: string }

/** The board follows the logical connection. Its window, scroll position and launcher belong to this tab. */
export function createShareWhiteboard(send: (message: any) => boolean, randomId: () => string,
  options: { companion?: boolean; onClose?: () => void } = {}) {
  const launch = document.createElement('button');
  launch.type = 'button'; launch.className = 'share-whiteboard-launch';
  launch.dataset.shareWhiteboardLaunch = ''; launch.dataset.liveSharePrivate = '';
  launch.dataset.liveShareUi = ''; launch.dataset.drawingBoundary = 'whiteboard';
  launch.textContent = '演示板'; launch.title = '打开演示板，可拖动调整位置';
  launch.setAttribute('aria-haspopup', 'dialog'); launch.hidden = true;
  let room: Room | null = null;
  let connection = '';
  let online = false;
  let opened = false;
  let closingAfterSave = false;
  let disposed = false;
  let editor: Editor | null = null;
  let revision = -1;
  let syncing = false;
  let waitingEdit = '';
  let waitingImage = '';
  let takingSnapshot = 0;
  let editTimer = 0;
  let imageTimer = 0;
  let importAttempt = 0;
  let notice = '';
  const saved = new Map<string, WhiteboardItem>();
  const images = new Map<string, string>();
  const failedImages = new Set<string>();
  let pending: Edit[] = [];

  function sendBoard(payload: any) {
    return !!room && online && send({ ...payload, sessionId: room.sessionId });
  }
  function visibleItems() {
    const items = new Map(saved);
    for (const change of pending) {
      if (change.item) items.set(change.id, { ...change.item, version: change.base + 1 });
      else items.delete(change.id);
    }
    return items;
  }
  function status() {
    if (!editor || !opened) return;
    if (closingAfterSave) {
      editor.setEditable(false);
      editor.setStatus(online ? '正在保存笔迹，再点退出可放弃未同步的修改' : '等待重连保存笔迹，再点退出可放弃未同步的修改');
      return;
    }
    editor.setEditable(!!room && online && revision >= 0 && (!syncing || !!options.companion));
    editor.setStatus(!online ? '连接中断，正在重连…' : syncing || revision < 0 ? '正在同步演示板…' : notice);
  }
  function showItems() {
    if (editor && opened) editor.setItems([...visibleItems().values()]);
  }
  function refreshOnReturn() {
    if (document.visibilityState === 'visible' && opened && online && !syncing && !pending.length) sync();
  }
  function nextImage() {
    if (!opened || !online || syncing || waitingImage || !room || revision < 0) return;
    const id = [...saved.values()].find(item => item.kind === 'image' && item.imageId
      && !images.has(item.imageId) && !failedImages.has(item.imageId))?.imageId;
    if (!id || !sendBoard({ type: 'board:image', imageId: id })) return;
    waitingImage = id;
    imageTimer = window.setTimeout(() => { waitingImage = ''; nextImage(); }, 10000);
  }
  function sync() {
    clearTimeout(takingSnapshot);
    if (!room || !online || (!opened && !pending.length)) return;
    syncing = true; status();
    sendBoard({ type: 'board:sync' });
    takingSnapshot = window.setTimeout(sync, 6000);
  }
  function pump() {
    if (syncing || revision < 0 || waitingEdit || !online) return;
    const change = pending[0];
    if (!change) {
      if (closingAfterSave) close();
      else nextImage();
      return;
    }
    if (!sendBoard({ type: 'board:edit', requestId: change.requestId, base: change.base,
      ...(change.item ? { item: change.item } : { removeId: change.id }), ...(change.imageData && { imageData: change.imageData }) })) return;
    waitingEdit = change.requestId;
    editTimer = window.setTimeout(() => { waitingEdit = ''; sync(); }, 8000);
  }
  function changeItem(id: string, item?: WhiteboardItem, imageData?: string) {
    if (!room || !online || (syncing && !options.companion) || revision < 0) throw new Error('演示板正在同步，请稍后再试。');
    if (pending.length >= 64) throw new Error('正在保存之前的修改，请稍后再试。');
    const base = item?.version ?? (visibleItems().get(id)?.version || 0);
    if (imageData && item?.imageId) images.set(item.imageId, imageData);
    pending.push({ requestId: randomId(), id, base, item, imageData });
    notice = ''; showItems(); status(); pump();
  }
  function close() {
    if (options.companion && pending.length && !closingAfterSave) {
      closingAfterSave = true; editor?.open(); status(); return;
    }
    closingAfterSave = false;
    opened = false; importAttempt++; editor?.close();
    launch.hidden = !!options.companion || !room; launch.setAttribute('aria-expanded', 'false');
    if (!launch.hidden) { positionLauncher(); launch.focus({ preventScroll: true }); }
    if (!pending.length) { clearTimeout(takingSnapshot); syncing = false; }
    options.onClose?.();
  }
  async function open() {
    if (!room || opened) return;
    const attempt = ++importAttempt;
    opened = true; launch.setAttribute('aria-expanded', 'true');
    try {
      if (!editor) {
        const mod = await import(/* webpackChunkName: "share-whiteboard" */ './whiteboard');
        if (attempt !== importAttempt || !opened || !room) return;
        editor = mod.createWhiteboardEditor({
          onEdit: (item, imageData) => changeItem(item.id, item, imageData), onRemove: id => changeItem(id),
          imageUrl: id => images.get(id) || '', onClose: close,
          companion: options.companion,
          onPenPreview: options.companion ? (strokeId, color, points) => {
            if (!syncing && revision >= 0) sendBoard({ type: 'board:preview', strokeId, color, points });
          } : undefined,
        });
        document.body.append(editor.element);
      }
      launch.hidden = true; editor.open(); failedImages.clear(); showItems(); status(); sync();
    } catch {
      if (attempt !== importAttempt) return;
      close(); launch.textContent = '重试演示板'; launch.title = '演示板加载失败，点击重试';
    }
  }
  function pauseWire() {
    clearTimeout(takingSnapshot); clearTimeout(editTimer); clearTimeout(imageTimer);
    waitingEdit = ''; waitingImage = ''; syncing = false;
  }
  function reset() {
    pauseWire(); importAttempt++; opened = false; closingAfterSave = false;
    editor?.destroy(); editor = null;
    pending = []; images.clear(); failedImages.clear(); saved.clear(); revision = -1;
    room = null; connection = ''; notice = ''; launch.hidden = true;
    launch.textContent = '演示板'; launch.title = '打开演示板，可拖动调整位置'; launch.setAttribute('aria-expanded', 'false');
  }
  function bind(next: Room | null, connected: boolean) {
    if (disposed) return;
    const key = next && (next.connectionId || next.sessionId);
    if (key && key !== connection) { reset(); connection = key; }
    if (room?.sessionId === next?.sessionId && online === connected) return;
    const wasAttached = !!room;
    room = next; online = connected; pauseWire();
    if (!room) {
      launch.hidden = true;
      if (editor) editor.element.hidden = true;
      // The replacement transport can arrive after its predecessor has retired.
      return;
    }
    if (!options.companion && !launch.isConnected) document.body.append(launch);
    launch.hidden = !!options.companion || (opened && !!editor); positionLauncher();
    if (opened && editor) { if (!wasAttached) editor.open(); editor.element.hidden = false; }
    if (opened && !editor) { opened = false; void open(); }
    else { status(); sync(); }
  }
  function receive(message: any) {
    if (!room || message.sessionId !== room.sessionId || (message.connectionId && message.connectionId !== connection)) return;
    if (message.type === 'board:preview') {
      if (opened && !saved.has(message.strokeId) && !pending.some(edit => edit.id === message.strokeId)) {
        editor?.setPenPreview(message.strokeId, message.color, message.points);
      }
    } else if (message.type === 'board:state') {
      if (!Number.isSafeInteger(message.revision) || message.revision < revision || !Array.isArray(message.items)) return;
      clearTimeout(takingSnapshot); syncing = false; revision = message.revision; saved.clear();
      for (const item of message.items) saved.set(item.id, item);
      // An acknowledged write may have reached the database just before a socket drop.
      // Recognize that write before sending dependent moves or text edits on the new transport.
      const first = pending[0];
      if (first && !waitingEdit) {
        const stored = saved.get(first.id);
        const applied = first.item ? stored?.version === first.base + 1
          && Object.entries(first.item).every(([k, v]) => k === 'version' || JSON.stringify(stored[k]) === JSON.stringify(v))
          : !stored;
        if (applied) pending.shift();
      }
      for (const id of images.keys()) if (!saved.has(id) && !pending.some(change => change.id === id)) images.delete(id);
      showItems(); status(); pump(); nextImage();
    } else if (message.type === 'board:changed') {
      const remoteRevision = message.revision;
      if (!Number.isSafeInteger(remoteRevision)) return;
      const own = pending[0]?.requestId === message.requestId;
      if (own) { pending.shift(); waitingEdit = ''; clearTimeout(editTimer); }
      if (revision < 0 || remoteRevision > revision + 1) { sync(); return; }
      if (remoteRevision === revision + 1) {
        if (message.item) saved.set(message.item.id, message.item);
        else { saved.delete(message.removeId); images.delete(message.removeId); }
        revision = remoteRevision;
      }
      if (own || opened) showItems();
      pump(); nextImage();
    } else if (message.type === 'board:image') {
      if (typeof message.imageData !== 'string' || message.imageId !== waitingImage) return;
      clearTimeout(imageTimer); waitingImage = ''; images.set(message.imageId, message.imageData);
      showItems(); nextImage();
    } else if (message.type === 'board:error') {
      if (message.operation === 'board:image') {
        if (!waitingImage || message.imageId !== waitingImage) return;
        clearTimeout(imageTimer);
        if (message.code === 'RATE_LIMIT') { imageTimer = window.setTimeout(() => { waitingImage = ''; nextImage(); }, 1800); return; }
        failedImages.add(waitingImage); waitingImage = ''; notice = message.message || '图片暂时无法加载'; status(); nextImage();
      } else if (message.operation === 'board:edit' && pending[0]?.requestId === message.requestId) {
        clearTimeout(editTimer); waitingEdit = '';
        // A direction switch replaces the transport but retains this board and its edits.
        // The next snapshot acknowledges or replays the pending stroke on the new transport.
        if (message.code === 'STALE_SESSION') {
          sync(); return;
        }
        if (message.code === 'UNAVAILABLE') {
          syncing = true; status(); clearTimeout(takingSnapshot); takingSnapshot = window.setTimeout(sync, 1500); return;
        }
        if (message.code === 'RATE_LIMIT' || message.code === 'BACKPRESSURE') {
          waitingEdit = message.requestId; editTimer = window.setTimeout(() => { waitingEdit = ''; pump(); }, 1500); return;
        }
        const id = pending[0].id;
        pending = pending.filter(change => change.id !== id);
        if (!saved.has(id)) images.delete(id);
        notice = message.message || '未能保存这项修改'; showItems(); sync();
      } else if (message.operation === 'board:sync') {
        if (options.companion && revision >= 0 && (message.code === 'STALE_SESSION' || message.code === 'UNAVAILABLE')) {
          clearTimeout(takingSnapshot); syncing = true; status(); takingSnapshot = window.setTimeout(sync, 1500); return;
        }
        clearTimeout(takingSnapshot); syncing = false; revision = -1;
        editor?.setEditable(false); editor?.setStatus(message.message || '演示板暂时无法同步');
        if (opened) takingSnapshot = window.setTimeout(sync, 6000);
      }
    }
  }

  let position: { x: number; y: number } | null = null;
  let drag: { id: number; x: number; y: number; left: number; top: number } | null = null;
  let moved = false;
  function positionLauncher() {
    if (!position || launch.hidden) return;
    const view = window.visualViewport;
    const left = view?.offsetLeft || 0; const top = view?.offsetTop || 0;
    const x = Math.max(left + 6, Math.min(position.x, left + (view?.width || innerWidth) - launch.offsetWidth - 6));
    const y = Math.max(top + 6, Math.min(position.y, top + (view?.height || innerHeight) - launch.offsetHeight - 6));
    Object.assign(launch.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
  }
  launch.addEventListener('pointerdown', e => {
    if (e.button || !e.isPrimary) return;
    const rect = launch.getBoundingClientRect(); moved = false;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
    try { launch.setPointerCapture(e.pointerId); } catch { drag = null; }
  });
  launch.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x; const dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    moved = true; position = { x: drag.left + dx, y: drag.top + dy };
    e.preventDefault(); positionLauncher();
  });
  launch.addEventListener('lostpointercapture', () => { drag = null; });
  launch.addEventListener('click', e => { if (!moved || e.detail === 0) void open(); moved = false; });
  window.addEventListener('resize', positionLauncher); window.visualViewport?.addEventListener('resize', positionLauncher);
  document.addEventListener('visibilitychange', refreshOnReturn);
  return {
    bind, open, isOpen: () => opened, receive, end: (key: string) => { if (key === connection) reset(); },
    destroy() {
      disposed = true; reset(); launch.remove();
      window.removeEventListener('resize', positionLauncher);
      window.visualViewport?.removeEventListener('resize', positionLauncher);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    },
  };
}
