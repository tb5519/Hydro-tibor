/** Every strip is a complete JPEG. The receiver publishes one frozen screen
 * only after its strips cover every pixel in order. Dropped strips cannot mix
 * old program text with the next screenshot. */
export interface ScreenTile { x: number; y: number; width: number; height: number; base?: number }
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

// The receiver acknowledges screen packets on its own clock; dating those
// acknowledgements locally includes the uplink and the shared downlink.
export class ScreenVideoPacer {
  private pending: { seq: number; at: number; bytes: number }[] = [];
  private weakUntil = 0;
  private nextSend = 0;
  private lastProbe = 0;
  private minimum = Infinity;
  private lastAck = 0;

  acknowledged(seen: number, now: number) {
    if (!Number.isSafeInteger(seen)) return;
    const n = this.pending.findLastIndex(frame => frame.seq <= seen) + 1;
    if (!n) return;
    const last = this.pending[n - 1];
    const delay = now - last.at;
    this.minimum = Math.min(delay, this.minimum + (now - this.lastAck) * .012);
    if (delay > this.minimum + 125 || delay > 400) this.weakUntil = now + 5500;
    this.lastAck = now; this.pending.splice(0, n);
  }
  weak(now: number) {
    if (this.pending.length && now - this.pending[0].at > 410) this.weakUntil = now + 5500;
    return now < this.weakUntil;
  }
  due(now: number) {
    if (now < this.nextSend) return false;
    const weak = this.weak(now);
    const outstanding = this.pending.reduce((sum, p) => sum + p.bytes, 0);
    if (outstanding < (weak ? 10000 : 36000)) return true;
    // An acknowledgement can be lost; one small live probe allows recovery.
    if (!this.pending.length || now - this.pending[0].at < 500 || now - this.lastProbe < 800) return false;
    this.lastProbe = now; return true;
  }
  sent(seq: number, bytes: number, now: number) {
    this.pending.push({ seq, at: now, bytes });
    if (this.pending.length > 32) this.pending.shift();
    // Include base64 and the envelope. Even a key consumes the next budget,
    // leaving space on the ordered link for speech between screen packets.
    if (this.weak(now)) this.nextSend = now + Math.max(85, bytes * 1000 / 14000);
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

  constructor(private supportsRepair = false) { this.sample.width = 192; this.sample.height = 108; }
  repair(now: number) {
    if (now - this.lastRepair < 1000) return;
    this.lastRepair = now; this.base = ''; this.reference = undefined; this.assembling = false; this.completed = undefined;
  }
  acknowledged(seen?: number) {
    if (seen === undefined || !Number.isSafeInteger(seen) || !this.inFlight.length || seen < this.inFlight[0].seq) return;
    const now = Date.now();
    if (now - this.inFlight[0].at > 390) this.paceUntil = now + 2200;
    this.inFlight = this.inFlight.filter(frame => frame.seq > seen);
  }
  sent(seq: number, now: number) {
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

  capture(video: HTMLVideoElement, now: number, limit: number, level: number): ScreenPicture | undefined {
    // Keep a delayed desktop from competing with speech while the receiver is
    // measuring a new link. A fresh, small probe can recover a lost ACK.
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
    if (this.completed && changed > 0 && changed <= .035 && !this.assembling && !refreshDue) {
      const patch = this.patch(video, Math.min(TILE_MAX, limit), area, sample);
      if (patch) return patch;
    }
    // Simple slides and code still use single frames at the full motion rate.
    // Large JPEGs are never put onto the speech connection in one operation.
    if (!this.completed && !this.assembling && now >= this.nativeProbe) {
      draw(this.output, video, native.width, native.height);
      const data = this.output.toDataURL('image/jpeg', .78);
      if (data.length <= limit) {
        this.assembling = false; this.base = ''; this.reference = undefined; this.completed = undefined;
        return { data };
      }
      this.nativeProbe = now + 1500;
    }
    if (!this.base || changed > .035 || (this.base.length > limit && !this.completed)) {
      const data = this.quickFrame(video, limit);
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
  private frame?: { canvas: HTMLCanvasElement; at: number; x: number; y: number; queued: number; work: Promise<void> };
  private published?: { canvas: HTMLCanvasElement; seq: number };
  private patches = Promise.resolve();
  private pendingPatches = 0;
  private generation = 0;
  needsBaseline = false;
  constructor(private display: (canvas: HTMLCanvasElement | null) => void) {}
  clear() {
    this.generation++; this.frame = undefined; this.published = undefined;
    this.patches = Promise.resolve(); this.pendingPatches = 0; this.needsBaseline = false; this.display(null);
  }
  receive(tile: ScreenTile, data: string, fresh: () => boolean, decoded: () => void, seq = 0) {
    const { x, y, width, height } = tile;
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 1 || height < 1 || width > 1920 || height > 1080
      || x < 0 || y < 0 || x >= width || y >= height || data.length > TILE_MAX) return;
    if (tile.base !== undefined) {
      if (this.pendingPatches >= 8) { this.needsBaseline = true; return; }
      if (!Number.isSafeInteger(tile.base) || tile.base < 0 || tile.base >= seq) return;
      const generation = this.generation;
      this.pendingPatches++;
      const assembly = this.frame?.work;
      this.patches = this.patches.then(async () => {
        if (assembly) await assembly;
        const prior = this.published;
        if (generation !== this.generation) return;
        if (!prior || prior.seq !== tile.base || !fresh() || width !== prior.canvas.width || height !== prior.canvas.height) {
          this.needsBaseline = true; return;
        }
        const image = document.createElement('img'); image.src = data; await image.decode();
        if (generation !== this.generation || prior !== this.published || !fresh()
          || !image.naturalWidth || !image.naturalHeight || x + image.naturalWidth > width || y + image.naturalHeight > height) return;
        prior.canvas.getContext('2d')!.drawImage(image, x, y); prior.seq = seq; decoded();
      }).catch(() => {}).finally(() => { if (generation === this.generation) this.pendingPatches--; });
      return;
    }
    if (!x && !y) {
      this.needsBaseline = false;
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      this.frame = { canvas, at: Date.now(), x: 0, y: 0, work: Promise.resolve(), queued: 0 };
    }
    const frame = this.frame;
    if (!frame) { this.needsBaseline = true; return; }
    if (width !== frame.canvas.width || height !== frame.canvas.height || Date.now() - frame.at > MAX_ASSEMBLY_MS || frame.queued >= 8) {
      this.frame = undefined; this.needsBaseline = true; return;
    }
    frame.queued++;
    frame.work = frame.work.then(async () => {
      if (frame !== this.frame) return;
      if (!fresh() || x !== frame.x || y !== frame.y) { this.frame = undefined; this.needsBaseline = true; return; }
      const image = document.createElement('img'); image.src = data; await image.decode();
      if (frame !== this.frame) return;
      const w = image.naturalWidth; const h = image.naturalHeight;
      if (!fresh() || !w || x + w > width || h !== Math.min(ROW_HEIGHT, height - y)) { this.frame = undefined; return; }
      frame.canvas.getContext('2d')!.drawImage(image, x, y);
      frame.x += w;
      if (frame.x === width) { frame.x = 0; frame.y += h; }
      if (frame.y === height) { this.frame = undefined; this.published = { canvas: frame.canvas, seq }; this.display(frame.canvas); }
      decoded();
    }).catch(() => { if (this.frame === frame) { this.frame = undefined; this.needsBaseline = true; } }).finally(() => { frame.queued--; });
  }
}
