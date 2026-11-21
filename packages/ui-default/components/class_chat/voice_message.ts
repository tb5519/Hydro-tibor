import { decodeVoiceFrame, microphoneError, VoiceAudio, VOICE_FRAME_SAMPLES, VOICE_SAMPLE_RATE } from '../voice_call/audio';
import { mountVoicePermissionGuide, mountVoicePermissionPreview, permissionDenied } from '../voice_call/permission_guide';

const MAX_SECONDS = 60;
const MAX_FRAMES = MAX_SECONDS * VOICE_SAMPLE_RATE / VOICE_FRAME_SAMPLES;

function recordingFile(frames: Uint8Array[]) {
  const length = frames.length * VOICE_FRAME_SAMPLES * 2;
  const bytes = new ArrayBuffer(44 + length); const view = new DataView(bytes);
  const label = (at: number, value: string) => {
    Array.from(value).forEach((char, i) => view.setUint8(at + i, char.charCodeAt(0)));
  };
  label(0, 'RIFF'); view.setUint32(4, length + 36, true); label(8, 'WAVE'); label(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, VOICE_SAMPLE_RATE, true); view.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); label(36, 'data'); view.setUint32(40, length, true);
  let offset = 44;
  for (const frame of frames) for (const sample of frame) {
    // Expand the audio engine's G.711 μ-law samples to universally playable PCM.
    const n = (~sample) & 255;
    const value = (((n & 15) << 3) + 132) * (1 << ((n & 112) >> 4)) - 132;
    view.setInt16(offset, n & 128 ? -value : value, true); offset += 2;
  }
  return new File([bytes], '语音消息.wav', { type: 'audio/wav' });
}

export function mountChatRecorder(root: HTMLElement, onFile: (file: File, durationMs: number) => void, onChange: () => void) {
  const doc = root.ownerDocument; const win = doc.defaultView!;
  const label = doc.createElement('span'); label.setAttribute('role', 'status');
  const start = doc.createElement('button'); start.type = 'button'; start.textContent = '开始录音';
  const finish = doc.createElement('button'); finish.type = 'button'; finish.textContent = '完成录音'; finish.hidden = true;
  const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.textContent = '取消';
  const actions = doc.createElement('div'); actions.className = 'class-chat__record-actions'; actions.append(start, finish, cancel);
  root.append(label, actions); root.hidden = true;
  let phase: 'closed' | 'ready' | 'opening' | 'recording' = 'closed'; let generation = 0;
  let frames: Uint8Array[] = []; let stopTimer = 0;
  const preview = mountVoicePermissionPreview(doc);
  const guide = mountVoicePermissionGuide(doc, {
    heading: '录制语音消息', cancelLabel: () => '取消录音', onCancel: close, onRetry: () => { void record(); },
  });
  const audio = new VoiceAudio({
    onFrame(data) {
      if (phase !== 'recording') return;
      const frame = decodeVoiceFrame(data); if (!frame) return;
      frames.push(frame);
      if (frames.length >= MAX_FRAMES) { complete(); return; }
      if (frames.length % 25 === 0) label.textContent = `正在录音 · ${Math.floor(frames.length / 25)} / ${MAX_SECONDS} 秒`;
    },
    onSetupState(state) {
      if (phase !== 'opening') return;
      if (state === 'microphone-pending') guide.begin();
      else if (state === 'microphone-granted') guide.granted();
    },
    onInputEnded() { complete('麦克风已断开。连接后可重试。'); },
    onError(error) { complete(microphoneError(error)); },
  });
  function ready(copy: string) {
    phase = 'ready'; label.textContent = copy; start.hidden = false; finish.hidden = true; cancel.hidden = false; onChange();
  }
  function open() {
    if (phase !== 'closed') return;
    root.hidden = false; ready('语音消息 · 最长 60 秒'); preview.show(root, actions); start.focus();
  }
  function close() {
    generation++; phase = 'closed'; win.clearTimeout(stopTimer); frames = [];
    audio.stop(); preview.hide(); guide.hide(); root.hidden = true; onChange();
  }
  function complete(error?: string) {
    if (phase !== 'recording') {
      if (error && phase === 'opening') { generation++; audio.stop(); ready(error); }
      return;
    }
    const samples = frames; const durationMs = samples.length * VOICE_FRAME_SAMPLES * 1000 / VOICE_SAMPLE_RATE;
    if (samples.length) { close(); onFile(recordingFile(samples), durationMs); return; }
    generation++; win.clearTimeout(stopTimer); phase = 'ready'; audio.stop(); ready(error || '录音太短，请重新录制。');
  }
  async function record() {
    if (phase !== 'ready') return;
    const attempt = ++generation;
    phase = 'opening'; preview.hide(); label.textContent = '正在开启麦克风…';
    start.hidden = true; finish.hidden = true; onChange();
    try {
      await audio.start();
      if (attempt !== generation || !audio.ready) return;
      if (doc.hidden) {
        audio.stop(); ready('请回到聊天窗口，点击开始录音。'); return;
      }
      frames = []; phase = 'recording'; label.textContent = '正在录音 · 0 / 60 秒'; finish.hidden = false;
      audio.setTransmitting(true); stopTimer = win.setTimeout(() => complete(), MAX_SECONDS * 1000); onChange();
    } catch (error) {
      if (attempt !== generation) return;
      audio.stop(); ready(microphoneError(error));
      if (permissionDenied(error)) guide.blocked(); else guide.hide();
    }
  }
  start.addEventListener('click', () => { void record(); });
  finish.addEventListener('click', () => complete()); cancel.addEventListener('click', close);
  return { open, close, get active() { return phase !== 'closed'; }, onHidden() {
    if (phase === 'recording') complete();
  }, dispose() { close(); guide.dispose(); root.replaceChildren(); } };
}
