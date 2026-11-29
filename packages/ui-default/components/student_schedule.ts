interface Lesson {
  title: string;
  startAt: string;
  endAt: string;
  status?: 'scheduled' | 'completed';
}
interface Schedule {
  available: boolean;
  month: string;
  nextLesson: Lesson | null;
  lessons: Lesson[];
}
const timeZone = 'Asia/Shanghai';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
const weekFormat = new Intl.DateTimeFormat('zh-CN', { timeZone, weekday: 'short' });
const firstMonth = '2000-01';
const lastMonth = '2099-12';
const retryDelays = [750, 2500, 8000];

function dayKey(date: Date) {
  const parts = dayFormat.formatToParts(date);
  return ['year', 'month', 'day'].map((key) => parts.find((part) => part.type === key)!.value).join('-');
}
function shiftMonth(month: string, delta: number) {
  const date = new Date(`${month}-01T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return date.toISOString().slice(0, 7);
}
function validLesson(lesson: Lesson) {
  return lesson && typeof lesson.title === 'string' && Date.parse(lesson.startAt) < Date.parse(lesson.endAt);
}

function lessonTimes(lesson: Lesson, relativeTo = dayKey(new Date(lesson.startAt))) {
  const format = (iso: string) => {
    const date = new Date(iso);
    const key = dayKey(date);
    const daysApart = (Date.parse(key) - Date.parse(relativeTo)) / 86400000;
    const prefix = daysApart === 0 ? '' : daysApart === 1 ? '次日 ' : daysApart === -1 ? '前日 ' : `${key.slice(5).replace('-', '/')} `;
    return prefix + timeFormat.format(date);
  };
  return `${format(lesson.startAt)}–${format(lesson.endAt)}`;
}

function initializeSchedule(doc: Document, strip: HTMLElement, card: HTMLButtonElement, dialog: HTMLDialogElement) {
  const win = doc.defaultView!;
  const get = <T extends HTMLElement = HTMLElement>(key: string) => strip.querySelector<T>(`[data-${key}]`)!;
  const grid = get('course-days');
  const agenda = get('course-lessons');
  const status = get('course-status');
  const retry = get('course-retry');
  const body = get('course-body');
  const platformFrame = win.frameElement?.matches('iframe[data-platform-page]') ? win.frameElement : null;
  const today = () => dayKey(new Date());
  let month = today().slice(0, 7);
  let selectedDay = '';
  let currentRequest: AbortController | undefined;
  let retryTimer: number | undefined;
  let retryAttempts = 0;
  let failed = false;
  let active = true;
  let lastSuccessAt = 0;
  let version = 0;
  let data: Schedule | null = null;
  let lessonsByDay = new Map<string, Lesson[]>();

  function drawCard(next: Lesson | null) {
    const date = next && validLesson(next) ? new Date(next.startAt) : null;
    const [year, mm, dd] = (date ? dayKey(date) : today()).split('-');
    get('course-month').textContent = date ? `${Number(mm)}月` : year;
    get('course-day').textContent = date ? dd : `${Number(mm)}月`;
    get('course-label').textContent = date ? `${date.getTime() <= Date.now() ? '正在上课' : '下次上课'} · ${weekFormat.format(date)}` : '我的课表';
    const time = date ? lessonTimes(next!) : '暂无待上课程';
    get('course-time').textContent = time;
    card.setAttribute('aria-label', date
      ? `${get('course-label').textContent}，${Number(mm)}月${Number(dd)}日 ${time}，查看我的课表`
      : '暂无待上课程，查看我的课表');
    card.hidden = false;
    strip.classList.add('has-schedule');
  }

  function showDay(key: string, focus = false) {
    selectedDay = key;
    for (const button of Array.from(grid.querySelectorAll('button'))) {
      const selected = button.dataset.date === key;
      button.setAttribute('aria-pressed', String(selected));
      button.tabIndex = selected ? 0 : -1;
      if (selected && focus) button.focus({ preventScroll: true });
    }
    const date = new Date(`${key}T00:00:00+08:00`);
    const lessons = lessonsByDay.get(key) || [];
    get('course-date').textContent = `${date.toLocaleDateString('zh-CN', { timeZone, month: 'long', day: 'numeric' })} ${weekFormat.format(date)}`;
    agenda.replaceChildren();
    for (const lesson of lessons) {
      const item = doc.createElement('li');
      const time = doc.createElement('strong');
      time.textContent = lessonTimes(lesson, key);
      const title = doc.createElement('span');
      title.textContent = lesson.title;
      item.append(time, title);
      if (lesson.status === 'completed') {
        const completed = doc.createElement('small');
        completed.textContent = '已完课';
        item.append(completed);
      }
      agenda.append(item);
    }
    if (!lessons.length) {
      const empty = doc.createElement('li');
      empty.className = 'is-empty';
      empty.textContent = '这一天没有课程';
      agenda.append(empty);
    }
  }

  function drawMonth(schedule?: Schedule) {
    const start = new Date(`${month}-01T00:00:00Z`);
    const days = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
    lessonsByDay = new Map();
    const last = `${month}-${days}`;
    const lessons = (schedule?.lessons || []).filter(validLesson).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    for (const lesson of lessons) {
      const from = dayKey(new Date(lesson.startAt));
      const to = dayKey(new Date(Date.parse(lesson.endAt) - 1));
      if (from > last || to < `${month}-01`) continue;
      const firstDay = from.slice(0, 7) === month ? Number(from.slice(8)) : 1;
      const lastDay = to.slice(0, 7) === month ? Number(to.slice(8)) : days;
      for (let d = firstDay; d <= lastDay; d++) {
        const key = `${month}-${String(d).padStart(2, '0')}`;
        const items = lessonsByDay.get(key) || [];
        items.push(lesson);
        lessonsByDay.set(key, items);
      }
    }
    const restoreDayFocus = grid.contains(doc.activeElement);
    const currentDay = today();
    grid.replaceChildren();
    for (let d = 1; d <= days; d++) {
      const key = `${month}-${String(d).padStart(2, '0')}`;
      const items = lessonsByDay.get(key) || [];
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.date = key;
      const number = doc.createElement('span');
      number.textContent = String(d);
      if (items.length > 1) {
        const more = doc.createElement('sup');
        more.textContent = `+${items.length - 1}`;
        number.append(more);
      }
      button.append(number);
      if (d === 1) button.style.gridColumnStart = String((start.getUTCDay() + 6) % 7 + 1);
      if (key === currentDay) button.setAttribute('aria-current', 'date');
      if (key < currentDay) button.classList.add('is-past');
      button.setAttribute('aria-label', schedule ? `${key}，${items.length} 节课` : key);
      if (items.length) {
        const range = lessonTimes(items[0], key);
        button.title = items.map((lesson) => lessonTimes(lesson, key)).join('、');
        button.setAttribute('aria-label', `${key}，${items.length} 节课，${button.title}`);
        const event = doc.createElement('small');
        const [startLabel, endLabel] = range.split('–');
        event.append(startLabel, doc.createElement('wbr'), `–${endLabel}`);
        button.append(event);
      }
      grid.append(button);
    }
    const previousSelection = selectedDay;
    const initial = selectedDay.startsWith(month) ? selectedDay
      : Array.from(lessonsByDay.keys()).find((key) => key >= currentDay)
        || (currentDay.startsWith(month) ? currentDay : lessonsByDay.keys().next().value) || `${month}-01`;
    showDay(initial, restoreDayFocus);
    if (!schedule) selectedDay = previousSelection;
    agenda.hidden = !schedule;
    body.setAttribute('aria-busy', String(!schedule));
    status.hidden = true;
    retry.hidden = true;
  }

  function header() {
    get('month-label').textContent = `${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`;
    get<HTMLButtonElement>('month-prev').disabled = month <= firstMonth;
    get<HTMLButtonElement>('month-next').disabled = month >= lastMonth;
  }
  function clearSchedule() {
    data = null;
    selectedDay = '';
    lessonsByDay.clear();
    card.hidden = true;
    strip.classList.remove('has-schedule');
    grid.replaceChildren();
    agenda.replaceChildren();
    for (const key of ['course-month', 'course-day', 'course-time', 'course-date']) get(key).textContent = '';
    get('course-label').textContent = '我的课表';
    card.removeAttribute('aria-label');
    if (dialog.open) dialog.close();
  }
  function cancelRetry() {
    win.clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  function retryHome() {
    if (!active || dialog.open || doc.visibilityState === 'hidden' || retryAttempts >= retryDelays.length) return;
    retryTimer = win.setTimeout(() => {
      retryTimer = undefined;
      if (active && card.isConnected && !dialog.open && doc.visibilityState !== 'hidden') {
        retryAttempts++;
        // load schedules its next retry after a transient failure.
        // eslint-disable-next-line ts/no-use-before-define
        void load(today().slice(0, 7), false, true);
      }
    }, retryDelays[retryAttempts]);
  }
  async function load(target: string, keepVisible = false, automatic = false) {
    cancelRetry();
    if (!automatic) retryAttempts = 0;
    currentRequest?.abort();
    const request = new AbortController();
    const id = ++version;
    currentRequest = request;
    const timeout = win.setTimeout(() => request.abort(), 12000);
    month = target;
    header();
    if (dialog.open && !keepVisible) {
      drawMonth();
      status.textContent = '正在加载课表…';
      status.hidden = false;
    }
    try {
      const endpoint = new URL(card.dataset.courseUrl!, doc.baseURI);
      if (endpoint.origin !== win.location.origin) throw new Error();
      endpoint.searchParams.set('month', target);
      const response = await win.fetch(endpoint.href, {
        credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal: request.signal,
      });
      if (id !== version || !active || !card.isConnected) return;
      if (response.status === 401 || response.status === 403 || response.redirected) {
        failed = false;
        lastSuccessAt = Date.now();
        clearSchedule();
        return;
      }
      if (!response.ok || !/^application\/json/i.test(response.headers.get('Content-Type') || '')) throw new Error();
      const result: Schedule = await response.json();
      if (id !== version || !card.isConnected) return;
      if (typeof result.available !== 'boolean'
        || (result.available && (result.month !== target || !Array.isArray(result.lessons)))) throw new Error();
      failed = false;
      retryAttempts = 0;
      lastSuccessAt = Date.now();
      if (!result.available) {
        clearSchedule();
        return;
      }
      data = result;
      drawCard(data.nextLesson);
      if (dialog.open) drawMonth(data);
    } catch {
      if (id === version && active && card.isConnected) {
        failed = true;
        if (dialog.open) {
          body.setAttribute('aria-busy', 'false');
          status.textContent = '课表暂时无法加载';
          status.hidden = false;
          retry.hidden = false;
        } else retryHome();
      }
    } finally {
      win.clearTimeout(timeout);
      if (currentRequest === request) currentRequest = undefined;
    }
  }

  function refreshOnResume(online = false) {
    if (!active || !card.isConnected || currentRequest || doc.visibilityState === 'hidden') return;
    if (dialog.open && !failed) return;
    if (!failed && Date.now() - lastSuccessAt < 60000) return;
    if (retryTimer !== undefined && !online) return;
    const target = dialog.open ? month : today().slice(0, 7);
    void load(target, dialog.open && data?.month === target);
  }

  card.addEventListener('click', () => {
    const now = today().slice(0, 7);
    dialog.showModal();
    platformFrame?.setAttribute('data-course-dialog-open', '');
    month = now;
    header();
    const cached = data?.month === now;
    if (cached) drawMonth(data!);
    void load(now, cached);
  });
  get('course-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    platformFrame?.removeAttribute('data-course-dialog-open');
    if (!card.hidden) card.focus();
    if (failed && retryTimer === undefined && !currentRequest) retryHome();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
    }
  });
  grid.addEventListener('click', (event) => {
    const key = (event.target as HTMLElement).closest('button')?.dataset.date;
    if (key) showDay(key, true);
  });
  grid.addEventListener('keydown', (event) => {
    const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (!(event.key in offsets)) return;
    event.preventDefault();
    const targetDay = (event.target as HTMLElement).closest('button')?.dataset.date;
    if (!targetDay) return;
    const date = new Date(`${targetDay}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offsets[event.key]);
    const next = date.toISOString().slice(0, 10);
    if (next.startsWith(month)) showDay(next, true);
  });
  get('month-prev').addEventListener('click', () => { void load(shiftMonth(month, -1)); });
  get('month-next').addEventListener('click', () => { void load(shiftMonth(month, 1)); });
  get('month-today').addEventListener('click', () => {
    selectedDay = today();
    void load(selectedDay.slice(0, 7));
  });
  retry.addEventListener('click', () => { void load(month); });
  win.addEventListener('online', () => refreshOnResume(true));
  doc.addEventListener('visibilitychange', () => refreshOnResume());
  win.addEventListener('focus', () => refreshOnResume());
  win.addEventListener('pagehide', () => {
    platformFrame?.removeAttribute('data-course-dialog-open');
    active = false;
    version++;
    cancelRetry();
    currentRequest?.abort();
    currentRequest = undefined;
    failed = false;
    lastSuccessAt = 0;
    clearSchedule();
  });
  win.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      active = true;
      void load(today().slice(0, 7));
    }
  });
  void load(month);
}

export function bindStudentSchedule(doc: Document) {
  const strip = doc.querySelector<HTMLElement>('[data-course-strip]');
  const card = strip?.querySelector<HTMLButtonElement>('[data-course-open]');
  const dialog = strip?.querySelector<HTMLDialogElement>('[data-course-dialog]');
  if (!strip || !card || !dialog || strip.dataset.courseBound) return;
  strip.dataset.courseBound = '1';
  initializeSchedule(doc, strip, card, dialog);
}
