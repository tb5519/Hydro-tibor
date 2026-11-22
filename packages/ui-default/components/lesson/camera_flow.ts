// The receiver dates its own short-lived requests. A delayed TCP frame cannot
// look fresh just because it arrived now, even when the two clocks disagree.
export const CAMERA_WINDOW_MS = 250;
const FRESH_MS = 900;
const SPEECH_FRESH_MS = 2500;
// An established connection can move from Wi-Fi to a slower route without
// closing. Let the observed minimum rise gradually (12 ms per second).
const BASELINE_DRIFT = .012;
const MAX_UNCONFIRMED_FRAMES = 12;
export const CAMERA_TARGET_FPS = 30;
const MAX_NATIVE_FRAMES = 20;
interface PictureTiming { at: number; probe: boolean }
const cameraProfiles = [
  { width: 320, height: 180, fps: 5, bytes: 3500 },
  { width: 480, height: 270, fps: 10, bytes: 8000 },
  { width: 640, height: 360, fps: 16, bytes: 22000 },
  { width: 960, height: 540, fps: CAMERA_TARGET_FPS, bytes: 42000 },
];
export class LessonCameraFlow {
  private issued = new Map<number, { at: number; wall: number }>();
  private serial = 0;
  private remoteTicket = -1;
  private remoteAt = -Infinity;
  private remoteWall = -Infinity;
  private remoteLevel = 1;
  private nativeLevel = 1;
  private candidateLevel = 1;
  private candidateSince = 0;
  private lastPicture = -Infinity;
  private sentAt = -Infinity;
  private adjustedAt = 0;
  private bestAge = Infinity;
  private minimumPictureAge = Infinity;
  private minimumAckAge = Infinity;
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
  private get cameraTransit() {
    return this.profiles === cameraProfiles && Number.isFinite(this.minimumAckAge) ? Math.min(250, this.minimumAckAge) : 0;
  }
  setProfiles(profiles: typeof cameraProfiles) {
    if (this.profiles !== profiles) { this.profiles = profiles; this.reset(); }
  }
  reset() {
    this.negotiatingAt = this.now(); this.highestSeen = -1; this.unconfirmed = []; this.lastProbe = -Infinity; this.quickAcknowledgements = 0;
    this.acknowledgedBudget = 48000; this.issued.clear(); this.remoteTicket = -1; this.remoteAt = -Infinity; this.remoteWall = -Infinity;
    this.lastPicture = -Infinity; this.sentAt = -Infinity; this.remoteLevel = 1; this.nativeLevel = 1; this.candidateLevel = 1; this.candidateSince = this.now();
    this.minimumPictureAge = Infinity; this.minimumAckAge = Infinity;
    this.adjustedAt = this.now(); this.bestAge = Infinity; this.totalAge = 0; this.received = 0; this.level = 1; this.tagged = false; this.taggedAudio = false;
  }
  request(send: (seq: number, level: number, seen?: number) => boolean, promptFeedback = false) {
    const now = this.now();
    if (now - this.sentAt < (promptFeedback ? 140 : this.level >= 2 ? 160 : CAMERA_WINDOW_MS)) return;
    for (const [id, request] of this.issued) if (now - request.at > SPEECH_FRESH_MS || Date.now() - request.wall > SPEECH_FRESH_MS) this.issued.delete(id);
    const elapsed = now - this.adjustedAt;
    if (elapsed >= 1200) {
      const fps = this.received * 1000 / elapsed;
      const meanAge = this.totalAge / Math.max(1, this.received);
      // A low-fps webcam or a busy encoder can still deliver fresh, detailed
      // frames. Reduce resolution for actual delay or a stalled stream.
      // This age includes the receiver's request travelling to the other device,
      // as well as the frame travelling back. Only the excess above a site's
      // observed round trip should act like congestion on an otherwise healthy camera.
      const base = this.profiles === cameraProfiles && Number.isFinite(this.minimumPictureAge)
        ? Math.max(0, Math.min(180, this.minimumPictureAge - 50)) : 0;
      const slow = this.bestAge > 360 + base || meanAge > 460 + base || fps < Math.min(2, this.profiles[this.level].fps * .55);
      if (slow || elapsed >= 3500) {
        if (slow) this.level = Math.max(0, this.level - 1);
        else if (this.bestAge < 240 + base && meanAge < 300 + base) this.level = Math.min(this.profiles.length - 1, this.level + 1);
        if (this.received) this.minimumPictureAge = Math.min(this.bestAge, this.minimumPictureAge + elapsed * BASELINE_DRIFT);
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
      const now = this.now(); const confirmed = this.unconfirmed.filter(frame => frame.seq <= seen);
      const oldestAge = now - confirmed[0].at;
      const newestAge = now - confirmed[confirmed.length - 1].at;
      this.minimumAckAge = Math.min(this.minimumAckAge + (now - this.remoteAt) * BASELINE_DRIFT, newestAge);
      // The oldest picture in one acknowledgement also waited for the next
      // 160–250 ms feedback tick. The youngest gives a closer RTT estimate.
      const transit = this.cameraTransit;
      const timely = oldestAge <= 300 + transit && (this.profiles !== cameraProfiles || newestAge <= transit + 140);
      this.quickAcknowledgements = timely ? Math.min(4, this.quickAcknowledgements + 1) : 0;
      const confirmedBytes = confirmed.reduce((sum, frame) => sum + frame.bytes, 0);
      const cap = this.profiles === cameraProfiles ? 480 * 1024 : 256000;
      // A small timely batch often lands between two larger ones. Let its
      // estimate taper while a late batch immediately restores the small cap.
      const carried = this.profiles === cameraProfiles ? this.acknowledgedBudget * .8 : 0;
      this.acknowledgedBudget = timely
        ? Math.max(48000, carried, Math.min(cap, 24000 + confirmedBytes * (1.8 + transit / 160))) : 48000;
      this.unconfirmed = this.unconfirmed.filter(frame => frame.seq > seen);
    }
    this.remoteTicket = seq; this.remoteLevel = level; this.remoteAt = this.now(); this.remoteWall = Date.now();
  }
  startVideo() {
    // A screen already has live feedback from the preceding JPEG updates.
    this.candidateLevel = this.nativeLevel = this.remoteLevel; this.candidateSince = this.now();
  }
  nextPicture(native = false, countOnSend = false) {
    const now = this.now();
    // Allow time for a current peer's first window before the legacy fallback.
    if (this.remoteTicket < 0) return now - this.negotiatingAt < 1200 ? null : undefined;
    if (native && this.candidateLevel !== this.remoteLevel) {
      this.candidateLevel = this.remoteLevel; this.candidateSince = now;
    }
    // A resolution change requires a whole new keyframe. Absorb a transient
    // queue or feedback spike before switching the native encoder's dimensions.
    if (native && now - this.candidateSince >= 3000) this.nativeLevel = this.candidateLevel;
    const requested = this.profiles[native ? this.nativeLevel : this.remoteLevel];
    // A healthy 25 fps camera sends four or five frames before the next
    // acknowledgement. Once several acknowledgements have arrived promptly,
    // allow that interval's frames without mistaking normal batching for loss.
    const nativeFps = this.profiles === cameraProfiles ? (this.nativeLevel === 0 ? 16 : CAMERA_TARGET_FPS) : requested.fps;
    // Feedback includes both network legs and up to one 250 ms receiver tick.
    // A 12-frame ceiling throttles a 30 fps camera through ordinary RTT jitter.
    const frames = native ? Math.min(MAX_NATIVE_FRAMES, Math.ceil(nativeFps * (.34 + this.cameraTransit / 1000)) + 2)
      : this.quickAcknowledgements >= 3 && requested.fps >= 16
      ? Math.min(MAX_UNCONFIRMED_FRAMES, Math.ceil(requested.fps * (.24 + this.cameraTransit / 1000)) + 1) : 4;
    // Native deltas usually fit in a few kilobytes. Keep a bounded window
    // through one feedback interval without repeatedly reconfiguring the codec.
    const budget = native ? 64 * 1024 : frames > 4 ? Math.min(this.acknowledgedBudget, requested.bytes * frames) : 48000;
    const busy = this.unconfirmed.length >= frames || this.unconfirmed.reduce((sum, frame) => sum + frame.bytes, 0) >= budget;
    if (busy && (now - this.unconfirmed[0].at < 200 || now - this.lastProbe < 900)) return null;
    const profile = busy && !native ? this.profiles[0] : requested;
    const due = this.lastPicture + 1000 / (native ? nativeFps : profile.fps);
    if (now - this.remoteAt > FRESH_MS || Date.now() - this.remoteWall > FRESH_MS || now < due - 7) return null;
    // Keep the target cadence through small timer jitter. Never catch up a backlog.
    const at = Math.abs(now - due) <= 12 ? due : now;
    if (!countOnSend) {
      this.lastPicture = at;
      if (busy) this.lastProbe = now;
    }
    // Sampling a desktop may see the previous decoded frame again. Charge
    // only a capture which produced a packet, allowing the next poll to see
    // the new video frame without spending another entire frame interval.
    return { ticket: this.remoteTicket, profile, timing: countOnSend ? { at, probe: busy } : undefined };
  }
  sent(seq: number, bytes: number, timing?: PictureTiming) {
    const now = this.now();
    if (timing) {
      this.lastPicture = timing.at;
      if (timing.probe) this.lastProbe = now;
    }
    // A lost packet does not hold the window open forever. A later small probe
    // acknowledges the whole prefix when it arrives across the reliable transport.
    if (this.unconfirmed.length >= MAX_NATIVE_FRAMES) this.unconfirmed.shift();
    this.unconfirmed.push({ seq, bytes, at: now });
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
  fresh(ticket?: number, maxAge = FRESH_MS) {
    if (ticket === undefined) return !this.tagged;
    const request = this.issued.get(ticket);
    return !!request && this.now() - request.at <= maxAge && Date.now() - request.wall <= maxAge;
  }
  displayed(ticket?: number) {
    if (ticket === undefined) return;
    const request = this.issued.get(ticket);
    if (!request) return;
    this.tagged = true; this.received++;
    const age = this.now() - request.at;
    this.minimumPictureAge = Math.min(this.minimumPictureAge, age);
    this.bestAge = Math.min(this.bestAge, age); this.totalAge += age;
  }
}

// Only counts and time intervals leave the browser. A sample belongs to one
// visible receiver and one peer connection, across either camera decoder.
export class LessonDisplayStats {
  private start = -1;
  private last = -1;
  private frames = 0;
  private stalls = 0;
  private longest = 0;
  private gapCounted = false;
  reset() {
    this.start = this.last = -1; this.frames = this.stalls = this.longest = 0; this.gapCounted = false;
  }
  private gap(at: number) {
    this.longest = Math.max(this.longest, at - Math.max(this.start, this.last));
    if (at - this.last >= 250 && !this.gapCounted) { this.stalls++; this.gapCounted = true; }
  }
  frame(at: number) {
    if (this.start < 0) this.start = at;
    else this.gap(at);
    this.last = at; this.frames++; this.gapCounted = false;
  }
  sample(at: number) {
    if (this.start < 0 || at - this.start < 25000) return undefined;
    const duration = Math.round(at - this.start);
    if (duration > 90000) { this.reset(); return undefined; }
    this.gap(at);
    const stats = { duration, frames: this.frames, stalls: this.stalls, longest: Math.round(this.longest) };
    if (this.frames === 0) this.reset();
    else { this.start = at; this.frames = this.stalls = this.longest = 0; }
    return stats;
  }
}
