const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function mountLessonCountdown(timestamp: () => number) {
  const root = document.createElement('aside');
  root.className = 'lesson-countdown';
  root.dataset.lessonCountdown = '';
  root.dataset.liveSharePrivate = '';
  root.dataset.liveShareUi = '';
  root.setAttribute('aria-label', '课表下课倒计时');

  const countdown = document.createElement('span');
  countdown.className = 'lesson-countdown__remaining';
  countdown.setAttribute('role', 'timer');
  const schedule = document.createElement('div');
  schedule.className = 'lesson-countdown__schedule';
  const label = document.createElement('span');
  label.textContent = '课表下课';
  const end = document.createElement('time');
  end.title = '课表下课时间（北京时间）';
  schedule.append(label, end);
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'lesson-countdown__drag';
  handle.textContent = '⠿';
  handle.setAttribute('aria-label', '拖动倒计时，或按方向键移动');
  handle.title = '拖动倒计时';
  root.append(countdown, schedule, handle);

  let endAt = NaN;
  let position: { left: number; top: number } | undefined;
  let drag: { id: number; offsetX: number; offsetY: number } | undefined;
  function tick() {
    if (!Number.isFinite(endAt)) return;
    const remaining = Math.max(0, Math.ceil((endAt - timestamp()) / 1000));
    const text = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
    if (countdown.textContent !== text) countdown.textContent = text;
    root.classList.toggle('is-urgent', remaining <= 300);
  }
  function move(left: number, top: number) {
    const margin = 8;
    const { width, height } = root.getBoundingClientRect();
    position = {
      left: Math.max(margin, Math.min(left, window.innerWidth - width - margin)),
      top: Math.max(margin, Math.min(top, window.innerHeight - height - margin)),
    };
    root.style.left = `${position.left}px`;
    root.style.top = `${position.top}px`;
  }
  function fit() {
    if (position && root.isConnected) move(position.left, position.top);
  }
  function stopDrag() {
    drag = undefined;
    root.classList.remove('is-dragging');
  }
  root.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    const bounds = root.getBoundingClientRect();
    drag = { id: event.pointerId, offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top };
    root.classList.add('is-dragging');
    root.setPointerCapture(event.pointerId);
  });
  root.addEventListener('pointermove', (event) => {
    if (drag?.id === event.pointerId) move(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
  });
  root.addEventListener('lostpointercapture', stopDrag);
  handle.addEventListener('keydown', (event) => {
    const offsets: Record<string, [number, number]> = {
      ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16],
    };
    const offset = offsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const { left, top } = root.getBoundingClientRect();
    move(left + offset[0], top + offset[1]);
  });
  window.addEventListener('resize', fit);

  return {
    setEnd(value?: string) {
      const next = typeof value === 'string' ? Date.parse(value) : NaN;
      if (!Number.isFinite(next)) {
        endAt = NaN;
        stopDrag();
        root.remove();
        return;
      }
      if (next !== endAt) {
        endAt = next;
        end.dateTime = new Date(next).toISOString();
        end.textContent = timeFormat.format(next);
      }
      tick();
      if (!root.isConnected) { document.body.append(root); fit(); }
    },
    tick,
    dispose() { window.removeEventListener('resize', fit); root.remove(); },
  };
}
