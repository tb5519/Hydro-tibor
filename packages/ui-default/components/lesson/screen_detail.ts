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

function difference(a: Uint8ClampedArray | undefined, b: Uint8ClampedArray) {
  if (!a) return 1;
  let changed = 0;
  for (let i = 0; i < b.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) changed++;
  }
  return 4 * changed / b.length;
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
  private completed?: { pixels: Uint32Array; width: number; height: number; seq: number };
  private nextRevision?: { pixels: Uint32Array; width: number; height: number; seq: number };
  private lastPatchProbe = 0;
  constructor() { this.sample.width = 192; this.sample.height = 108; }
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
  private patch(video: HTMLVideoElement, limit: number): ScreenPicture | undefined {
    const previous = this.completed;
    if (!previous) return;
    const { width, height, pixels } = previous;
    draw(this.output, video, width, height);
    const ctx = this.output.getContext('2d')!;
    const next = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
    let left = width, top = height, right = -1, bottom = -1;
    for (let y = 0; y < height; y++) {
      let a = 0, b = width - 1;
      const row = y * width;
      while (a <= b && next[row + a] === pixels[row + a]) a++;
      if (a > b) continue;
      while (b > a && next[row + b] === pixels[row + b]) b--;
      left = Math.min(left, a); right = Math.max(right, b); top = Math.min(top, y); bottom = y;
    }
    if (right < left || (right - left + 1) * (bottom - top + 1) > width * height / 3) return;
    const w = right - left + 1, h = bottom - top + 1;
    const patch = document.createElement('canvas'); patch.width = w; patch.height = h;
    patch.getContext('2d')!.drawImage(this.output, left, top, w, h, 0, 0, w, h);
    const data = patch.toDataURL('image/jpeg', .78);
    if (data.length > limit) return;
    this.nextRevision = { width, height, pixels: next, seq: 0 };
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
    const changed = difference(this.reference, sample);
    const target = Math.min(TILE_MAX, limit, [6000, 8500, 16000, 22000][level]);
    if (this.completed && changed > 0 && changed <= .035 && !this.assembling && now - this.lastPatchProbe >= 120 && now < this.nextRefinement) {
      this.lastPatchProbe = now;
      const patch = this.patch(video, target);
      if (patch) { this.reference = sample; return patch; }
    }
    // Simple slides and code still use single frames at the full motion rate.
    // Large JPEGs are never put onto the speech connection in one operation.
    if (now >= this.nativeProbe) {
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
    if (!this.assembling && (changed > 0 || now >= this.nextRefinement)) {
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
          this.assembling = false; this.nextRefinement = now + 5200;
          const pixels = this.frozen.getContext('2d')!.getImageData(0, 0, width, height).data;
          this.nextRevision = { width, height, pixels: new Uint32Array(pixels.buffer), seq: 0 };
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
  constructor(private display: (canvas: HTMLCanvasElement | null) => void) {}
  clear() {
    this.generation++; this.frame = undefined; this.published = undefined;
    this.patches = Promise.resolve(); this.pendingPatches = 0; this.display(null);
  }
  receive(tile: ScreenTile, data: string, fresh: () => boolean, decoded: () => void, seq = 0) {
    const { x, y, width, height } = tile;
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 1 || height < 1 || width > 1920 || height > 1080
      || x < 0 || y < 0 || x >= width || y >= height || data.length > TILE_MAX) return;
    if (tile.base !== undefined) {
      if (!Number.isSafeInteger(tile.base) || tile.base < 0 || tile.base >= seq || this.pendingPatches >= 8) return;
      const generation = this.generation;
      this.pendingPatches++;
      this.patches = this.patches.then(async () => {
        const prior = this.published;
        if (generation !== this.generation || !prior || prior.seq !== tile.base || !fresh()
          || width !== prior.canvas.width || height !== prior.canvas.height) return;
        const image = document.createElement('img'); image.src = data; await image.decode();
        if (generation !== this.generation || prior !== this.published || !fresh()
          || !image.naturalWidth || !image.naturalHeight || x + image.naturalWidth > width || y + image.naturalHeight > height) return;
        prior.canvas.getContext('2d')!.drawImage(image, x, y); prior.seq = seq; decoded();
      }).catch(() => {}).finally(() => { if (generation === this.generation) this.pendingPatches--; });
      return;
    }
    if (!x && !y) {
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      this.frame = { canvas, at: Date.now(), x: 0, y: 0, work: Promise.resolve(), queued: 0 };
    }
    const frame = this.frame;
    if (!frame) return;
    if (width !== frame.canvas.width || height !== frame.canvas.height || Date.now() - frame.at > MAX_ASSEMBLY_MS || frame.queued >= 8) {
      this.frame = undefined; return;
    }
    frame.queued++;
    frame.work = frame.work.then(async () => {
      if (frame !== this.frame) return;
      if (!fresh() || x !== frame.x || y !== frame.y) { this.frame = undefined; return; }
      const image = document.createElement('img'); image.src = data; await image.decode();
      if (frame !== this.frame) return;
      const w = image.naturalWidth; const h = image.naturalHeight;
      if (!fresh() || !w || x + w > width || h !== Math.min(ROW_HEIGHT, height - y)) { this.frame = undefined; return; }
      frame.canvas.getContext('2d')!.drawImage(image, x, y);
      frame.x += w;
      if (frame.x === width) { frame.x = 0; frame.y += h; }
      if (frame.y === height) { this.frame = undefined; this.published = { canvas: frame.canvas, seq }; this.display(frame.canvas); }
      decoded();
    }).catch(() => { if (this.frame === frame) this.frame = undefined; }).finally(() => { frame.queued--; });
  }
}
