import { rasterize, readableImage, themeAssetPath, visible } from './problem_images';

// A viewer may not own the source's badge. Never send a signed/private URL
// or unlock a theme on the viewer's account. Keep the native labels legible
// until the corresponding pixels arrive (also covers failed image reads).
export const missingThemeArtStyle = `
.scratchpad__control-art:has(>img[data-art-variant="base"]:not([src])) {display:none!important}
.scratchpad__control-art:has(>img[data-art-variant="base"]:not([src])) + .scratchpad__art-sr-only {
  position:static!important;clip:auto!important;width:auto!important;height:auto!important;margin:0!important;overflow:visible!important
}
.scratchpad__control-art:has(>img[data-art-variant="hover"]:not([src]),>img[data-art-variant="active"]:not([src])) > img[data-art-variant="base"] {opacity:1!important}
.scratchpad__control-art img:not([src]),.scratchpad__theme-thumbnail img:not([src]),
.scratchpad__skin-background > video:not([src]):not([poster]) {visibility:hidden!important}
`;

function themeUrl(value: string) {
  if (typeof value !== 'string' || !value.includes('/code-editor/theme-asset/')) return '';
  try {
    const url = new URL(value, document.baseURI);
    if (url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash
      && themeAssetPath.test(url.pathname)) return url.href;
  } catch { /* Not a theme asset. */ }
  return '';
}

const slots = ['toolbar', 'editor', 'panel', 'runButton', 'submitButton', 'corner'].map(name => `--scratchpad-skin-${name}-image`);
function cssUrl(value: string) {
  if (typeof value !== 'string') return '';
  return themeUrl(/^url\(\s*["']?([^"'()\s]+)["']?\s*\)$/.exec(value.trim())?.[1]);
}

export function attachThemeArt(blocked: (element: Element) => boolean,
  publish: (id: number, attributes: Record<string, unknown>) => void) {
  type Job = { node: HTMLElement; id: number; property: string; url: string; retry: number; cached?: HTMLImageElement };
  const jobs = new Map<string, Job>();
  const reads = new Set<AbortController>();
  let timer: ReturnType<typeof setTimeout>;
  function reset() {
    clearTimeout(timer);
    jobs.clear();
    for (const read of reads) read.abort();
    reads.clear();
  }
  function rewrite(node: HTMLElement, id: number, attributes: Record<string, any>, initial: boolean) {
    if (!node || node.ownerDocument !== document) return;
    function enqueue(property: string, url: string) {
      if (url && !blocked(node)) jobs.set(`${id}:${property}`, { node, id, property, url, retry: 0 });
    }
    if (node.tagName === 'IMG' && attributes.src && node.matches('.scratchpad__control-art > img,.scratchpad__theme-thumbnail > img')) {
      const source = themeUrl(attributes.src);
      if (!source) return;
      for (const key of ['src', 'srcset', 'rr_dataURL']) {
        if (initial) delete attributes[key]; else attributes[key] = null;
      }
      enqueue('src', source);
    }
    if (node.tagName === 'VIDEO' && node.matches('.scratchpad__skin-background > video')) {
      // Reuse the poster on the parent. Without one, sample a single decoded
      // frame rather than transmitting video alongside the classroom call.
      for (const key of ['src', 'poster']) {
        const source = themeUrl(attributes[key]);
        if (!source) continue;
        if (initial) delete attributes[key]; else attributes[key] = null;
        if (key === 'src' && !(node as HTMLVideoElement).poster) enqueue('poster', source);
      }
    }
    if (!attributes.style || !node.matches('.scratchpad__coding-area,.scratchpad__skin-background,.scratchpad__theme-menu,.scratchpad__theme-picker')) return;
    const background = node.classList.contains('scratchpad__skin-background');
    const fullStyle = typeof attributes.style === 'string';
    const style = fullStyle ? document.createElement('div').style : attributes.style;
    if (fullStyle) style.cssText = attributes.style;
    for (const key of background ? ['background-image'] : slots) {
      const source = cssUrl(fullStyle ? style.getPropertyValue(key) : style[key]);
      if (!source) continue;
      if (fullStyle) style.setProperty(key, 'none'); else style[key] = 'none';
      // The picker inherits the same variables but uses its own thumbnail.
      if (background || node.classList.contains('scratchpad__coding-area')) enqueue(key, source);
    }
    if (fullStyle) attributes.style = style.cssText;
  }
  function capture() {
    clearTimeout(timer);
    if (document.hidden) return;
    let budget = 4;
    for (const [key, job] of jobs) {
      const { node, id, url, property } = job;
      const image = node instanceof HTMLImageElement;
      const video = node instanceof HTMLVideoElement;
      const current = () => node.isConnected && !blocked(node) && jobs.get(key) === job
        && url === (image || video ? node.src : cssUrl(node.style.getPropertyValue(property)));
      if (!current()) { jobs.delete(key); continue; }
      // When a tab is selected its base PNG has zero opacity. Wait for a
      // visible control, not for a particular hover/active state.
      const box = image ? node.closest('.scratchpad__control-art') || node : node;
      if (job.retry > Date.now() || !visible(box) || (image && (!node.complete || !node.naturalWidth))
        || (video && node.readyState < 2)) continue;
      if (!budget) { timer = setTimeout(capture, 60); break; }
      function finish(pixels: string) {
        if (!pixels || !current()) return;
        if (!visible(box)) { job.retry = 0; return; }
        publish(id, image || video ? { [property]: pixels } : { style: { [property]: `url("${pixels}")` } });
        jobs.delete(key);
      }
      budget--;
      const w = image ? Math.min(640, Math.ceil(node.clientWidth * 2) || 640) : undefined;
      const h = image ? Math.min(240, Math.ceil(node.clientHeight * 2) || 240) : undefined;
      job.retry = Date.now() + 30000;
      try {
        if (image) { finish(rasterize(node, node.naturalWidth, node.naturalHeight, w, h)); continue; }
        if (video) { finish(rasterize(node, node.videoWidth, node.videoHeight)); continue; }
        // The source theme loader already decoded the CSS artwork. Prefer
        // browser memory / the authorized service worker cache over a new read.
        if (!job.cached) { job.cached = new Image(); job.cached.src = url; }
        if (!job.cached.complete) { job.retry = 0; continue; }
        if (job.cached.naturalWidth) {
          finish(rasterize(job.cached, job.cached.naturalWidth, job.cached.naturalHeight)); continue;
        }
      } catch { /* A cross-origin redirect can taint the original image. */ }
      if (video) continue;
      if (reads.size >= 3) { job.retry = 0; break; }
      const controller = new AbortController();
      reads.add(controller);
      const timeout = setTimeout(() => controller.abort(), 8000);
      void readableImage(url, controller.signal, w, h).then(finish).catch(() => {}).finally(() => {
        clearTimeout(timeout);
        if (reads.delete(controller)) { clearTimeout(timer); timer = setTimeout(capture, 60); }
      });
    }
  }
  return { rewrite, capture, reset };
}
