// Keep the browser's echo cancellation and basic suppression. Apply a gentle
// downward expander locally, without buffering speech or running on the UI thread.
export const LESSON_NOISE_PROCESSOR = `
class LessonSpeech extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.gain = 1;
    this.hold = 0;
    this.floor = .002;
    this.attack = 1 - Math.exp(-1 / (sampleRate * .0015));
    this.release = 1 - Math.exp(-1 / (sampleRate * .09));
  }
  process(inputs, outputs) {
    const input = inputs[0]?.[0], out = outputs[0]?.[0];
    if (!input || !out) return true;
    let energy = 0;
    for (let i = 0; i < input.length; i++) energy += input[i] * input[i];
    const rms = Math.sqrt(energy / input.length);
    // Only learn quiet blocks. Bound adaptation so a long explanation never
    // becomes the new noise floor. Quiet syllables get a soft knee, not a mute.
    if (rms < .006) {
      const seconds = rms < this.floor ? .2 : 1.2;
      this.floor += (rms - this.floor) * (1 - Math.exp(-input.length / (sampleRate * seconds)));
    }
    const threshold = Math.max(.0025, Math.min(.006, this.floor * 1.6));
    if (rms > threshold * 2) this.hold = sampleRate * .18;
    const level = Math.max(0, Math.min(1, rms / threshold - 1));
    const target = this.hold > 0 ? 1 : .18 + .82 * level * level * (3 - 2 * level);
    this.hold = Math.max(0, this.hold - input.length);
    const speed = target > this.gain ? this.attack : this.release;
    for (let i = 0; i < input.length; i++) {
      this.gain += (target - this.gain) * speed;
      out[i] = input[i] * this.gain;
    }
    if (!this.ready) { this.ready = true; this.port.postMessage('ready'); }
    return true;
  }
}
registerProcessor('lesson-speech', LessonSpeech);
`;

// Never stop the classroom's device track. Publish the processed track only
// after a live render quantum, and restore the original on any interruption.
export function createLessonNoiseFilter(input: MediaStreamTrack, onChange: (track: MediaStreamTrack | null) => void,
  reserved?: AudioContext) {
  let context = reserved;
  let source: MediaStreamAudioSourceNode | undefined;
  let filter: BiquadFilterNode | undefined;
  let processor: AudioWorkletNode | undefined;
  let output: MediaStreamTrack | undefined;
  let disposed = false;
  let ready = false;
  const timer = window.setTimeout(fail, 3000);
  function dispose() {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(timer);
    if (context) context.onstatechange = null;
    if (processor) {
      processor.onprocessorerror = null;
      processor.port.onmessage = null;
      processor.port.close();
      processor.disconnect();
    }
    source?.disconnect(); filter?.disconnect();
    output?.stop();
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }
  function fail() {
    if (disposed) return;
    dispose();
    onChange(null);
  }
  async function start() {
    context ||= new AudioContext({ latencyHint: 'interactive' });
    if (context.state !== 'running') await context.resume();
    if (disposed) return;
    const url = URL.createObjectURL(new Blob([LESSON_NOISE_PROCESSOR], { type: 'text/javascript' }));
    try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    if (disposed) return;
    if (context.state !== 'running' || input.readyState !== 'live') { fail(); return; }
    context.onstatechange = () => { if (context?.state !== 'running') fail(); };
    source = context.createMediaStreamSource(new MediaStream([input]));
    filter = context.createBiquadFilter();
    filter.type = 'highpass'; filter.frequency.value = 75; filter.Q.value = -3;
    processor = new AudioWorkletNode(context, 'lesson-speech', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1] });
    const destination = context.createMediaStreamDestination();
    output = destination.stream.getAudioTracks()[0];
    output.addEventListener('ended', fail);
    output.addEventListener('mute', fail);
    processor.onprocessorerror = fail;
    processor.port.onmessage = ({ data }) => {
      if (disposed || ready || data !== 'ready') return;
      if (!output || output.readyState !== 'live' || output.muted || context?.state !== 'running') { fail(); return; }
      ready = true; window.clearTimeout(timer); onChange(output);
    };
    source.connect(filter).connect(processor).connect(destination);
  }
  void start().catch(fail);
  return { dispose };
}
