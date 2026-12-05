import { restoreDirectDesktop } from './screen_capture';

/** A classroom desktop broadcast. Only a local teacher gesture can acquire the source. */
export function createTeacherScreen(doc: Document, changed: () => void, returnToPage: () => void,
  retryPlayback: (userGesture: boolean) => void, endViewing?: () => void, canDirect?: () => boolean) {
  const button = doc.createElement('button');
  button.type = 'button'; button.dataset.lessonTeacherShare = '';
  const panel = doc.createElement('section'); panel.className = 'lesson-teacher-desktop'; panel.hidden = true;
  panel.dataset.lessonTeacherDesktop = ''; panel.dataset.lessonUi = ''; panel.dataset.liveSharePrivate = '';
  panel.setAttribute('aria-label', '老师分享的整个屏幕');
  const header = doc.createElement('header'); const label = doc.createElement('strong');
  label.textContent = '老师的屏幕';
  const actions = doc.createElement('div'); actions.className = 'lesson-teacher-desktop__actions';
  const original = doc.createElement('button'); original.type = 'button'; original.textContent = '原始大小';
  original.title = '按收到的画面尺寸查看，可滚动阅读小字'; original.setAttribute('aria-pressed', 'false'); original.hidden = true;
  const size = doc.createElement('button'); size.type = 'button'; size.textContent = '收起';
  size.setAttribute('aria-expanded', 'true');
  const viewport = doc.createElement('div'); viewport.className = 'lesson-teacher-desktop__viewport';
  const host = doc.createElement('div'); host.className = 'lesson-teacher-desktop__video';
  const waiting = doc.createElement('div'); waiting.className = 'lesson-teacher-desktop__waiting';
  const message = doc.createElement('span'); message.setAttribute('role', 'status');
  const retry = doc.createElement('button'); retry.type = 'button'; retry.textContent = '重新连接画面';
  waiting.append(message, retry);
  actions.append(original, size);
  if (endViewing) {
    const leave = doc.createElement('button'); leave.type = 'button'; leave.textContent = '结束观看';
    leave.addEventListener('click', endViewing); actions.append(leave);
  }
  header.append(label, actions); viewport.append(host);
  panel.append(header, viewport, waiting); doc.body.append(panel);
  let stream: MediaStream | null = null;
  let selecting = false; let receiving = false; let available = false; let epoch = 0; let error = '';
  let allowed = false;
  let waitTimer = 0; let retryDelay = 10000; let playbackBlocked = false;
  const win = doc.defaultView!;
  function clearWait() {
    win.clearTimeout(waitTimer); waitTimer = 0; retryDelay = 10000;
  }
  function updatePlayer() {
    const video = host.querySelector('video');
    const playing = video && video.readyState >= 2 && video.videoWidth > 0 && !video.paused;
    original.hidden = !receiving || !playing;
    if (playing && video.videoHeight) {
      host.style.setProperty('--frame-width', video.videoWidth + 'px');
      host.style.setProperty('--frame-height', video.videoHeight + 'px');
    }
    waiting.hidden = !receiving || !!playing;
    if (waiting.hidden) clearWait();
    else if (!waitTimer) {
      waitTimer = win.setTimeout(() => {
        waitTimer = 0; retryDelay = Math.min(60000, retryDelay * 2);
        updatePlayer();
        if (!waiting.hidden && !playbackBlocked) retryPlayback(false);
      }, retryDelay);
    }
    const needsClick = playbackBlocked && available && !playing;
    const delayed = retryDelay > 10000;
    message.textContent = needsClick ? '浏览器暂停了屏幕播放。'
      : delayed ? '还没收到老师的画面，正在重连…' : '正在连接老师的屏幕…';
    retry.textContent = needsClick ? '点击播放老师的屏幕' : '重新连接画面';
    retry.hidden = !needsClick && !delayed;
  }
  retry.addEventListener('click', () => {
    if (!receiving) return;
    clearWait(); retryPlayback(true); updatePlayer();
  });
  // The SDK can announce a stream before attaching its player, and can replace the player on reconnect.
  const players = new win.MutationObserver(updatePlayer);
  players.observe(host, { childList: true, subtree: true });
  for (const event of ['loadeddata', 'playing', 'resize', 'pause', 'emptied', 'error']) host.addEventListener(event, updatePlayer, true);
  function paint() {
    button.title = stream ? '停止分享整屏' : selecting ? '正在选择屏幕…' : '分享整个屏幕';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(!!stream)); button.disabled = selecting || (!allowed && !stream);
    panel.hidden = !receiving;
  }
  function originalSize(value: boolean) {
    panel.classList.toggle('is-original', value);
    original.setAttribute('aria-pressed', String(value));
    original.textContent = value ? '适应窗口' : '原始大小';
    original.title = value ? '在窗口内查看整个屏幕' : '按收到的画面尺寸查看，可滚动阅读小字';
    viewport.scrollLeft = 0; viewport.scrollTop = 0;
  }
  original.addEventListener('click', () => originalSize(!panel.classList.contains('is-original')));
  size.addEventListener('click', () => {
    const compact = panel.classList.toggle('is-compact');
    size.textContent = compact ? '展开' : '收起'; size.setAttribute('aria-expanded', String(!compact));
  });
  function stop() {
    ++epoch; selecting = false;
    const previous = stream; stream = null;
    previous?.getVideoTracks()[0]?.removeEventListener('ended', ended);
    previous?.getTracks().forEach(track => track.stop());
    paint(); if (previous) changed();
  }
  function ended() { stop(); }
  async function toggleCapture() {
    if (stream) { stop(); return; }
    if (!allowed || selecting) return;
    // The Tencent SDK lives in the classroom page and checks the track's window-specific constructor.
    // Call the page's picker during the click even when the controls are in Document PiP.
    const devices = win.navigator.mediaDevices;
    if (!devices?.getDisplayMedia) {
      if (button.ownerDocument !== doc) returnToPage();
      error = '当前窗口无法选择屏幕，请在支持屏幕共享的电脑浏览器中重试。'; changed(); return;
    }
    const request = ++epoch;
    selecting = true; error = ''; paint();
    let picked: MediaStream | null = null;
    try {
      const native = canDirect?.() === true;
      picked = await devices.getDisplayMedia({ audio: false, video: { displaySurface: 'monitor',
        ...(!native && { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 } }),
        frameRate: { ideal: 30, max: 30 } } });
      if (epoch !== request || !allowed) return;
      const video = picked.getVideoTracks()[0]; const surface = video?.getSettings?.().displaySurface;
      if (!video || video.readyState === 'ended' || (surface && surface !== 'monitor')) {
        error = '请再点一次「分享整个屏幕」，并在选择器中选中整块屏幕。'; return;
      }
      if ('contentHint' in video) video.contentHint = 'detail';
      if (native) {
        // The sender also bounds the encoded size if the browser declines constraints.
        try { await restoreDirectDesktop(video); } catch { /* Keep the authorized live source. */ }
        if (epoch !== request || !allowed || video.readyState !== 'live') return;
      }
      stream = picked; picked = null; video.addEventListener('ended', ended);
    } catch (cause) {
      if (epoch === request) {
        const detached = button.ownerDocument !== doc;
        if (detached) returnToPage();
        error = detached ? '请在课堂网页再点一次摄像头开关左边的「分享整个屏幕」。'
          : (cause as Error)?.name === 'NotAllowedError' ? '屏幕共享未开启，需要时可重新选择。'
            : '未能获取屏幕，请检查浏览器和系统的屏幕录制权限后重试。';
      }
    } finally {
      picked?.getTracks().forEach(track => track.stop());
      if (epoch === request) { selecting = false; paint(); changed(); }
    }
  }
  function guardPrivateTab(event: Event) {
    if (selecting || (stream && stream.getVideoTracks().some(track => track.readyState !== 'ended'))) event.preventDefault();
  }
  doc.addEventListener('onebyone:before-private-teacher-tab', guardPrivateTab);
  button.addEventListener('click', toggleCapture);
  paint();
  return {
    button, host, toggleCapture, get track() { return stream?.getVideoTracks()[0] || null; },
    get receiving() { return receiving; }, get error() { return error; },
    enable(value: boolean) { allowed = value; paint(); },
    receive(value: boolean) {
      if (value === receiving) return;
      receiving = value;
      if (!value) available = false;
      if (!value) { originalSize(false); panel.classList.remove('is-compact'); size.textContent = '收起'; size.setAttribute('aria-expanded', 'true'); }
      paint(); updatePlayer(); changed();
    },
    available(value: boolean) { available = value; updatePlayer(); },
    blocked(value: boolean) { playbackBlocked = value; updatePlayer(); },
    reset() { allowed = false; receiving = false; available = false; playbackBlocked = false; error = ''; clearWait(); originalSize(false); panel.classList.remove('is-compact'); size.textContent = '收起'; size.setAttribute('aria-expanded', 'true'); stop(); },
    dispose() {
      doc.removeEventListener('onebyone:before-private-teacher-tab', guardPrivateTab);
      receiving = false; clearWait(); players.disconnect(); stop(); panel.remove();
    },
  };
}
