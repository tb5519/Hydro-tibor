// The receiver dates its own short-lived requests. A delayed TCP frame cannot
// look fresh just because it arrived now, even when the two clocks disagree.
export const CAMERA_WINDOW_MS = 250;
const FRESH_MS = 900;
const SPEECH_FRESH_MS = 2500;
const cameraProfiles = [
  { width: 320, height: 180, fps: 5, bytes: 3500 },
  { width: 480, height: 270, fps: 10, bytes: 8000 },
  { width: 640, height: 360, fps: 16, bytes: 22000 },
  { width: 960, height: 540, fps: 25, bytes: 42000 },
];
export class LessonCameraFlow {
  private issued = new Map<number, { at: number; wall: number }>();
  private serial = 0;
  private remoteTicket = -1;
  private remoteAt = -Infinity;
  private remoteWall = -Infinity;
  private remoteLevel = 1;
  private lastPicture = -Infinity;
  private sentAt = -Infinity;
  private adjustedAt = 0;
  private bestAge = Infinity;
  private totalAge = 0;
  private received = 0;
  private level = 1;
  private tagged = false;
  private taggedAudio = false;
  private negotiatingAt = 0;
  private highestSeen = -1;
  private unconfirmed: { seq: number; bytes: number; at: number }[] = [];
  private quickAcknowledgements = 0;
  private acknowledgedBudget = 48000;
  private lastProbe = -Infinity;
  constructor(private now = () => performance.now(), private profiles = cameraProfiles) {}
  setProfiles(profiles: typeof cameraProfiles) {
    if (this.profiles !== profiles) { this.profiles = profiles; this.reset(); }
  }
  reset() {
    this.negotiatingAt = this.now(); this.highestSeen = -1; this.unconfirmed = []; this.lastProbe = -Infinity; this.quickAcknowledgements = 0;
    this.acknowledgedBudget = 48000; this.issued.clear(); this.remoteTicket = -1; this.remoteAt = -Infinity; this.remoteWall = -Infinity;
    this.lastPicture = -Infinity; this.sentAt = -Infinity; this.remoteLevel = 1;
    this.adjustedAt = this.now(); this.bestAge = Infinity; this.totalAge = 0; this.received = 0; this.level = 1; this.tagged = false; this.taggedAudio = false;
  }
  request(send: (seq: number, level: number, seen?: number) => boolean) {
    const now = this.now();
    if (now - this.sentAt < (this.level >= 2 ? 160 : CAMERA_WINDOW_MS)) return;
    for (const [id, request] of this.issued) if (now - request.at > SPEECH_FRESH_MS || Date.now() - request.wall > SPEECH_FRESH_MS) this.issued.delete(id);
    const elapsed = now - this.adjustedAt;
    if (elapsed >= 1200) {
      const fps = this.received * 1000 / elapsed;
      const meanAge = this.totalAge / Math.max(1, this.received);
      // A low-fps webcam or a busy encoder can still deliver fresh, detailed
      // frames. Reduce resolution for actual delay or a stalled stream.
      const slow = this.bestAge > 360 || meanAge > 460 || fps < Math.min(2, this.profiles[this.level].fps * .55);
      if (slow || elapsed >= 3500) {
        if (slow) this.level = Math.max(0, this.level - 1);
        else if (this.bestAge < 240 && meanAge < 300) this.level = Math.min(this.profiles.length - 1, this.level + 1);
        this.received = 0; this.bestAge = Infinity; this.totalAge = 0; this.adjustedAt = now;
      }
    }
    this.sentAt = now;
    const seq = ++this.serial;
    if (send(seq, this.level, this.highestSeen < 0 ? undefined : this.highestSeen)) this.issued.set(seq, { at: now, wall: Date.now() });
  }
  acceptWindow(seq: number, level: number, seen?: number) {
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq <= this.remoteTicket || !Number.isInteger(level) || !this.profiles[level]) return;
    if (typeof seen === 'number' && Number.isSafeInteger(seen) && this.unconfirmed.length && this.unconfirmed[0].seq <= seen) {
      const age = this.now() - this.unconfirmed[0].at;
      this.quickAcknowledgements = age <= 300 ? Math.min(4, this.quickAcknowledgements + 1) : 0;
      const confirmedBytes = this.unconfirmed.reduce((sum, frame) => sum + (frame.seq <= seen ? frame.bytes : 0), 0);
      this.acknowledgedBudget = age <= 300 ? Math.max(48000, Math.min(256000, 24000 + confirmedBytes * 1.8)) : 48000;
      this.unconfirmed = this.unconfirmed.filter(frame => frame.seq > seen);
    }
    this.remoteTicket = seq; this.remoteLevel = level; this.remoteAt = this.now(); this.remoteWall = Date.now();
  }
  nextPicture() {
    const now = this.now();
    // Allow time for a current peer's first window before the legacy fallback.
    if (this.remoteTicket < 0) return now - this.negotiatingAt < 1200 ? null : undefined;
    const requested = this.profiles[this.remoteLevel];
    // A healthy 25 fps camera sends four or five frames before the next
    // acknowledgement. Once several acknowledgements have arrived promptly,
    // allow that interval's frames without mistaking normal batching for loss.
    const frames = this.quickAcknowledgements >= 3 && requested.fps >= 16 ? Math.ceil(requested.fps * .24) + 1 : 4;
    const budget = frames > 4 ? Math.min(this.acknowledgedBudget, requested.bytes * frames) : 48000;
    const busy = this.unconfirmed.length >= frames || this.unconfirmed.reduce((sum, frame) => sum + frame.bytes, 0) >= budget;
    if (busy && (now - this.unconfirmed[0].at < 200 || now - this.lastProbe < 900)) return null;
    const profile = busy ? this.profiles[0] : requested;
    const due = this.lastPicture + 1000 / profile.fps;
    if (now - this.remoteAt > FRESH_MS || Date.now() - this.remoteWall > FRESH_MS || now < due - 7) return null;
    if (busy) this.lastProbe = now;
    // Keep the target cadence through small timer jitter. Never catch up a backlog.
    this.lastPicture = Math.abs(now - due) <= 12 ? due : now;
    return { ticket: this.remoteTicket, profile };
  }
  sent(seq: number, bytes: number) {
    // A lost packet does not hold the window open forever. A later small probe
    // acknowledges the whole prefix when it arrives across the reliable transport.
    if (this.unconfirmed.length >= 12) this.unconfirmed.shift();
    this.unconfirmed.push({ seq, bytes, at: this.now() });
  }
  arrived(seq: number, ticket?: number) {
    if (ticket !== undefined) this.highestSeen = Math.max(this.highestSeen, seq);
  }
  speechTicket() {
    if (this.remoteTicket < 0) return undefined;
    return this.now() - this.remoteAt <= SPEECH_FRESH_MS && Date.now() - this.remoteWall <= SPEECH_FRESH_MS ? this.remoteTicket : null;
  }
  acceptSpeech(ticket?: number) {
    if (ticket === undefined) return !this.taggedAudio;
    const request = this.issued.get(ticket);
    if (!request || this.now() - request.at > SPEECH_FRESH_MS || Date.now() - request.wall > SPEECH_FRESH_MS) return false;
    this.taggedAudio = true; return true;
  }
  fresh(ticket?: number) {
    if (ticket === undefined) return !this.tagged;
    const request = this.issued.get(ticket);
    return !!request && this.now() - request.at <= FRESH_MS && Date.now() - request.wall <= FRESH_MS;
  }
  displayed(ticket?: number) {
    if (ticket === undefined) return;
    const request = this.issued.get(ticket);
    if (!request) return;
    this.tagged = true; this.received++;
    const age = this.now() - request.at;
    this.bestAge = Math.min(this.bestAge, age); this.totalAge += age;
  }
}
