import { findScreenChange } from './screen_scroll';

/** Every strip is a complete JPEG. The receiver publishes one frozen screen
 * only after its strips cover every pixel in order. Dropped strips cannot mix
 * old program text with the next screenshot. */
interface ScreenRect { x: number; y: number; w: number; h: number }
export interface ScreenTile { x: number; y: number; width: number; height: number; base?: number; scroll?: ScreenRect & { dy: number }; extras?: ScreenRect[]; piece?: { y: number; w: number; h: number } }
export interface ScreenPicture { data: string; tile?: ScreenTile }
const ROW_HEIGHT = 144;
const TILE_MAX = 48 * 1024;
const MAX_ASSEMBLY_MS = 20000;

function fit(source: HTMLVideoElement, width: number, height: number) {
  const ratio = Math.min(1, width / source.videoWidth, height / source.videoHeight);
  return { width: Math.max(1, Math.floor(source.videoWidth * ratio)), height: Math.max(1, Math.floor(source.videoHeight * ratio)) };
}

function draw(canvas: HTMLCanvasElement, source: CanvasImageSource, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.getContext('2d')!.drawImage(source, 0, 0, width, height);
}

function difference(a: Uint8ClampedArray | undefined, b: Uint8ClampedArray, width: number) {
  let count = 0, left = width, right = -1, top = 0, bottom = 0;
  const columns = new Uint8Array(width);
  if (a) for (let i = 0; i < b.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) <= 30) continue;
    const pixel = i / 4, x = pixel % width, y = Math.floor(pixel / width);
    if (!count) top = y;
    columns[x] = 1; count++; left = Math.min(left, x); right = Math.max(right, x); bottom = y;
  }
  return { fraction: a ? 4 * count / b.length : 1, left, right, top, bottom, columns };
}

// A blinking selection, autocomplete popup or moving sprite may change many
// pixels within one small area. Keep those edits on the full-resolution path.
export class ScreenMotion {
  private previous?: Uint8ClampedArray;
  private lastBroad = -Infinity;
  private successive = 0;
  private movingUntil = -Infinity;
  constructor(private width: number, private height: number) {}

  observe(sample: Uint8ClampedArray, now: number) {
    const previous = this.previous;
    this.previous = sample;
    if (!previous) return;
    const cells = new Uint16Array(60);
    let changed = 0, occupied = 0;
    const minimum = this.width * this.height * .009;
    for (let y = 0, i = 0; y < this.height; y++) {
      const row = Math.floor(y * 6 / this.height) * 10;
      for (let x = 0; x < this.width; x++, i += 4) {
        if (Math.abs(sample[i] - previous[i]) + Math.abs(sample[i + 1] - previous[i + 1])
          + Math.abs(sample[i + 2] - previous[i + 2]) <= 28) continue;
        changed++;
        if (++cells[row + Math.floor(x * 10 / this.width)] === 4) occupied++;
        if (changed < minimum || occupied < 10) continue;
        this.successive = now - this.lastBroad < 500 ? this.successive + 1 : 1;
        this.lastBroad = now;
        if (this.successive >= 2 || this.active(now)) this.movingUntil = now + 2100;
        return;
      }
    }
  }
  active(now: number) { return now < this.movingUntil; }
}

// The receiver acknowledges screen packets on its own clock; dating those
// acknowledgements locally includes the uplink and the shared downlink.
export class ScreenVideoPacer {
  private pending: { seq: number; at: number; bytes: number }[] = [];
  private nextSend = 0;
  private lastProbe = 0;
  private minimum = Infinity;
  private lastAck = 0;
  private slowAcks = 0;
  private timelyAcks = 0;
  private level = 2;
  private recoverAt = 0;
  private lastUpgrade = -Infinity;
  private recoveryDelay = 4500;
  private bulkLevel = 0;
  private lastBulkAck = -Infinity;

  private congested(now: number, sharp: boolean) {
    if (!sharp && this.level && now - this.lastUpgrade < 9000) this.recoveryDelay = Math.min(45000, this.recoveryDelay * 2);
    this.level = 0; this.timelyAcks = 0; this.bulkLevel = 0;
    this.recoverAt = now + (sharp ? 900 : this.recoveryDelay);
  }

  acknowledged(seen: number, now: number, sharp = false) {
    if (!Number.isSafeInteger(seen)) return;
    const n = this.pending.findLastIndex(frame => frame.seq <= seen) + 1;
    if (!n) return;
    const last = this.pending[n - 1];
    const delay = now - last.at;
    this.minimum = Math.min(delay, this.minimum + (now - this.lastAck) * .012);
    const confirmed = this.pending.slice(0, n);
    const hadData = confirmed.some(frame => frame.bytes >= 1200);
    // A stationary desktop sends a tiny keepalive between the viewer's
    // 160–250 ms feedback ticks. Its time waiting for the next tick does
    // not measure the throughput available to the next full document.
    const feedbackAllowance = sharp && !hadData ? 280 : 125;
    const slow = delay > this.minimum + feedbackAllowance || delay > 400;
    if (sharp && hadData) {
      const bytes = confirmed.reduce((sum, frame) => sum + frame.bytes, 0);
      const duration = Math.max(80, now - confirmed[0].at);
      if (now - this.lastBulkAck > 5000 || slow) this.bulkLevel = 0;
      if (this.level === 2 && !slow && delay <= this.minimum + 95 && bytes >= 18000 && bytes >= duration * 180) {
        this.bulkLevel = Math.min(2, this.bulkLevel + 1);
        this.lastBulkAck = now;
      }
    }
    this.slowAcks = slow ? this.slowAcks + 1 : 0;
    if (delay > this.minimum + 95 || slow) this.timelyAcks = 0;
    else if (hadData) this.timelyAcks++;
    if (this.slowAcks >= 2 || delay > Math.max(500, this.minimum + 300)) this.congested(now, sharp);
    else if (!slow && this.level < 2 && now >= this.recoverAt && (!sharp || this.timelyAcks >= 3)) {
      // Sharp tiles keep identical dimensions when the rate changes. A few
      // acknowledged data-bearing batches can safely probe the next budget
      // without VP8's costly whole-frame reconfiguration and long hold-down.
      this.level++; this.lastUpgrade = now; this.timelyAcks = 0;
      this.recoverAt = now + (sharp ? 1100 : this.recoveryDelay);
      this.nextSend = Math.min(this.nextSend, now);
    } else if (this.level === 2 && now - this.lastUpgrade > 30000) this.recoveryDelay = 4500;
    this.lastAck = now; this.pending.splice(0, n);
  }
  quality(now: number, sharp = false) {
    // A single delayed ACK can include an entire 160–250 ms feedback tick.
    // Stop feeding a real queue immediately; wait for sustained delay or an
    // actual blackout before switching encoder dimensions and sending a key.
    if (this.pending.length && now - this.pending[0].at > Math.max(530, Math.min(350, this.minimum) + 350)) this.congested(now, sharp);
    return this.level;
  }
  idle() {
    // The last video ACK can arrive after the sender has switched to tiles.
    // Its timestamp must not count as a stalled packet on the next scroll.
    this.pending = []; this.slowAcks = 0; this.timelyAcks = 0; this.nextSend = 0; this.bulkLevel = 0;
  }
  sharpLimit(now: number) {
    const level = this.quality(now, true);
    const outstanding = this.pending.reduce((sum, frame) => sum + frame.bytes, 0);
    const ceiling = [13000, 22000, now - this.lastUpgrade < 900 ? 32000 : 64000][level];
    const stale = this.pending.length && now - this.pending[0].at >= 500;
    // A single small retry may outlive its reduced window after a sudden
    // slowdown. Never let it exceed the overall outstanding wire budget.
    const remaining = stale ? Math.min(3800, 64000 - outstanding) : ceiling - outstanding;
    const bulk = now - this.lastBulkAck <= 5000 ? this.bulkLevel : 0;
    const bytes = level === 2 ? [18000, 24000, 32000][bulk] : [3800, 7500][level];
    // Reserve room for every negotiated rectangle and the relay envelope.
    return Math.max(0, Math.min(bytes, remaining - 1536));
  }
  due(now: number, sharp = false) {
    if (now < this.nextSend) return false;
    const level = this.quality(now, sharp);
    const outstanding = this.pending.reduce((sum, p) => sum + p.bytes, 0);
    const windowBytes = sharp ? [13000, 22000, now - this.lastUpgrade < 900 ? 32000 : 64000] : [10000, 18000, 36000];
    if (outstanding < windowBytes[level]) return true;
    // An acknowledgement can be lost; one small live probe allows recovery.
    if (!this.pending.length || now - this.pending[0].at < 500 || now - this.lastProbe < 800) return false;
    if (!sharp) this.lastProbe = now;
    return true;
  }
  sent(seq: number, bytes: number, now: number, sharp = false) {
    if (sharp && this.pending.length && now - this.pending[0].at >= 500) this.lastProbe = now;
    this.pending.push({ seq, at: now, bytes });
    if (!sharp && this.pending.length > 32) this.pending.shift();
    // Include base64 and the envelope. Even a key consumes the next budget,
    // leaving space on the ordered link for speech between screen packets.
    const level = this.quality(now, sharp);
    if (level < 2) {
      const rate = sharp ? [28000, 60000][level] : [14000, 32000][level];
      this.nextSend = now + Math.max(!sharp && level === 0 ? 85 : 0, bytes * 1000 / rate);
    }
  }
}

// The sharp viewer uses a single resolution. A complete, frozen baseline and
// exact differences between the original captures drive all subsequent edits.
function canvasLosslessWebP(canvas: HTMLCanvasElement) {
  const data = canvas.toDataURL('image/webp', 1);
  // Engines without a WebP encoder return a valid PNG for this request.
  // Reuse it rather than serializing a large Safari canvas twice.
  if (data.startsWith('data:image/png;base64,')) return data;
  const header = 'data:image/webp;base64,';
  if (!data.startsWith(header)) return;
  // Some engines accept quality=1 but produce lossy WebP. Canvas encoders
  // may prepend an ICC profile; read chunk headers without copying the image.
  function read(offset: number, count: number) {
    const start = header.length + 4 * Math.floor(offset / 3);
    const end = header.length + 4 * Math.ceil((offset + count) / 3);
    return canvas.ownerDocument.defaultView!.atob(data.slice(start,end)).slice(offset % 3, offset % 3 + count);
  }
  function little(s: string, i: number) {
    return s.charCodeAt(i) + s.charCodeAt(i+1) * 256 + s.charCodeAt(i+2) * 65536 + s.charCodeAt(i+3) * 16777216;
  }
  const riff = read(0,12);
  if (riff.slice(0,4) !== 'RIFF' || riff.slice(8,12) !== 'WEBP') return;
  const end = little(riff,4) + 8;
  if (data.length - header.length !== 4 * Math.ceil(end / 3)) return;
  for (let i = 12; i + 8 <= end;) {
    const chunk = read(i,8), kind = chunk.slice(0,4), length = little(chunk,4), next = i + 8 + length + length % 2;
    if (next > end) return;
    if (kind === 'VP8L') {
      const info = read(i + 8,5);
      const dimensions = little(info,1);
      if (length >= 5 && next === end && info.charCodeAt(0) === 0x2f && dimensions >>> 29 === 0
        && (dimensions & 0x3fff) + 1 === canvas.width && ((dimensions >>> 14) & 0x3fff) + 1 === canvas.height) return data;
      return;
    }
    if (kind === 'VP8X') {
      const flags = read(i+8,1).charCodeAt(0);
      if (i !== 12 || length !== 10 || flags & ~0x30) return;
    } else if (kind !== 'ICCP') return;
    i = next;
  }
}

class SharpScreenEncoder {
  private input = document.createElement('canvas');
  private output = document.createElement('canvas');
  private context = this.input.getContext('2d', { willReadFrequently: true })!;
  private previous?: Uint32Array;
  private previousSeq = -1;
  private current?: Uint32Array;
  private publishPixels?: Uint32Array;
  private x = 0;
  private y = 0;
  private rows = 64;
  private rowHeight = 0;
  private lastSent = -Infinity;
  private fullProbe = -Infinity;
  private canEncodeLossless = true;
  private lastMediaFrame = -1;
  private lastMediaTime = -1;
  private lastRead = -Infinity;
  private lastPresented = -1;
  private atlas?: { canvas: HTMLCanvasElement; tile: ScreenTile; row: number; rows: number; pixels: Uint32Array };

  reset() {
    this.previous = this.current = this.publishPixels = undefined; this.previousSeq = -1; this.atlas = undefined;
    this.lastMediaFrame = this.lastMediaTime = -1; this.lastRead = -Infinity;
  }
  sent(seq: number, now: number) {
    this.lastSent = now;
    if (this.publishPixels) {
      this.previous = this.publishPixels; this.previousSeq = seq; this.publishPixels = undefined;
    }
  }
  private mime = 'image/jpeg';
  private encode(canvas: HTMLCanvasElement, baseline = false) {
    if (this.mime === 'image/png' && this.canEncodeLossless && (baseline || canvas.width * canvas.height >= 64000)) {
      const data = canvasLosslessWebP(canvas);
      this.canEncodeLossless = !!data && data.startsWith('data:image/webp;base64,');
      if (data) return data;
    }
    return canvas.toDataURL(this.mime, .91);
  }
  private drawPatch(area: ScreenRect, extras: ScreenRect[] = []) {
    const width = Math.max(area.w, ...extras.map(r => r.w)), height = extras.reduce((h, r) => h + r.h, area.h);
    const resize = this.output.width !== width || this.output.height !== height;
    if (this.output.width !== width) this.output.width = width;
    if (this.output.height !== height) this.output.height = height;
    const ctx = this.output.getContext('2d')!;
    if (!resize && extras.length) ctx.clearRect(0, 0, width, height);
    ctx.drawImage(this.input, area.x, area.y, area.w, area.h, 0, 0, area.w, area.h);
    let y = area.h;
    for (const r of extras) {
      ctx.drawImage(this.input, r.x, r.y, r.w, r.h, 0, y, r.w, r.h); y += r.h;
    }
  }
  private nextPiece(limit: number): ScreenPicture | undefined {
    const a = this.atlas!;
    const w = a.canvas.width, h = a.canvas.height;
    let rows = Math.min(h - a.row, a.rows);
    while (rows > 0) {
      if (this.output.width !== w) this.output.width = w;
      if (this.output.height !== rows) this.output.height = rows;
      this.output.getContext('2d')!.drawImage(a.canvas, 0, a.row, w, rows, 0, 0, w, rows);
      const data = this.encode(this.output, true);
      if (data.length <= limit) {
        const tile = { ...a.tile, piece: { y: a.row, w, h } };
        a.row += rows; a.rows = Math.max(1, Math.floor(rows * limit / data.length * .95));
        if (a.row === h) { this.publishPixels = a.pixels; this.atlas = undefined; }
        return { data, tile };
      }
      rows = Math.floor(rows * Math.min(.8, limit / data.length * .9));
    }
    // One row of an especially noisy atlas exceeded the budget. Fall back
    // to a baseline, whose rows can also be split horizontally.
    this.atlas = undefined; this.previous = undefined;
  }
  capture(video: HTMLVideoElement, now: number, limit: number, presentedFrame?: number): ScreenPicture | undefined {
    const size = fit(video, 1920, 1080);
    const { width, height } = size;
    if (width !== this.input.width || height !== this.input.height) this.reset();
    const patchLimit = Math.min(limit, 18000);
    if (this.atlas) return this.nextPiece(patchLimit);
    if (!this.current) {
      const counter = video.getVideoPlaybackQuality?.().totalVideoFrames;
      const unchanged = presentedFrame !== undefined ? presentedFrame === this.lastPresented
        : counter > 0 && counter === this.lastMediaFrame && video.currentTime === this.lastMediaTime;
      if (this.previous && unchanged && now - this.lastRead < 350) return;
      this.lastPresented = presentedFrame ?? -1;
      this.lastRead = now; this.lastMediaFrame = counter ?? -1; this.lastMediaTime = video.currentTime;
      draw(this.input, video, width, height);
      const pixels = new Uint32Array(this.context.getImageData(0, 0, width, height).data.buffer);
      // Flat backgrounds and exact repeated colours favour lossless PNG.
      // Read the captured pixels already used for motion matching, avoiding
      // a second full-screen encode merely to select the image format.
      let flat = 0, samples = 0;
      for (let y = 0; y < height; y += 21) for (let x = 0; x + 2 < width; x += 19) {
        const i = y * width + x; samples++; if (pixels[i] === pixels[i + 2]) flat++;
      }
      this.mime = flat > samples * .64 ? 'image/png' : 'image/jpeg';
      // A busy full-HD desktop costs a synchronous full-canvas encode even
      // when it cannot fit on the wire. Estimate from sampled edges, then
      // encode its first useful band immediately. Flat slides still probe.
      const edgeDensity = samples ? 1 - flat / samples : 0;
      const estimate = (n: number) => Math.ceil(n * edgeDensity * .8);
      if (this.previous) {
        const changed = findScreenChange(this.previous, pixels, width, height);
        if (!changed && now - this.lastSent < 360) return;
        // A one-pixel keepalive also identifies the last complete revision
        // if the viewer missed the final edit on an otherwise static page.
        const area = changed || { x: 0, y: 0, w: 1, h: 1 };
        const extras = changed?.extras;
        const patchPixels = (extras || []).reduce((n, r) => n + r.w * r.h, area.w * area.h);
        if ((!extras || extras.reduce((h, r) => h + r.h, area.h) <= 1080) && patchPixels < width * height * .75) {
          this.drawPatch(area, extras);
          const predicted = estimate(patchPixels);
          const data = predicted <= patchLimit || patchPixels < 64000 ? this.encode(this.output) : undefined;
          const tile = { ...size, x: area.x, y: area.y, base: this.previousSeq,
            ...(changed?.scroll && { scroll: changed.scroll }), ...(extras?.length && { extras }) };
          if (data && data.length <= patchLimit) {
            this.publishPixels = pixels;
            return { data, tile };
          }
          const canvas = this.output; this.output = document.createElement('canvas');
          this.atlas = { canvas, tile, row: 0, rows: Math.max(1, Math.floor(canvas.height * patchLimit / (data?.length || predicted) * .9)), pixels };
          return this.nextPiece(patchLimit);
        }
      }
      // A simple slide or vector animation can fit the whole original
      // desktop in a single packet. Back off failed full encodes on photos.
      if (now >= this.fullProbe && (width * height < 64000 || estimate(width * height) <= limit)) {
        const data = this.encode(this.input);
        if (data.length <= limit) {
          this.publishPixels = pixels;
          return { data, tile: { ...size, x: 0, y: 0 } };
        }
        this.fullProbe = now + 1500;
      }
      // File switches, unrelated windows, or a large edit that exceeds one
      // packet are delivered as one native-resolution revision. Keep the
      // source canvas frozen until all strips from this exact capture leave.
      this.current = pixels; this.x = 0; this.y = 0;
    }
    // Whole-width bands reuse repeated letters and whitespace across the
    // page. On a slow connection keep the rows narrow in time, not in width.
    let h = this.x ? this.rowHeight : Math.min(this.rows, height - this.y);
    let w = width - this.x;
    while (w > 0) {
      const area = { x: this.x, y: this.y, w, h };
      this.drawPatch(area);
      const data = this.encode(this.output, true);
      if (data.length <= limit) {
        const tile = { ...size, x: this.x, y: this.y };
        this.rowHeight = h;
        this.rows = Math.max(1, Math.min(216, Math.floor(h * limit / data.length * .95)));
        this.x += w;
        if (this.x === width) { this.x = 0; this.y += h; }
        if (this.y === height) { this.publishPixels = this.current; this.current = undefined; }
        return { data, tile };
      }
      const factor = Math.min(.8, limit / data.length * .9);
      if (!this.x && h > 1) h = Math.max(1, Math.floor(h * factor));
      else w = Math.floor(w * factor);
    }
  }
}

export class ScreenDetailEncoder {
  private sample = document.createElement('canvas');
  private frozen = document.createElement('canvas');
  private output = document.createElement('canvas');
  private thumb = this.sample.getContext('2d', { willReadFrequently: true })!;
  private reference?: Uint8ClampedArray;
  private x = 0;
  private y = 0;
  private stripWidth = 320;
  private assembling = false;
  private batchStarted = 0;
  private compactUntil = 0;
  private base = '';
  private lastBase = -Infinity;
  private nativeProbe = 0;
  private nextRefinement = 0;
  private inFlight: { seq: number; at: number }[] = [];
  private paceUntil = 0;
  private lastSend = 0;
  private motionAt = -Infinity;
  private patchRight = false;
  private lastRepair = -Infinity;
  private completed?: { width: number; height: number; seq: number };
  private nextRevision?: { width: number; height: number; seq: number };

  private sharp?: SharpScreenEncoder;
  constructor(private supportsRepair = false, sharp = false) {
    this.sample.width = 192; this.sample.height = 108;
    if (sharp) this.sharp = new SharpScreenEncoder();
  }
  repair(now: number) {
    if (now - this.lastRepair < 1000) return;
    this.lastRepair = now; this.base = ''; this.reference = undefined; this.assembling = false;
    this.completed = undefined; this.nextRevision = undefined; this.sharp?.reset();
  }
  acknowledged(seen?: number) {
    if (seen === undefined || !Number.isSafeInteger(seen) || !this.inFlight.length || seen < this.inFlight[0].seq) return;
    const now = Date.now();
    if (now - this.inFlight[0].at > 390) this.paceUntil = now + 2200;
    this.inFlight = this.inFlight.filter(frame => frame.seq > seen);
  }
  sent(seq: number, now: number) {
    this.sharp?.sent(seq, now);
    if (this.nextRevision) {
      this.nextRevision.seq = seq; this.completed = this.nextRevision; this.nextRevision = undefined;
    }
    this.lastSend = now;
    this.inFlight.push({ seq, at: now });
    if (this.inFlight.length > 12) this.inFlight.shift();
  }
  private patch(video: HTMLVideoElement, limit: number, area: ReturnType<typeof difference>, sample: Uint8ClampedArray): ScreenPicture | undefined {
    const previous = this.completed;
    if (!previous || area.right < area.left) return;
    const { width, height } = previous;
    // Include the interpolation footprint of the thumbnail. Crop directly
    // from the captured desktop, so a moving cursor or sprite does not read
    // back and compare two million pixels on every frame.
    let leftCell = area.left, rightCell = area.right;
    // A cursor jumping across the display dirties two small islands. Leave
    // the unchanged code between them alone and send the other island next.
    let gap = 0, end = 0, longest = 0;
    for (let x = leftCell; x <= rightCell; x++) {
      if (area.columns[x]) gap = 0;
      else if (++gap > longest) { longest = gap; end = x; }
    }
    const split = rightCell - leftCell > this.sample.width / 3 && longest > (rightCell - leftCell) / 3;
    if (split) {
      this.patchRight = !this.patchRight;
      if (this.patchRight) leftCell = end + 1;
      else rightCell = end - longest;
    }
    const left = Math.max(0, Math.floor((leftCell - 1) * width / this.sample.width));
    const top = Math.max(0, Math.floor((area.top - 1) * height / this.sample.height));
    const right = Math.min(width, Math.ceil((rightCell + 2) * width / this.sample.width));
    const bottom = Math.min(height, Math.ceil((area.bottom + 2) * height / this.sample.height));
    const w = right - left, h = bottom - top;
    if (w * h > width * height / 3) return;
    if (this.output.width !== w) this.output.width = w;
    if (this.output.height !== h) this.output.height = h;
    const sx = video.videoWidth / width, sy = video.videoHeight / height;
    this.output.getContext('2d')!.drawImage(video, left * sx, top * sy, w * sx, h * sy, 0, 0, w, h);
    const data = this.output.toDataURL('image/jpeg', .8);
    if (data.length > limit) return;
    if (split && this.reference) {
      for (let y = area.top; y <= area.bottom; y++) {
        const start = 4 * (y * this.sample.width + leftCell), finish = 4 * (y * this.sample.width + rightCell + 1);
        this.reference.set(sample.subarray(start, finish), start);
      }
    } else this.reference = sample;
    this.nextRevision = { ...previous };
    return { data, tile: { x: left, y: top, width, height, base: previous.seq } };
  }

  private quickFrame(video: HTMLVideoElement, limit: number) {
    for (const width of [1280, 960, 640, 480, 320, 240, 160, 96]) {
      const size = fit(video, width, width * 9 / 16);
      draw(this.output, video, size.width, size.height);
      const data = this.output.toDataURL('image/jpeg', width >= 480 ? .58 : .38);
      if (data.length <= limit) return data;
    }
    return '';
  }

  capture(video: HTMLVideoElement, now: number, limit: number, level: number, presentedFrame?: number): ScreenPicture | undefined {
    // Keep a delayed desktop from competing with speech while the receiver is
    // measuring a new link. A fresh, small probe can recover a lost ACK.
    if (this.sharp) return this.sharp.capture(video, now, Math.min(TILE_MAX, limit), presentedFrame);
    if (now < this.paceUntil) {
      if (now - this.lastSend < 120 || (this.inFlight.length >= 2 && now - this.lastSend < 650)) return;
      level = Math.min(level, 1); limit = Math.min(limit, 8500);
    }
    const native = fit(video, 1920, 1080);
    this.thumb.drawImage(video, 0, 0, this.sample.width, this.sample.height);
    const sample = this.thumb.getImageData(0, 0, this.sample.width, this.sample.height).data;
    const area = difference(this.reference, sample, this.sample.width);
    const changed = area.fraction;
    if (changed > 0) this.motionAt = now;
    // Periodic full refreshes also catch a one-pixel change invisible in
    // the activity thumbnail. Prefer a quiet moment during continuous edits.
    const refreshDue = now >= this.nextRefinement
      && (!this.supportsRepair || now - this.motionAt > 550 || now - this.nextRefinement >= 30000);
    const target = Math.min(TILE_MAX, limit, [6000, 8500, 16000, 22000][level]);
    if (this.completed && changed > 0 && !this.assembling && !refreshDue) {
      // A selection, terminal pane or tooltip can change many thumbnail pixels
      // but still fit in one native-resolution patch. Measure the actual crop.
      const patch = this.patch(video, Math.min(TILE_MAX, limit), area, sample);
      if (patch) return patch;
    }
    // Keep the sharp visible revision during a single large edit. If the
    // desktop changes again while its replacement is being assembled, send
    // a live whole frame so that older, JPEG-only viewers can follow motion.
    if (!this.base || (changed > .035 && (this.assembling || !this.completed))
      || (this.base.length > limit && !this.completed && !this.assembling)) {
      let data = '';
      if (now >= this.nativeProbe) {
        draw(this.output, video, native.width, native.height);
        data = this.output.toDataURL('image/jpeg', .78);
        if (data.length > limit) { data = ''; this.nativeProbe = now + 1500; }
      }
      if (!data) data = this.quickFrame(video, limit);
      if (!data) return;
      this.base = data; this.lastBase = now; this.reference = sample; this.assembling = false; this.completed = undefined;
      this.nextRefinement = now; return { data };
    }
    if (this.assembling && this.frozen.width > 1280 && (level === 0
      || (now - this.batchStarted > 4200 && this.y < this.frozen.height / 3))) {
      this.compactUntil = now + 6500;
      this.assembling = false; this.nextRefinement = now;
    }
    // An ordered link can briefly deliver only expired pictures after its
    // capacity drops. Repeat the baseline during a long refinement so the
    // viewer can recover its reference before the next complete pass.
    if (this.assembling && !this.completed && now - this.lastBase > 950 && this.base.length <= limit) {
      this.lastBase = now; return { data: this.base };
    }
    if (!this.assembling && (changed > 0 || refreshDue)) {
      // Keep small text sharp at the native capture size on a healthy link.
      // The lowest profile uses fewer pixels to complete an update sooner.
      const size = level === 0 || now < this.compactUntil ? fit(video, 1280, 720) : native;
      draw(this.frozen, video, size.width, size.height);
      this.reference = sample; this.x = 0; this.y = 0; this.stripWidth = 320; this.batchStarted = now; this.assembling = true;
    }
    if (!this.assembling) {
      if (now - this.lastBase < 360) return;
      this.lastBase = now;
      if (this.completed) {
        const { width, height, seq } = this.completed;
        this.output.width = this.output.height = 1;
        this.output.getContext('2d')!.drawImage(video, 0, 0, video.videoWidth / width, video.videoHeight / height, 0, 0, 1, 1);
        this.nextRevision = { ...this.completed };
        return { data: this.output.toDataURL('image/jpeg', .78), tile: { x: 0, y: 0, width, height, base: seq } };
      }
      if (this.base.length <= limit) return { data: this.base };
      return;
    }
    const { width, height } = this.frozen;
    const left = width - this.x;
    const h = Math.min(ROW_HEIGHT, height - this.y);
    let w = Math.min(left, this.stripWidth);
    while (w > 0) {
      this.output.width = w; this.output.height = h;
      this.output.getContext('2d')!.drawImage(this.frozen, this.x, this.y, w, h, 0, 0, w, h);
      const data = this.output.toDataURL('image/jpeg', level === 0 || now < this.compactUntil ? .6 : .78);
      if (data.length <= target) {
        const tile = { x: this.x, y: this.y, width, height };
        this.stripWidth = Math.min(width, Math.max(32, Math.floor(w * target / data.length * .93)));
        this.x += w;
        if (this.x === width) { this.x = 0; this.y += h; }
        if (this.y === height) {
          this.assembling = false; this.nextRefinement = now + 7500;
          this.nextRevision = { width, height, seq: 0 };
        }
        return { data, tile };
      }
      w = Math.floor(w * Math.min(.7, target / data.length * .9));
    }
  }
}

export class ScreenDetailReceiver {
  private frame?: { canvas: HTMLCanvasElement; at: number; x: number; y: number; rowHeight: number; queued: number; work: Promise<void> };
  private published?: { canvas: HTMLCanvasElement; seq: number };
  private patchAtlas?: { key: string; canvas: HTMLCanvasElement; row: number };
  private patches = Promise.resolve();
  private pendingPatches = 0;
  private sharpQueue = { count: 0, bytes: 0 };
  private generation = 0;
  needsBaseline = false;
  constructor(private display: (canvas: HTMLCanvasElement | null) => void) {}
  clear(keepDisplayed = false) {
    this.generation++; this.frame = undefined; this.published = undefined; this.patchAtlas = undefined;
    this.patches = Promise.resolve(); this.pendingPatches = 0; this.needsBaseline = false;
    this.sharpQueue = { count: 0, bytes: 0 };
    if (!keepDisplayed) this.display(null);
  }
  receive(tile: ScreenTile, data: string, fresh: () => boolean, decoded: (presented: boolean) => void, seq = 0, sharp = false) {
    const { x, y, width, height } = tile;
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 1 || height < 1 || width > 1920 || height > 1080
      || x < 0 || y < 0 || x >= width || y >= height || data.length > TILE_MAX) return;
    if ((tile.scroll || tile.extras || tile.piece) && (!sharp || tile.base === undefined)) return;
    // An ordered connection can release many tiny text strips in one task.
    // Let those cross a feedback interval while retaining the previous worst
    // case byte bound for pending images, shared by baselines and patches.
    const queue = this.sharpQueue;
    if (sharp && (queue.count >= 24 || queue.bytes + data.length > 8 * TILE_MAX)) {
      if (tile.base === undefined) this.frame = undefined;
      this.needsBaseline = true; return;
    }
    function account(work: Promise<void>) {
      if (!sharp) return work;
      queue.count++; queue.bytes += data.length;
      return work.finally(() => { queue.count--; queue.bytes -= data.length; });
    }
    if (tile.base !== undefined) {
      if (!sharp && this.pendingPatches >= 8) { this.needsBaseline = true; return; }
      if (!Number.isSafeInteger(tile.base) || tile.base < 0 || tile.base >= seq) return;
      const generation = this.generation;
      this.pendingPatches++;
      const assembly = this.frame?.work;
      this.patches = account(this.patches.then(async () => {
        if (assembly) await assembly;
        const prior = this.published;
        if (generation !== this.generation) return;
        if (!prior || prior.seq !== tile.base || !fresh() || width !== prior.canvas.width || height !== prior.canvas.height) {
          this.needsBaseline = true; return;
        }
        const image = document.createElement('img'); image.src = data; await image.decode();
        if (generation !== this.generation || prior !== this.published) return;
        if (!fresh() || !image.naturalWidth || !image.naturalHeight) { this.needsBaseline = true; return; }
        let source: HTMLImageElement | HTMLCanvasElement = image;
        let sw = image.naturalWidth, sh = image.naturalHeight;
        const part = tile.piece;
        if (part) {
          if (![part.y,part.w,part.h].every(Number.isSafeInteger) || part.w < 1 || part.w > 1920
            || part.h < 1 || part.h > 1080 || part.y < 0 || sw !== part.w || part.y + sh > part.h) {
            this.patchAtlas = undefined; this.needsBaseline = true; return;
          }
          const key = JSON.stringify([tile.base, x, y, width, height, tile.scroll, tile.extras, part.w, part.h]);
          if (part.y === 0) {
            const canvas = document.createElement('canvas'); canvas.width = part.w; canvas.height = part.h;
            this.patchAtlas = { key, canvas, row: 0 };
          }
          const a = this.patchAtlas;
          if (!a || a.key !== key || a.row !== part.y) { this.patchAtlas = undefined; this.needsBaseline = true; return; }
          a.canvas.getContext('2d')!.drawImage(image, 0, part.y); a.row += sh;
          if (a.row !== part.h) { decoded(false); return; }
          this.patchAtlas = undefined; source = a.canvas; sw = part.w; sh = part.h;
        } else this.patchAtlas = undefined;
        const ctx = prior.canvas.getContext('2d')!;
        const { scroll, extras } = tile;
        if (scroll) {
          const inside = (r: ScreenRect) => [r.x, r.y, r.w, r.h].every(Number.isSafeInteger)
            && r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= width && r.y + r.h <= height;
          const band = Math.abs(scroll.dy);
          if (!inside(scroll) || !Number.isSafeInteger(band) || !band || band >= scroll.h
            || (extras && (!Array.isArray(extras) || extras.length > 16 || !extras.every(inside)))
            || x !== scroll.x || y !== (scroll.dy > 0 ? scroll.y : scroll.y + scroll.h - band)
            || sw !== Math.max(scroll.w, ...(extras || []).map(r => r.w))
            || sh !== (extras || []).reduce((h, r) => h + r.h, band)) {
            this.needsBaseline = true; return;
          }
          // Canvas self-copies snapshot the source before overlapping pixels
          // are overwritten. All crops are already decoded and validated.
          const from = scroll.y + Math.max(0, -scroll.dy), to = scroll.y + Math.max(0, scroll.dy);
          ctx.drawImage(prior.canvas, scroll.x, from, scroll.w, scroll.h - band, scroll.x, to, scroll.w, scroll.h - band);
          ctx.drawImage(source, 0, 0, scroll.w, band, x, y, scroll.w, band);
          let row = band;
          for (const r of extras || []) {
            ctx.drawImage(source, 0, row, r.w, r.h, r.x, r.y, r.w, r.h); row += r.h;
          }
        } else {
          if (extras || x + sw > width || y + sh > height) { this.needsBaseline = true; return; }
          ctx.drawImage(source, x, y);
        }
        prior.seq = seq; decoded(true);
      }).catch(() => { if (generation === this.generation) this.needsBaseline = true; })
        .finally(() => { if (generation === this.generation) this.pendingPatches--; }));
      return;
    }
    if (!x && !y) {
      this.needsBaseline = false;
      this.patchAtlas = undefined;
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      this.frame = { canvas, at: Date.now(), x: 0, y: 0, rowHeight: 0, work: Promise.resolve(), queued: 0 };
    }
    const frame = this.frame;
    if (!frame) { this.needsBaseline = true; return; }
    if (width !== frame.canvas.width || height !== frame.canvas.height || Date.now() - frame.at > MAX_ASSEMBLY_MS || (!sharp && frame.queued >= 8)) {
      this.frame = undefined; this.needsBaseline = true; return;
    }
    frame.queued++;
    frame.work = account(frame.work.then(async () => {
      if (frame !== this.frame) return;
      if (!fresh() || x !== frame.x || y !== frame.y) { this.frame = undefined; this.needsBaseline = true; return; }
      const image = document.createElement('img'); image.src = data; await image.decode();
      if (frame !== this.frame) return;
      const w = image.naturalWidth; const h = image.naturalHeight;
      const whole = !x && !y && w === width && h === height;
      const correctHeight = sharp ? h > 0 && y + h <= height && (!x || frame.rowHeight === h) : h === Math.min(ROW_HEIGHT, height - y);
      if (!fresh() || !w || x + w > width || (!whole && !correctHeight)) {
        this.frame = undefined; this.needsBaseline = true; return;
      }
      frame.canvas.getContext('2d')!.drawImage(image, x, y);
      frame.at = Date.now(); frame.rowHeight = h;
      frame.x += w;
      if (frame.x === width) { frame.x = 0; frame.y += h; }
      const presented = frame.y === height;
      if (presented) { this.frame = undefined; this.published = { canvas: frame.canvas, seq }; this.display(frame.canvas); }
      decoded(presented);
    }).catch(() => { if (this.frame === frame) { this.frame = undefined; this.needsBaseline = true; } }).finally(() => { frame.queued--; }));
  }
}
