type MediaWindow = Window & typeof globalThis;

// Repaint only when the next complete frame is available. In particular,
// decoding frame zero of a new loop must never expose the still underneath.
export function bindProfileWebp(target: HTMLElement, win = target.ownerDocument.defaultView as MediaWindow) {
  const doc = target.ownerDocument;
  const source = target.dataset.backgroundWebpSrc;
  if (!source) return { dispose() {} };
  const controller = new win.AbortController();
  const canvas = doc.createElement('canvas');
  canvas.className = 'profile-background-webp';
  const pending: VideoFrame[] = [];
  let context: CanvasRenderingContext2D | null;
  let decoder: ImageDecoder | undefined;
  let fallback: HTMLImageElement | undefined;
  let disposed = false;
  let visible = true;
  let decoding = false;
  let finished = false;
  let index = 0;
  let repeats = 0;
  let deadline = 0;
  let raf = 0;

  function stop() {
    if (raf) win.cancelAnimationFrame(raf);
    raf = 0;
    for (const frame of pending.splice(0)) frame.close();
    decoder?.close();
    decoder = undefined;
  }

  function useNativeImage() {
    stop();
    if (disposed || fallback) return;
    // A decoder failure after playback starts leaves the last good frame
    // visible until the browser has a fully loaded replacement.
    fallback = doc.createElement('img');
    fallback.alt = '';
    fallback.className = canvas.className;
    fallback.onload = () => {
      if (disposed || !fallback) return;
      if (canvas.parentNode) canvas.replaceWith(fallback);
      else target.append(fallback);
    };
    fallback.src = source;
  }

  function schedule() {
    if (visible && !doc.hidden && pending.length && !raf) raf = win.requestAnimationFrame(present);
  }

  function present(now: number) {
    raf = 0;
    if (!visible || doc.hidden || disposed || !pending.length) return;
    if (now < deadline) { schedule(); return; }
    const frame = pending.shift()!;
    try {
      if (!canvas.parentNode) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        context!.globalCompositeOperation = 'copy';
      }
      // A single replacement draw also restores transparent pixels. Clearing
      // the visible canvas separately would allow a blank paint between frames.
      context!.drawImage(frame, 0, 0);
      if (!canvas.parentNode) target.append(canvas);
      const delay = Math.max(10, (frame.duration || 100000) / 1000);
      // Preserve normal timing, but never replay a backlog in a burst.
      deadline = (deadline && now - deadline < Math.min(17, delay / 2) ? deadline : now) + delay;
    } catch {
      useNativeImage();
      return;
    } finally {
      frame.close();
    }
    if (finished && !pending.length) stop();
    else { schedule(); void fill(); }
  }

  async function fill() {
    const current = decoder;
    const track = current?.tracks.selectedTrack;
    if (!current || !track || decoding || finished) return;
    decoding = true;
    try {
      // Keep at most two frames ahead, even for very large or long animations.
      while (visible && !doc.hidden && pending.length < 2 && !finished) {
        const { image } = await current.decode({ frameIndex: index, completeFramesOnly: true });
        if (current !== decoder || disposed) { image.close(); break; }
        pending.push(image);
        schedule();
        if (++index === track.frameCount) {
          index = 0;
          if (!track.animated || repeats++ >= track.repetitionCount) finished = true;
        }
      }
    } catch {
      if (current === decoder) useNativeImage();
    } finally {
      decoding = false;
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
      void fill();
    }
  }

  async function start() {
    if (!win.ImageDecoder || !(context = canvas.getContext('2d'))) { useNativeImage(); return; }
    try {
      const response = await win.fetch(source, { credentials: 'same-origin', signal: controller.signal });
      if (!response.ok) throw new Error('WebP unavailable');
      const data = await response.arrayBuffer();
      if (disposed) return;
      decoder = new win.ImageDecoder({ data, type: 'image/webp', preferAnimation: true, transfer: [data] });
      await decoder.tracks.ready;
      if (disposed) return;
      if (!decoder.tracks.selectedTrack?.frameCount) throw new Error('No WebP frames');
      await fill();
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
    },
  };
}
