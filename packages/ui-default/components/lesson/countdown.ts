const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function mountLessonCountdown(timestamp: () => number) {
  const root = document.createElement('span');
  root.className = 'lesson-countdown';
  root.dataset.lessonCountdown = '';
  root.dataset.liveSharePrivate = '';
  root.dataset.liveShareUi = '';
  root.title = '课表下课时间（北京时间）';

  const countdown = document.createElement('span');
  countdown.className = 'lesson-countdown__remaining';
  countdown.setAttribute('role', 'timer');
  countdown.setAttribute('aria-label', '距离课表下课');
  const schedule = document.createElement('span');
  schedule.className = 'lesson-countdown__schedule';
  const end = document.createElement('time');
  schedule.append(end, ' 下课');
  root.append(countdown, schedule);

  let heading: HTMLElement | undefined;
  let endAt = NaN;
  let reading: { remaining: string; end: string; urgent: boolean } | undefined;
  function tick() {
    if (!Number.isFinite(endAt)) return undefined;
    const seconds = Math.max(0, Math.ceil((endAt - timestamp()) / 1000));
    const text = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    if (reading?.remaining !== text) {
      reading = { remaining: text, end: end.textContent || '', urgent: seconds <= 300 };
      countdown.textContent = text;
      root.classList.toggle('is-long', text.length > 5);
      root.classList.toggle('is-urgent', reading.urgent);
    }
    return reading;
  }
  function render() {
    if (!heading) return;
    heading.hidden = !!reading;
    if (!reading) root.remove();
    else if (!root.parentNode) heading.after(root);
  }
  function setEnd(value?: string) {
    const next = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Object.is(next, endAt)) {
      endAt = next;
      reading = undefined;
      if (Number.isFinite(next)) {
        end.dateTime = new Date(next).toISOString();
        end.textContent = timeFormat.format(next);
      }
    }
    tick();
    render();
  }
  return {
    attach(title: HTMLElement) { heading = title; render(); },
    setEnd,
    tick,
    dispose() { setEnd(); heading = undefined; },
  };
}
