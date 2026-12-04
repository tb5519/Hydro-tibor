type TeacherWindow = Window & { UserContext?: typeof UserContext; UiContext?: typeof UiContext };

const privateTeacherKey = 'onebyone.private-teacher-tab.uid';

/** The marker belongs to this tab and teacher; ordinary login cookies still authorize every request. */
export function isPrivateTeacherTab(win: TeacherWindow = window) {
  const uid = win.UserContext?._id ?? win.UiContext?.liveShare?.uid ?? win.UiContext?.lesson?.uid;
  if (!Number.isSafeInteger(uid) || uid <= 0) return false;
  try { return win.sessionStorage.getItem(privateTeacherKey) === String(uid); } catch { return false; }
}

export function openPrivateTeacherTab(teacherUid: number, win: Window = window): boolean {
  if (!Number.isSafeInteger(teacherUid) || teacherUid <= 0) return false;
  let tab: Window | null = null;
  try {
    // Open during the click. Configure the blank tab before any platform code can claim the lesson.
    const host = win.top || win;
    const domain = host.location.pathname.match(/^\/d\/[^/]+(?:\/|$)/);
    const home = new URL(domain ? domain[0].replace(/\/?$/, '/') : '/', host.location.origin);
    tab = host.open('about:blank', '_blank');
    if (!tab || tab === host) return false;
    tab.opener = null;
    tab.sessionStorage.setItem(privateTeacherKey, String(teacherUid));
    tab.location.replace(home.href);
    host.dispatchEvent(new CustomEvent('onebyone:private-teacher-tab-opened'));
    if (win !== host) win.dispatchEvent(new CustomEvent('onebyone:private-teacher-tab-opened'));
    return true;
  } catch {
    if (tab && tab !== win.top) tab.close();
    return false;
  }
}
