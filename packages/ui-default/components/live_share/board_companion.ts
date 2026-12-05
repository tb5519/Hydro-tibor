import { createShareWhiteboard } from './whiteboard_session';
import type { createPersonalWhiteboard } from './whiteboard';

interface BoardRoom { sessionId: string; connectionId: string }
interface Choice { login: string; idleSeen?: boolean; roomSeen?: string; accepted?: string }
let installation: { uid: number; login: string; dispose(): void } | undefined;
const randomId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
const validId = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,96}$/.test(value);

export function installBoardCompanion(endpoint: string, uid: number, login: string) {
  if (installation?.uid === uid && installation.login === login) return;
  installation?.dispose();
  const url = new URL(endpoint, location.href);
  if (url.origin !== location.origin) return;
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const key = `onebyone.ipad-board:${uid}`;
  let choice: Choice = { login };
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved && saved.login === login) choice = saved;
  } catch { /* Storage is optional. */ }
  function save() { try { sessionStorage.setItem(key, JSON.stringify(choice)); } catch { /* Keep the decision in memory. */ } }

  const invite = document.createElement('dialog');
  invite.className = 'obo-pad-invite'; invite.dataset.boardCompanionInvite = '';
  invite.dataset.liveSharePrivate = ''; invite.dataset.liveShareUi = '';
  invite.setAttribute('aria-labelledby', 'obo-pad-invite-title');
  invite.setAttribute('aria-describedby', 'obo-pad-invite-detail');
  invite.innerHTML = `<div class="obo-pad-invite__mark" aria-hidden="true"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 7H8a3 3 0 0 0-3 3v14a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3v-7"/><path d="m15 18 2.5-6L25 4.5a2.5 2.5 0 0 1 3.5 3.5L21 15.5 15 18ZM12 22h7"/></svg></div>
    <h2 id="obo-pad-invite-title">在 iPad 上打开演示板？</h2>
    <p id="obo-pad-invite-detail"></p><div class="obo-pad-invite__actions">
    <button type="button" data-board-companion-dismiss>暂不进入</button>
    <button type="button" data-board-companion-join>进入演示板</button></div>`;
  const detail = invite.querySelector('p')!;
  const accept = invite.querySelector<HTMLButtonElement>('[data-board-companion-join]')!;
  const reopen = document.createElement('button');
  reopen.type = 'button'; reopen.className = 'obo-pad-reopen'; reopen.dataset.boardCompanionReopen = '';
  reopen.dataset.liveSharePrivate = ''; reopen.dataset.liveShareUi = ''; reopen.hidden = true;
  document.body.append(invite, reopen);

  let room: BoardRoom | null = null;
  let initialized = false;
  let statusReceived = false;
  let disposed = false;
  let paused = false;
  let socket: WebSocket | null = null;
  let retry = 0;
  let attempts = 0;
  let requested = '';
  let joinTimeout = 0;
  let shared: ReturnType<typeof createShareWhiteboard> | undefined;
  let personal: ReturnType<typeof createPersonalWhiteboard> | undefined;
  let openingPersonal = false;
  let problem = '';
  const localFallback = window.setTimeout(() => {
    initialized = true; refresh();
  }, 4500);
  function send(message: any) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 2 * 1024 * 1024) { socket.close(); return false; }
    try { socket.send(JSON.stringify(message)); return true; } catch { socket.close(); return false; }
  }
  function closeInvite() { if (invite.open) invite.close(); }
  function primaryRoom() { return !!room && document.documentElement.dataset.primaryWhiteboard === room.connectionId; }
  function refresh() {
    const own = primaryRoom();
    const seen = room ? choice.roomSeen === room.connectionId : choice.idleSeen;
    const waiting = !!room && (requested === room.connectionId || choice.accepted === room.connectionId);
    const visible = initialized && !paused && !own && !document.hidden && !shared && !openingPersonal;
    reopen.hidden = !visible || (!personal && (!seen || waiting)) || (!!personal && !room);
    reopen.disabled = waiting;
    reopen.textContent = waiting ? '正在连接课堂演示板…' : room ? (problem && personal ? '重新连接课堂演示板' : '进入课堂演示板') : '打开演示板';
    if (!visible || personal || (seen && !waiting)) { closeInvite(); return; }
    detail.textContent = problem || (room ? '这节课的演示板已就绪。用笔写下的内容会同步给电脑和学员。'
      : statusReceived ? '用笔在个人演示板上写字、画图。内容仅自己可见。' : '正在查找课堂演示板，也可以先在个人演示板上写画。');
    accept.disabled = waiting;
    accept.textContent = waiting ? '正在连接…' : '进入演示板';
    if (!invite.open) invite.showModal();
  }
  function rememberView() {
    choice.idleSeen = true;
    if (room) choice.roomSeen = room.connectionId;
    save();
  }
  function leave() {
    clearTimeout(joinTimeout);
    choice.accepted = ''; requested = ''; rememberView();
    if (shared) { shared.destroy(); shared = undefined; }
    send({ type: 'companion:leave' }); refresh();
  }
  function dismiss() {
    if (requested || choice.accepted) leave();
    rememberView(); refresh();
  }
  async function openPersonal() {
    if (disposed || openingPersonal) return;
    if (shared || requested || choice.accepted) leave();
    openingPersonal = true; closeInvite(); reopen.hidden = true;
    try {
      const { createPersonalWhiteboard: create } = await import(/* webpackChunkName: "share-whiteboard" */ './whiteboard');
      if (disposed) return;
      if (!personal) personal = create(document, String(uid), () => {
        personal?.destroy(); personal = undefined; refresh();
      }, { companion: true });
      choice.idleSeen = true; save(); personal.open();
    } catch {
      if (disposed) return;
      problem = '演示板未能打开，请再试一次。'; choice.idleSeen = false;
    } finally { openingPersonal = false; if (!disposed) refresh(); }
  }
  function join() {
    if (!room) { void openPersonal(); return; }
    problem = '';
    choice.accepted = room.connectionId; save();
    if (!requested) {
      if (send({ type: 'companion:join', connectionId: room.connectionId })) requested = room.connectionId;
      clearTimeout(joinTimeout);
      joinTimeout = window.setTimeout(() => joinFailed('课堂演示板尚未连接，请再试一次。'), 12000);
    }
    refresh();
  }
  function joinFailed(message: string) {
    clearTimeout(joinTimeout);
    requested = ''; choice.accepted = ''; choice.roomSeen = ''; save();
    shared?.destroy(); shared = undefined; problem = message;
    send({ type: 'companion:leave' }); refresh();
  }
  function status(next: BoardRoom | null, joined: boolean) {
    initialized = true; statusReceived = true; attempts = 0; clearTimeout(localFallback);
    if (room && room.connectionId !== next?.connectionId) {
      clearTimeout(joinTimeout);
      shared?.destroy(); shared = undefined; requested = ''; problem = '';
    }
    room = next;
    if (choice.accepted && choice.accepted !== room?.connectionId) { choice.accepted = ''; save(); }
    if (room && choice.accepted === room.connectionId && !primaryRoom()) {
      if (!joined) { if (!requested) join(); }
      else {
        clearTimeout(joinTimeout); requested = '';
        if (!shared) {
          personal?.destroy(); personal = undefined;
          shared = createShareWhiteboard(send, randomId, { companion: true, onClose: leave });
          rememberView();
        }
        shared.bind(room, true);
        if (!shared.isOpen()) void shared.open();
      }
    } else if (joined) send({ type: 'companion:leave' });
    refresh();
  }

  function connect() {
    if (disposed || paused || socket || navigator.onLine === false) return;
    clearTimeout(retry);
    const ws = new WebSocket(url.href);
    socket = ws;
    ws.onmessage = event => {
      if (socket !== ws || disposed || typeof event.data !== 'string') return;
      if (event.data === 'ping') { ws.send('pong'); return; }
      let m: any; try { m = JSON.parse(event.data); } catch { return; }
      if (m?.type === 'companion:status' && (m.room === null || (validId(m.room?.sessionId) && validId(m.room?.connectionId)))) {
        status(m.room, m.joined === true);
      } else if (m?.type === 'error' && requested) {
        joinFailed(m.message || '连接失败，请再试一次。');
      } else if (typeof m?.type === 'string' && m.type.startsWith('board:')) shared?.receive(m);
    };
    ws.onclose = event => {
      if (socket !== ws || disposed) return;
      socket = null; requested = ''; shared?.bind(room, false);
      if (event.code === 4003 || event.code === 1008) { dispose(); return; }
      if (!paused) retry = window.setTimeout(connect, Math.min(15000, 800 * 2 ** Math.min(attempts++, 5)));
      refresh();
    };
  }
  function suspend() {
    paused = true; clearTimeout(retry); clearTimeout(joinTimeout); const old = socket; socket = null; requested = '';
    shared?.bind(room, false); old?.close(); closeInvite(); reopen.hidden = true;
  }
  function wake() { if (!document.hidden && !disposed) { paused = false; connect(); refresh(); } }
  function primaryChanged() {
    if (primaryRoom() && (shared || requested || choice.accepted)) leave();
    else refresh();
  }
  const onPersonal = (event: Event) => { event.preventDefault(); void openPersonal(); };
  invite.querySelector('[data-board-companion-dismiss]')!.addEventListener('click', dismiss);
  accept.addEventListener('click', join);
  invite.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  reopen.addEventListener('click', join);
  const onHide = (event: PageTransitionEvent) => { if (event.persisted) suspend(); else dispose(); };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener('pagehide', onHide);
  window.addEventListener('online', wake);
  window.addEventListener('offline', suspend);
  window.addEventListener('onebyone:primary-board-change', primaryChanged);
  window.addEventListener('onebyone:open-personal-companion', onPersonal);
  // The host also emits this on ordinary refresh. The server's login fingerprint
  // invalidates choices on a genuine login change without erasing them here.
  window.addEventListener('onebyone:session-ended', dispose);
  function dispose() {
    if (disposed) return;
    disposed = true; clearTimeout(localFallback); suspend(); shared?.destroy(); personal?.destroy(); closeInvite(); invite.remove(); reopen.remove();
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('pageshow', wake);
    window.removeEventListener('pagehide', onHide);
    window.removeEventListener('online', wake);
    window.removeEventListener('offline', suspend);
    window.removeEventListener('onebyone:primary-board-change', primaryChanged);
    window.removeEventListener('onebyone:open-personal-companion', onPersonal);
    window.removeEventListener('onebyone:session-ended', dispose);
    installation = undefined;
  }
  installation = { uid, login, dispose };
  connect();
}
