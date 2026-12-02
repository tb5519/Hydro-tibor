// The assistant uses the classroom picker, encoder and viewer. The presence
// connection delivers credentials only for the two tabs selected by the server.
import { createTeacherScreen } from '../lesson/teacher_screen';
import type { createLessonTrtc, TrtcTicket } from '../lesson/trtc';

export function createAssistantDesktop(teacher: boolean, onEnd: () => void, onError: (message: string) => void,
  renewTicket: () => void, getSdk?: () => Promise<any>) {
  let cloud: ReturnType<typeof createLessonTrtc> | null = null;
  let disposed = false; let captured = false; let epoch = 0;
  let wanted: TrtcTicket | null = null;
  let closing: Promise<void> = Promise.resolve();
  let retry = 0; let delay = 3000; let online = false;
  function retryEntry() {
    if (disposed || retry || !wanted) return;
    retry = window.setTimeout(() => {
      retry = 0;
      if (!disposed && wanted) renewTicket();
    }, delay);
    delay = Math.min(30000, delay * 2);
  }
  const view = createTeacherScreen(document, () => {
    if (disposed || !teacher) return;
    if (view.track) captured = true;
    else if (captured) { captured = false; onEnd(); }
  }, () => {}, (gesture) => {
    if (gesture) void cloud?.resumePlayback().catch(() => {});
    void cloud?.retryRemoteScreen().catch(() => {});
    if (!online || gesture) renewTicket();
  }, teacher ? undefined : onEnd);
  view.enable(teacher);
  if (!teacher) view.receive(true);

  function pause() {
    ++epoch; wanted = null; online = false; clearTimeout(retry); retry = 0; delay = 3000;
    const old = cloud; cloud = null;
    if (old) closing = old.dispose().catch(() => {});
    view.available(false); view.blocked(false);
  }
  async function join(ticket: TrtcTicket) {
    if (disposed || !ticket) return;
    wanted = ticket;
    const version = epoch;
    try {
      if (!cloud) {
        const [{ createLessonTrtc }] = await Promise.all([
          import(/* webpackChunkName: "lesson-controls" */ '../lesson/trtc'), closing,
        ]);
        if (disposed || epoch !== version || wanted !== ticket) return;
        cloud = createLessonTrtc({
          screenPublisher: 'teacher',
          onConnection(state) {
            if (disposed || epoch !== version) return;
            online = state === 'connected';
            if (online) { clearTimeout(retry); retry = 0; delay = 3000; }
          },
          onRemoteVideo(kind, value) { if (!disposed && epoch === version && !teacher && kind === 'screen') view.available(value); },
          onAutoplayBlocked(value, kind) { if (!disposed && epoch === version && !teacher && kind === 'screen') view.blocked(value); },
          onError(error) { if (!disposed && epoch === version) onError(error.message); },
        }, getSdk);
        await cloud.setRemoteAudioMuted(true);
      }
      if (disposed || epoch !== version || wanted !== ticket) return;
      const client = cloud;
      if (teacher) await client.setScreen(view.track);
      else await client.setRemoteView('screen', view.host);
      if (disposed || epoch !== version || wanted !== ticket) return;
      await client.join(ticket);
    } catch {
      if (!disposed && epoch === version && wanted === ticket) {
        onError('整屏分享暂时未连上，正在重试。'); retryEntry();
      }
    }
  }
  return {
    async select() { await view.toggleCapture(); return !!view.track; },
    get live() { return view.track?.readyState === 'live'; },
    get error() { return view.error; },
    join, pause,
    dispose() { if (disposed) return; disposed = true; pause(); view.dispose(); },
  };
}
