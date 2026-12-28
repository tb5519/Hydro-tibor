// WebKit can decode a still WebP off the main thread even when ImageDecoder
// is absent. Rewrap the existing compressed ANMF payload, without re-encoding.
type MediaWindow = Window & typeof globalThis;
interface FrameRect {
  x: number; y: number; width: number; height: number;
  duration: number; replace: boolean; dispose: boolean; begin: number; end: number;
}

export interface WebpFrame {
  duration: number;
  width: number;
  height: number;
  paint(ctx: CanvasRenderingContext2D): void;
  close(): void;
}

export interface WebpSource {
  frameCount: number;
  repetitionCount: number;
  bufferSize: number;
  decode(index: number): Promise<WebpFrame>;
  close(): void;
}

function parseAnimation(data: ArrayBuffer) {
  const view = new DataView(data);
  const u24 = (p: number) => view.getUint16(p, true) + (view.getUint8(p + 2) << 16);
  const fourCC = (p: number) => view.getUint32(p);
  if (data.byteLength < 44 || fourCC(0) !== 0x52494646 || view.getUint32(4, true) !== data.byteLength - 8
    || fourCC(8) !== 0x57454250 || fourCC(12) !== 0x56503858 || view.getUint32(16, true) !== 10
    || !(view.getUint8(20) & 2)) return null;
  const width = u24(24) + 1;
  const height = u24(27) + 1;
  // Avoid allocating an unbounded collection of bitmaps on constrained devices.
  if (width * height > 16 * 1024 * 1024) return null;
  const frames: FrameRect[] = [];
  let loops = -1;
  let profile: Uint8Array | undefined;
  for (let p = 30; p < data.byteLength;) {
    if (p + 8 > data.byteLength) return null;
    const length = view.getUint32(p + 4, true);
    const start = p + 8;
    const end = start + length;
    const next = end + (length & 1);
    if (next > data.byteLength) return null;
    switch (fourCC(p)) {
      case 0x49434350: // ICCP
        profile = new Uint8Array(data, p, next - p);
        break;
      case 0x414e494d: // ANIM
        if (length !== 6 || loops !== -1) return null;
        loops = view.getUint16(start + 4, true);
        break;
      case 0x414e4d46: { // ANMF
        if (length < 24 || loops < 0 || frames.length >= 10000) return null;
        const flags = view.getUint8(start + 15);
        const frame = {
          x: u24(start) * 2, y: u24(start + 3) * 2,
          width: u24(start + 6) + 1, height: u24(start + 9) + 1,
          duration: u24(start + 12), replace: !!(flags & 2), dispose: !!(flags & 1),
          begin: start + 16, end,
        };
        if (flags > 3 || frame.x + frame.width > width || frame.y + frame.height > height) return null;
        frames.push(frame);
        break;
      }
      default: break; // EXIF / XMP
    }
    p = next;
  }
  if (!frames.length) return null;
  function still(win: MediaWindow, frame: FrameRect) {
    const payload = new Uint8Array(data, frame.begin, frame.end - frame.begin);
    const alpha = fourCC(frame.begin) === 0x414c5048 // ALPH + VP8
      || (fourCC(frame.begin) === 0x5650384c && !!(view.getUint8(frame.begin + 12) & 16)); // VP8L
    const header = new Uint8Array(alpha || profile ? 30 : 12);
    const out = new DataView(header.buffer);
    out.setUint32(0, 0x52494646); // RIFF
    out.setUint32(4, header.length - 8 + (profile?.length || 0) + payload.length, true);
    out.setUint32(8, 0x57454250); // WEBP
    if (header.length === 30) {
      out.setUint32(12, 0x56503858); // VP8X
      out.setUint32(16, 10, true);
      header[20] = (alpha ? 16 : 0) | (profile ? 32 : 0);
      header.set(new Uint8Array(data, frame.begin - 10, 6), 24);
    }
    return new win.Blob(profile ? [header, profile, payload] : [header, payload], { type: 'image/webp' });
  }
  return { width, height, frames, loops, still };
}

const decodeWorker = `
self.onmessage = async ({ data }) => {
  try {
    const image = await createImageBitmap(data);
    self.postMessage(image, [image]);
  } catch { self.postMessage(null); }
};`;

// Each worker has at most one request in flight. If a browser disallows
// workers / ImageBitmap transfer, use its asynchronous still-image decoder.
function createLane(win: MediaWindow) {
  let worker: Worker | undefined;
  let closed = false;
  let resolve: ((image: ImageBitmap | null) => void) | undefined;
  let queue = Promise.resolve();
  const finish = (image: ImageBitmap | null) => {
    if (!image) { worker?.terminate(); worker = undefined; }
    if (resolve) resolve(image);
    else image?.close();
    resolve = undefined;
  };
  if (win.Worker && win.createImageBitmap) {
    const url = win.URL.createObjectURL(new win.Blob([decodeWorker], { type: 'text/javascript' }));
    try {
      worker = new win.Worker(url);
      worker.onmessage = (event) => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish(null);
    } catch { /* Fall through to image.decode(). */ }
    finally { win.URL.revokeObjectURL(url); }
  }
  async function decode(blob: Blob) {
    if (closed) throw new Error('Closed');
    if (worker) {
      const bitmap = await new Promise<ImageBitmap | null>((ready) => {
        resolve = ready;
        try { worker!.postMessage(blob); } catch { finish(null); }
      });
      if (bitmap) return { image: bitmap, close: () => bitmap.close() };
    }
    if (closed) throw new Error('Closed');
    const image = new win.Image();
    const url = win.URL.createObjectURL(blob);
    try {
      image.src = url;
      await image.decode();
      return { image, close: () => image.removeAttribute('src') };
    } finally { win.URL.revokeObjectURL(url); }
  }
  return {
    read(blob: Blob) {
      const next = queue.then(() => decode(blob));
      queue = next.then(() => {}, () => {});
      return next;
    },
    close() { closed = true; finish(null); },
  };
}

export function webpBitmapSource(data: ArrayBuffer, win: MediaWindow): WebpSource | null {
  const animation = parseAnimation(data);
  if (!animation) return null;
  const { width, height, frames, loops, still } = animation;
  const bufferSize = Math.min(4, frames.length, Math.max(1, Math.floor(48 * 1024 * 1024 / (width * height * 4))));
  const lanes = Array.from({ length: Math.min(2, bufferSize) }, () => createLane(win));
  let lane = 0;
  let composite: CanvasRenderingContext2D | null = null;
  return {
    frameCount: frames.length, repetitionCount: loops ? loops - 1 : Infinity, bufferSize,
    async decode(index) {
      const frame = frames[index];
      const { image, close } = await lanes[lane++ % lanes.length].read(still(win, frame));
      return {
        width, height, duration: frame.duration > 10 ? frame.duration : 100, close,
        paint(ctx) {
          // Full replacement frames (including transparent layers) need one
          // draw only. Compose dependent rectangles offscreen before swapping.
          const replaceAll = (!index || frame.replace) && frame.width === width && frame.height === height;
          if (replaceAll && !composite) { ctx.drawImage(image, 0, 0); return; }
          if (!composite) {
            const back = win.document.createElement('canvas');
            back.width = width; back.height = height;
            composite = back.getContext('2d');
            if (!composite) throw new Error('No compositing canvas');
            if (index) composite.drawImage(ctx.canvas, 0, 0);
          }
          const prev = frames[index - 1];
          if (!index || replaceAll) composite.clearRect(0, 0, width, height);
          else {
            if (prev.dispose) composite.clearRect(prev.x, prev.y, prev.width, prev.height);
            if (frame.replace) composite.clearRect(frame.x, frame.y, frame.width, frame.height);
          }
          composite.drawImage(image, frame.x, frame.y);
          ctx.drawImage(composite.canvas, 0, 0);
        },
      };
    },
    close() {
      for (const decoder of lanes) decoder.close();
      if (composite) { composite.canvas.width = 0; composite = null; }
    },
  };
}
