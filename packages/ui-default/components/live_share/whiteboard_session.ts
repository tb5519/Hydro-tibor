import type { createWhiteboardEditor, WhiteboardItem, WhiteboardPreview } from './whiteboard';

type Editor = ReturnType<typeof createWhiteboardEditor>;
interface Room { sessionId: string; connectionId?: string }
interface Edit { requestId: string; id: string; base: number; item?: WhiteboardItem; imageData?: string }
interface Presentation { presentationId: string; open: boolean }
interface PermissionChange { permissionId: string; studentCanEdit: boolean }
const previewLifetime = 15000;

/** One board follows the logical connection across direction changes. */
export function createShareWhiteboard(send: (message: any) => boolean, randomId: () => string,
  options: { companion?: boolean; onClose?: (remote: boolean) => void; onOpenError?: () => void } = {}) {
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
  let deferredClose: { remote: boolean } | null = null;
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
  let teacher = false;
  let pendingPresentation: Presentation | null = null;
  let presentationVersion = -1;
  let activePresentationId: string | null = null;
  let presentationTimer = 0;
  let pendingPermission: PermissionChange | null = null;
  let permissionTimer = 0;
  let permissionVersion = -1;
  let permissionReady = false;
  let studentCanEdit = true;
  let viewportVersion = -1;
  let viewportTop = 0;
  let viewportSequence = 0;
  const viewportClientId = randomId();
  let viewportTimer = 0;
  let queuedViewport: number | undefined;
  let followingPeerViewport = false;
  let viewportResync = true;
  const previews = new Map<string, { item: WhiteboardPreview; student: boolean; at: number; source?: string }>();
  const saved = new Map<string, WhiteboardItem>();
  const images = new Map<string, string>();
  const failedImages = new Set<string>();
  let pending: Edit[] = [];
  let position: { x: number, y: number } | null = null;
  let drag: { id: number, x: number, y: number, left: number, top: number } | null = null;
  let moved = false;

  function canControl() {
    return teacher || (permissionReady && studentCanEdit);
  }
  function positionLauncher() {
    if (!position || launch.hidden) return;
    const view = window.visualViewport;
    const left = view?.offsetLeft || 0;
    const top = view?.offsetTop || 0;
    const x = Math.max(left + 6, Math.min(position.x, left + (view?.width || innerWidth) - launch.offsetWidth - 6));
    const y = Math.max(top + 6, Math.min(position.y, top + (view?.height || innerHeight) - launch.offsetHeight - 6));
    Object.assign(launch.style, { left: `${x}px`, top: `${y}px`, right: 'auto', bottom: 'auto' });
  }
  function updateLauncher() {
    launch.disabled = !canControl() || (!teacher && !online);
    launch.hidden = !!options.companion || !room || opened || launch.disabled;
    if (launch.hidden) {
      if (drag && launch.hasPointerCapture?.(drag.id)) launch.releasePointerCapture(drag.id);
      drag = null;
      moved = false;
    } else positionLauncher();
  }
  function cancelStudentActions() {
    pendingPresentation = null;
    clearTimeout(viewportTimer);
    viewportTimer = 0;
    queuedViewport = undefined;
    followingPeerViewport = false;
    clearTimeout(editTimer);
    waitingEdit = '';
    for (const change of pending) if (!saved.has(change.id)) images.delete(change.id);
    pending = [];
    if (opened && editor) {
      editor.setItems([...saved.values()]);
      editor.setViewport(viewportTop);
    }
  }
  function sendBoard(payload: any) {
    if (!canControl() && !['board:sync', 'board:image', 'board:presentation-sync'].includes(payload.type)) return false;
    return !!room && online && send({ ...payload, sessionId: room.sessionId });
  }
  function syncPresentation() {
    clearTimeout(presentationTimer);
    if (!room || !online) return;
    if (pendingPresentation && canControl()) sendBoard({ type: 'board:visibility', ...pendingPresentation });
    else sendBoard({ type: 'board:presentation-sync' });
    presentationTimer = window.setTimeout(syncPresentation, 6000);
  }
  function publishPresentation(active: boolean) {
    pendingPresentation = { presentationId: randomId(), open: active };
    syncPresentation();
  }
  function syncPermission() {
    clearTimeout(permissionTimer);
    if (!teacher || !pendingPermission || !online || !room) return;
    sendBoard({ type: 'board:permissions', ...pendingPermission });
    permissionTimer = window.setTimeout(syncPermission, 6000);
  }
  function receivePresentation(message: any) {
    const stalePermission = Number.isSafeInteger(message.permissionVersion) && message.permissionVersion < permissionVersion;
    if (!Number.isSafeInteger(message.presentationVersion) || message.presentationVersion < 0
      || (message.presentationId !== null && (typeof message.presentationId !== 'string'
        || !/^[a-zA-Z0-9_-]{8,96}$/.test(message.presentationId)))) return;
    if (pendingPresentation && pendingPresentation.presentationId === message.acknowledgedPresentationId
      && pendingPresentation.open === message.acknowledgedOpen) {
      pendingPresentation = null;
    }
    if (!stalePermission && message.presentationVersion >= presentationVersion) {
      presentationVersion = message.presentationVersion;
      activePresentationId = message.presentationId;
    }
    const resume = !teacher && !permissionReady;
    receivePermission(message);
    if (stalePermission) return;
    receiveViewport(message);
    if (pendingPresentation) {
      if (resume && canControl()) syncPresentation();
      return;
    }
    clearTimeout(presentationTimer);
    if (activePresentationId) void open(true);
    else if (opened) close(true);
  }
  function receivePermission(message: any) {
    if (!Number.isSafeInteger(message.permissionVersion) || message.permissionVersion < 0
      || typeof message.studentCanEdit !== 'boolean') return;
    if (pendingPermission && pendingPermission.permissionId === (message.acknowledgedPermissionId || message.permissionId)) {
      pendingPermission = null; clearTimeout(permissionTimer);
    }
    if (message.permissionVersion < permissionVersion) {
      editor?.setStudentCanEdit(pendingPermission?.studentCanEdit ?? studentCanEdit);
      return;
    }
    permissionVersion = message.permissionVersion;
    permissionReady = true;
    const wasAllowed = studentCanEdit;
    studentCanEdit = message.studentCanEdit;
    if (!studentCanEdit) {
      for (const [id, value] of previews) if (value.student) clearPreview(id);
      if (!teacher) {
        cancelStudentActions();
        // Old servers can send just the permission change. Recover any
        // unacknowledged local open/close from the teacher's current view.
        if (wasAllowed && !Number.isSafeInteger(message.presentationVersion)) syncPresentation();
      }
    }
    editor?.setStudentCanEdit(pendingPermission?.studentCanEdit ?? studentCanEdit);
    updateLauncher();
    status();
  }
  function receiveViewport(message: any) {
    if (message.student && (!studentCanEdit || message.permissionVersion < permissionVersion)) return;
    if (!Number.isSafeInteger(message.viewportVersion) || message.viewportVersion < viewportVersion
      || (message.viewportVersion === viewportVersion && !viewportResync)
      || !Number.isFinite(message.top)) return;
    const reapply = viewportResync;
    viewportResync = false;
    viewportVersion = message.viewportVersion;
    viewportTop = message.top;
    if (!opened) return;
    const own = message.viewportId?.startsWith?.(`${viewportClientId}_`);
    const ownLatest = message.viewportId === `${viewportClientId}_${viewportSequence}` && queuedViewport === undefined;
    if (reapply || !canControl() || !own || (ownLatest && followingPeerViewport)) {
      editor?.setViewport(viewportTop);
      followingPeerViewport = !own;
    }
  }
  function sendViewport() {
    viewportTimer = 0;
    if (queuedViewport === undefined || !opened || !canControl()) return;
    const top = queuedViewport;
    queuedViewport = undefined;
    sendBoard({ type: 'board:viewport', top, viewportId: `${viewportClientId}_${++viewportSequence}` });
  }
  function queueViewport(top: number) {
    if (!opened || !online || !canControl()) return;
    followingPeerViewport = false;
    queuedViewport = top;
    if (!viewportTimer) viewportTimer = window.setTimeout(sendViewport, 48);
  }
  function canEdit() {
    return !!room && online && revision >= 0 && canControl() && (!syncing || !!options.companion);
  }
  function clearPreview(id: string) {
    previews.delete(id);
    editor?.setPreview(id, null);
  }
  function clearPreviews() {
    previews.clear();
    editor?.clearPreviews();
  }
  function paintPreview(id: string, item: WhiteboardPreview, student: boolean, source?: string) {
    const at = Date.now();
    for (const [key, value] of previews) if (at - value.at >= previewLifetime) clearPreview(key);
    previews.set(id, { item, student, at, source });
    editor?.setPreview(id, item);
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
    const readonly = !teacher && !studentCanEdit;
    // While rejoining, preserve an unfinished draft until the teacher's
    // permission arrives. No local view actions should outrun that snapshot.
    editor.element.inert = !teacher && online && !permissionReady;
    editor.setEditable(canEdit(), readonly);
    editor.setStatus(!online ? '连接中断，正在重连…'
      : syncing || revision < 0 ? '正在同步演示板…' : readonly ? '老师已将演示板设为只读' : notice);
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
      if (deferredClose) finishClose();
      else nextImage();
      return;
    }
    if (!sendBoard({ type: 'board:edit', requestId: change.requestId, base: change.base,
      ...(change.item ? { item: change.item } : { removeId: change.id }), ...(change.imageData && { imageData: change.imageData }) })) return;
    waitingEdit = change.requestId;
    editTimer = window.setTimeout(() => { waitingEdit = ''; sync(); }, 8000);
  }
  function changeItem(id: string, item?: WhiteboardItem, imageData?: string) {
    if (!teacher && !studentCanEdit) throw new Error('老师已将演示板设为只读。');
    if (!canEdit()) throw new Error('演示板正在同步，请稍后再试。');
    if (pending.length >= 64) throw new Error('正在保存之前的修改，请稍后再试。');
    const base = item?.version ?? (visibleItems().get(id)?.version || 0);
    if (imageData && item?.imageId) images.set(item.imageId, imageData);
    pending.push({ requestId: randomId(), id, base, item, imageData });
    notice = ''; showItems(); status(); pump();
  }
  function finishClose() {
    if (!deferredClose) return;
    const { remote } = deferredClose;
    deferredClose = null;
    options.onClose?.(remote);
  }
  function close(remote = false) {
    if (!opened || (!remote && !canControl())) return;
    if (!remote) {
      clearTimeout(viewportTimer); sendViewport();
      publishPresentation(false);
    }
    opened = false; importAttempt++; editor?.close(); clearPreviews();
    updateLauncher(); launch.setAttribute('aria-expanded', 'false');
    if (!launch.hidden && !remote) launch.focus({ preventScroll: true });
    if (!pending.length) { clearTimeout(takingSnapshot); syncing = false; }
    if (options.onClose) {
      deferredClose = { remote };
      if (!pending.length) finishClose();
    }
  }
  async function open(remote = false) {
    if (!room || opened || (!remote && (!canControl() || (!teacher && !online)))) return;
    const attempt = ++importAttempt;
    deferredClose = null;
    opened = true;
    updateLauncher();
    launch.setAttribute('aria-expanded', 'true');
    if (!remote) publishPresentation(true);
    try {
      if (!editor) {
        const mod = await import(/* webpackChunkName: "share-whiteboard" */ './whiteboard');
        if (attempt !== importAttempt || !opened || !room) return;
        editor = mod.createWhiteboardEditor({
          onEdit: (item, imageData) => changeItem(item.id, item, imageData), onRemove: id => changeItem(id),
          imageUrl: id => images.get(id) || '', onClose: () => close(),
          companion: options.companion,
          onPreview: (previewId, item) => {
            if (canEdit()) sendBoard({ type: 'board:preview', previewId, item });
          },
          onViewport: queueViewport,
          onStudentEditingChange: teacher ? (allowed) => {
            if (!online || !room) return;
            pendingPermission = { studentCanEdit: allowed, permissionId: randomId() };
            editor?.setStudentCanEdit(allowed);
            syncPermission();
          } : undefined,
        });
        document.body.append(editor.element);
      }
      launch.hidden = true; editor.open(); editor.setViewport(viewportTop);
      editor.setStudentCanEdit(pendingPermission?.studentCanEdit ?? studentCanEdit);
      for (const [id, value] of previews) if (Date.now() - value.at < previewLifetime) editor.setPreview(id, value.item);
      failedImages.clear(); showItems(); status(); sync();
    } catch {
      if (attempt !== importAttempt) return;
      if (options.onOpenError) { options.onOpenError(); return; }
      close(remote || !canControl());
      launch.textContent = '重试演示板';
      launch.title = '演示板加载失败，点击重试';
    }
  }
  function pauseWire() {
    clearTimeout(takingSnapshot); clearTimeout(editTimer); clearTimeout(imageTimer); clearTimeout(presentationTimer);
    clearTimeout(permissionTimer); clearTimeout(viewportTimer); viewportTimer = 0; queuedViewport = undefined;
    clearPreviews();
    waitingEdit = ''; waitingImage = ''; syncing = false;
  }
  function reset() {
    pauseWire(); importAttempt++; opened = false; deferredClose = null;
    editor?.destroy(); editor = null;
    pending = []; images.clear(); failedImages.clear(); saved.clear(); revision = -1;
    pendingPresentation = null; teacher = false; presentationVersion = -1; activePresentationId = null;
    pendingPermission = null;
    studentCanEdit = true;
    permissionVersion = -1;
    permissionReady = false;
    viewportVersion = -1; viewportTop = 0; followingPeerViewport = false; viewportResync = true;
    room = null;
    connection = '';
    notice = '';
    updateLauncher();
    launch.textContent = '演示板'; launch.title = '打开演示板，可拖动调整位置'; launch.setAttribute('aria-expanded', 'false');
  }
  function bind(next: Room | null, connected: boolean, isTeacher = !!options.companion) {
    if (disposed) return;
    const key = next && (next.connectionId || next.sessionId);
    if (key && key !== connection) {
      reset(); connection = key; teacher = isTeacher;
    }
    if (room?.sessionId === next?.sessionId && online === connected) return;
    const wasAttached = !!room;
    viewportResync = true;
    room = next; online = connected; pauseWire();
    if (!room) {
      launch.hidden = true;
      if (options.companion) status();
      else if (editor) editor.element.hidden = true;
      // The replacement transport can arrive after its predecessor has retired.
      return;
    }
    if (!options.companion && !launch.isConnected) document.body.append(launch);
    // Ask for current permissions before exposing the button or replaying
    // a student's pending commands on a replacement transport.
    if (!teacher && online) permissionReady = false;
    updateLauncher();
    syncPresentation(); syncPermission();
    if (opened && editor) { if (!wasAttached) editor.open(); editor.element.hidden = false; }
    if (opened && !editor) { opened = false; void open(true); }
    else { status(); sync(); }
  }
  function receive(message: any) {
    if (!room || message.sessionId !== room.sessionId || (message.connectionId && message.connectionId !== connection)) return;
    if (message.type === 'board:presentation'
      || (message.type === 'board:permissions' && Number.isSafeInteger(message.presentationVersion))) {
      receivePresentation(message);
    } else if (message.type === 'board:permissions') {
      receivePermission(message);
    } else if (message.type === 'board:viewport') {
      receiveViewport(message);
    } else if (message.type === 'board:preview') {
      if (!opened || (message.student && (!studentCanEdit || message.permissionVersion < permissionVersion))) return;
      if (typeof message.previewId === 'string') {
        if (message.item) paintPreview(message.previewId, message.item, message.student === true, message.boardSource);
        else if (previews.get(message.previewId)?.source === message.boardSource) clearPreview(message.previewId);
      } else if (Array.isArray(message.points) && !saved.has(message.strokeId)) {
        if (!message.points.length) { clearPreview(message.strokeId); return; }
        const points = message.points as [number, number][];
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        const x = Math.min(...xs), y = Math.min(...ys);
        paintPreview(message.strokeId, { kind: 'stroke', color: message.color, x, y,
          width: Math.max(...xs) - x, height: Math.max(...ys) - y,
          points: points.map(([px, py]) => [px - x, py - y]) }, message.student === true);
      }
    } else if (message.type === 'board:state') {
      if (!Number.isSafeInteger(message.revision) || message.revision < revision || !Array.isArray(message.items)) return;
      receivePermission(message);
      clearTimeout(takingSnapshot); syncing = false; revision = message.revision; saved.clear();
      for (const item of message.items) saved.set(item.id, item);
      // An acknowledged write may have reached the database just before a socket drop.
      // Recognize that write before sending dependent moves or text edits on the new transport.
      const first = pending[0];
      if (first && !waitingEdit) {
        const stored = saved.get(first.id);
        const item = first.item;
        const applied = item ? stored?.version === first.base + 1
          && (Object.keys(item) as Array<keyof WhiteboardItem>).every(key => key === 'version'
            || JSON.stringify(stored[key]) === JSON.stringify(item[key]))
          : !stored;
        if (applied) pending.shift();
      }
      for (const id of images.keys()) if (!saved.has(id) && !pending.some(change => change.id === id)) images.delete(id);
      showItems(); status(); pump(); nextImage();
    } else if (message.type === 'board:changed') {
      const remoteRevision = message.revision;
      if (!Number.isSafeInteger(remoteRevision)) return;
      if (message.item) clearPreview(message.item.id);
      else if (message.removeId) clearPreview(message.removeId);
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
      if (!teacher && message.code === 'BOARD_READ_ONLY') {
        // A denial can beat the broadcast to this socket. Stop retries now,
        // then reconcile against the latest version, including a quick unlock.
        studentCanEdit = false;
        cancelStudentActions();
        updateLauncher();
        status();
        syncPresentation();
        if (opened) sync();
      } else if (message.operation === 'board:visibility' && pendingPresentation?.presentationId === message.presentationId) {
        if (['FORBIDDEN', 'INVALID_BOARD', 'ENDED'].includes(message.code)) {
          pendingPresentation = null; syncPresentation();
        }
      } else if (message.operation === 'board:permissions' && pendingPermission?.permissionId === message.permissionId) {
        if (['FORBIDDEN', 'INVALID_BOARD', 'ENDED'].includes(message.code)) {
          pendingPermission = null; clearTimeout(permissionTimer);
          editor?.setStudentCanEdit(studentCanEdit); notice = message.message || '未能更改学员编辑权限'; status();
        }
      } else if (message.operation === 'board:image') {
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
        sendBoard({ type: 'board:preview', previewId: id, item: null });
        notice = message.message || '未能保存这项修改'; showItems();
        if (!pending.length && deferredClose) finishClose();
        else sync();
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

  launch.addEventListener('pointerdown', e => {
    if (!canControl() || launch.hidden || e.button || !e.isPrimary) return;
    const rect = launch.getBoundingClientRect(); moved = false;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
    try { launch.setPointerCapture(e.pointerId); } catch { drag = null; }
  });
  launch.addEventListener('pointermove', e => {
    if (!canControl() || !drag || e.pointerId !== drag.id) return;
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
    bind, open, isOpen: () => opened, isVisible: () => opened && !!editor && !editor.element.hidden,
    receive, end: (key: string) => { if (key === connection) reset(); },
    destroy() {
      disposed = true; reset(); launch.remove();
      window.removeEventListener('resize', positionLauncher);
      window.visualViewport?.removeEventListener('resize', positionLauncher);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    },
  };
}
