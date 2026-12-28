import { rememberProfileWebpReady } from '../utils/background-video-warmup';
import { webpBitmapSource, type WebpFrame, type WebpSource } from './webp_frames';

type MediaWindow = Window & typeof globalThis;

function codecSource(decoder: ImageDecoder): WebpSource {
  const track = decoder.tracks.selectedTrack;
  if (!track?.frameCount) throw new Error('No WebP frames');
  return {
    frameCount: track.frameCount, repetitionCount: track.animated ? track.repetitionCount : 0, bufferSize: 2,
    async decode(frameIndex) {
      const { image } = await decoder.decode({ frameIndex, completeFramesOnly: true });
      return {
        width: image.displayWidth, height: image.displayHeight, duration: Math.max(10, (image.duration || 100000) / 1000),
        paint: (ctx) => ctx.drawImage(image, 0, 0), close: () => image.close(),
      };
    },
    close() { decoder.close(); },
  };
}

// The visible canvas is replaced only by complete frames, including across loops.
export function bindProfileWebp(target: HTMLElement, win = target.ownerDocument.defaultView as MediaWindow) {
  const doc = target.ownerDocument;
  const source = target.dataset.backgroundWebpSrc;
  if (!source) return { dispose() {} };
  const controller = new win.AbortController();
  const canvas = doc.createElement('canvas');
  canvas.className = 'profile-background-webp';
  const pending: { frame?: WebpFrame }[] = [];
  let context: CanvasRenderingContext2D | null;
  let decoder: WebpSource | undefined;
  let opening: ImageDecoder | undefined;
  let fallback: HTMLImageElement | undefined;
  let nativeUrl: string | undefined;
  let original: ArrayBuffer | undefined;
  let disposed = false;
  let visible = true;
  let finished = false;
  let index = 0;
  let repeats = 0;
  let deadline = 0;
  let raf = 0;

  function stop() {
    if (raf) win.cancelAnimationFrame(raf);
    raf = 0;
    for (const slot of pending.splice(0)) slot.frame?.close();
    opening?.close();
    opening = undefined;
    decoder?.close();
    decoder = undefined;
    original = undefined;
  }

  function useNativeImage() {
    if (disposed || fallback) return;
    const data = original;
    stop();
    // Reuse the original download for still WebP and unsupported animations.
    if (data && win.URL.createObjectURL) {
      nativeUrl = win.URL.createObjectURL(new win.Blob([data], { type: 'image/webp' }));
    }
    fallback = doc.createElement('img');
    fallback.alt = '';
    fallback.className = canvas.className;
    fallback.onload = () => {
      if (disposed || !fallback) return;
      if (canvas.parentNode) canvas.replaceWith(fallback);
      else target.append(fallback);
    };
    fallback.src = nativeUrl || source;
  }

  function schedule() {
    if (visible && !doc.hidden && pending[0]?.frame && !raf) raf = win.requestAnimationFrame(present);
  }

  function present(now: number) {
    raf = 0;
    if (!visible || doc.hidden || disposed || !pending[0]?.frame) return;
    if (now + 1 < deadline) { schedule(); return; }
    const frame = pending.shift()!.frame!;
    try {
      if (!canvas.parentNode) {
        canvas.width = frame.width;
        canvas.height = frame.height;
        context!.globalCompositeOperation = 'copy';
      }
      frame.paint(context!);
      if (!canvas.parentNode) target.append(canvas);
      // Accept refresh-rate rounding. Never replay a backlog after a stall.
      deadline = (deadline && now - deadline < Math.min(18, frame.duration) ? deadline : now) + frame.duration;
    } catch {
      useNativeImage();
      return;
    } finally {
      frame.close();
    }
    if (finished && !pending.length) stop();
    else { schedule(); fill(); }
  }

  function fill() {
    const current = decoder;
    if (!current || !visible || doc.hidden) return;
    // Reserve slots before dispatching. A later frame may finish decoding
    // first, but must never overtake the earlier one on screen.
    while (pending.length < current.bufferSize && !finished) {
      const slot: { frame?: WebpFrame } = {};
      pending.push(slot);
      current.decode(index).then((frame) => {
        if (current !== decoder || disposed) { frame.close(); return; }
        slot.frame = frame;
        schedule();
      }).catch(() => { if (current === decoder) useNativeImage(); });
      if (++index === current.frameCount) {
        index = 0;
        if (repeats++ >= current.repetitionCount) finished = true;
      }
    }
  }

  function update() {
    if (disposed) return;
    if (!visible || doc.hidden) {
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      deadline = 0;
    } else {
      schedule();
      fill();
    }
  }

  async function start() {
    const canUnpack = win.URL.createObjectURL && win.HTMLImageElement.prototype.decode;
    if ((!win.ImageDecoder && !canUnpack) || !(context = canvas.getContext('2d'))) { useNativeImage(); return; }
    try {
      const response = await win.fetch(source, { credentials: 'same-origin', signal: controller.signal });
      // Do not retry an access denial, or cache a login page as a ready image.
      if (!response.ok || !/^image\/webp(?:;|$)/i.test(response.headers.get('Content-Type') || '')) {
        await response.body?.cancel();
        return;
      }
      const data = await response.arrayBuffer();
      if (disposed) return;
      try {
        if (win.navigator.serviceWorker?.controller) rememberProfileWebpReady(source, win);
      } catch { /* A storage restriction must not affect decoding. */ }
      if (win.ImageDecoder && (!win.ImageDecoder.isTypeSupported || await win.ImageDecoder.isTypeSupported('image/webp'))) {
        if (disposed) return;
        opening = new win.ImageDecoder({ data, type: 'image/webp', preferAnimation: true, transfer: [data] });
        await opening.tracks.ready;
        if (disposed) return;
        decoder = codecSource(opening);
        opening = undefined;
      } else {
        if (disposed) return;
        original = data;
        decoder = webpBitmapSource(data, win);
        if (!decoder) { useNativeImage(); return; }
      }
      fill();
    } catch {
      if (!disposed) useNativeImage();
    }
  }

  const observer = win.IntersectionObserver && new win.IntersectionObserver(([entry]) => {
    if (entry) { visible = entry.isIntersecting; update(); }
  });
  observer?.observe(target);
  doc.addEventListener('visibilitychange', update);
  void start();
  return {
    dispose() {
      disposed = true;
      controller.abort();
      observer?.disconnect();
      doc.removeEventListener('visibilitychange', update);
      stop();
      canvas.remove();
      if (fallback) {
        fallback.onload = null;
        fallback.removeAttribute('src');
        fallback.remove();
      }
      if (nativeUrl) win.URL.revokeObjectURL(nativeUrl);
    },
  };
}
