/** A classroom desktop broadcast. Only a local teacher gesture can acquire the source. */
export function createTeacherScreen(doc: Document, changed: () => void, returnToPage: () => void) {
  const button = doc.createElement('button');
  button.type = 'button'; button.className = 'lesson-teacher-share'; button.dataset.lessonTeacherShare = '';
  const panel = doc.createElement('section'); panel.className = 'lesson-teacher-desktop'; panel.hidden = true;
  panel.dataset.lessonTeacherDesktop = ''; panel.dataset.lessonUi = ''; panel.dataset.liveSharePrivate = '';
  panel.setAttribute('aria-label', '老师分享的整个屏幕');
  const header = doc.createElement('header'); const label = doc.createElement('strong');
  label.textContent = '老师的屏幕';
  const size = doc.createElement('button'); size.type = 'button'; size.textContent = '收起';
  const host = doc.createElement('div'); host.className = 'lesson-teacher-desktop__video';
  const waiting = doc.createElement('span'); waiting.className = 'lesson-teacher-desktop__waiting';
  waiting.textContent = '正在连接老师的屏幕…';
  header.append(label, size); panel.append(header, host, waiting); doc.body.append(panel);
  let stream: MediaStream | null = null;
  let selecting = false; let receiving = false; let available = false; let epoch = 0; let error = '';
  let allowed = false;
  function paint() {
    button.textContent = stream ? '停止分享整屏' : selecting ? '正在选择屏幕…' : '分享整个屏幕';
    button.setAttribute('aria-pressed', String(!!stream)); button.disabled = selecting || (!allowed && !stream);
    panel.hidden = !receiving; waiting.hidden = !receiving || available;
  }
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
  button.addEventListener('click', async () => {
    if (stream) { stop(); return; }
    if (!allowed || selecting) return;
    const devices = button.ownerDocument.defaultView?.navigator.mediaDevices;
    if (!devices?.getDisplayMedia) {
      if (button.ownerDocument !== doc) returnToPage();
      error = '当前窗口无法选择屏幕，请在支持屏幕共享的电脑浏览器中重试。'; changed(); return;
    }
    const request = ++epoch;
    selecting = true; error = ''; paint();
    let picked: MediaStream | null = null;
    try {
      picked = await devices.getDisplayMedia({ audio: false, video: { displaySurface: 'monitor',
        width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 30, max: 30 } } });
      if (epoch !== request || !allowed) return;
      const video = picked.getVideoTracks()[0]; const surface = video?.getSettings?.().displaySurface;
      if (!video || video.readyState === 'ended' || (surface && surface !== 'monitor')) {
        error = '请再点一次「分享整个屏幕」，并在选择器中选中整块屏幕。'; return;
      }
      if ('contentHint' in video) video.contentHint = 'detail';
      stream = picked; picked = null; video.addEventListener('ended', ended);
    } catch (cause) {
      if (epoch === request) {
        const detached = button.ownerDocument !== doc;
        if (detached) returnToPage();
        error = detached ? '请在摄像头下方再点一次「分享整个屏幕」，从课堂网页打开系统选择器。'
          : (cause as Error)?.name === 'NotAllowedError' ? '屏幕共享未开启，需要时可重新选择。'
            : '未能获取屏幕，请检查浏览器和系统的屏幕录制权限后重试。';
      }
    } finally {
      picked?.getTracks().forEach(track => track.stop());
      if (epoch === request) { selecting = false; paint(); changed(); }
    }
  });
  paint();
  return {
    button, host, get track() { return stream?.getVideoTracks()[0] || null; },
    get receiving() { return receiving; }, get error() { return error; },
    enable(value: boolean) { allowed = value; paint(); },
    receive(value: boolean) {
      if (value === receiving) return;
      receiving = value;
      if (!value) available = false;
      if (!value) { panel.classList.remove('is-compact'); size.textContent = '收起'; size.setAttribute('aria-expanded', 'true'); }
      paint(); changed();
    },
    available(value: boolean) { available = value; paint(); },
    reset() { allowed = false; receiving = false; available = false; error = ''; panel.classList.remove('is-compact'); size.textContent = '收起'; stop(); },
    dispose() { stop(); panel.remove(); },
  };
}
