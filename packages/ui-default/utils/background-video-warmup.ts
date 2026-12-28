export interface BackgroundVideoWarmupConfig {
  scope?: string;
  items?: { url: string; poster?: string; desktopOnly?: boolean; kind?: 'webp' }[];
  catalog?: string;
}

export interface BackgroundVideoWarmupBinding { dispose: () => void }

const READY_TTL = 5 * 60_000;
// Avoid rereading a large cached file on every navigation. This hint only
// suppresses speculative loads; the visible player always rechecks access.
const WEBP_READY_TTL = 24 * 60 * 60_000;
const WEBP_MAX_BYTES = 100 * 1024 * 1024;
const READY_LIMIT = 32;
const bindings = new WeakMap<Document, BackgroundVideoWarmupBinding>();

function sameOriginUrl(value: string, win: any) {
  if (typeof value !== 'string' || !value || value.length > 4096) return null;
  try {
    const url = new URL(value, win.location.href);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== win.location.origin
      || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

/** Only stable, versioned business routes belong in readiness hints, never signed media URLs. */
function stableUrl(value: string, win: any) {
  const url = sameOriginUrl(value, win);
  return url && ![...new URL(url).searchParams.keys()].some((key) => key !== 'v') ? url : null;
}

function readinessKey(win: any, scope?: string, webp = false) {
  const value = scope ?? win.UiContext?.backgroundVideoWarmup?.scope ?? 'guest';
  return `onebyone-background-${webp ? 'webp' : 'video'}-ready:v1:${String(value).slice(0, 256)}`;
}

function readHints(win: any, scope?: string, webp = false): Record<string, number> {
  try {
    const value = JSON.parse(win.sessionStorage.getItem(readinessKey(win, scope, webp)) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const now = Date.now();
    return Object.fromEntries(Object.entries(value).filter(([url, time]) => (
      stableUrl(url, win) === url && typeof time === 'number' && Number.isFinite(time)
      && time > now - (webp ? WEBP_READY_TTL : READY_TTL) && time <= now + 60_000
    )).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, READY_LIMIT)) as Record<string, number>;
  } catch { return {}; }
}

/** A hint means this stable URL recently decoded; callers must still check their current video. */
export function hasBackgroundVideoReadyHint(url: string, win: any = window, scope?: string) {
  const source = stableUrl(url, win);
  return !!source && !!readHints(win, scope)[source];
}

function rememberReady(url: string, win: any, scope?: string, webp = false) {
  const source = stableUrl(url, win);
  if (!source) return;
  const values = readHints(win, scope, webp);
  delete values[source];
  const entries: [string, number][] = [[source, Date.now()], ...Object.entries(values)];
  entries.sort((a, b) => b[1] - a[1]);
  try { win.sessionStorage.setItem(readinessKey(win, scope, webp), JSON.stringify(Object.fromEntries(entries.slice(0, READY_LIMIT)))); } catch { /* Optional. */ }
}

export function rememberBackgroundVideoReady(url: string, win: any = window, scope?: string) {
  rememberReady(url, win, scope);
}

export function rememberProfileWebpReady(url: string, win: any = window, scope?: string) {
  rememberReady(url, win, scope, true);
}

/** Low-priority HTTP-cache and first-frame warming for this domain and the current user's selected theme. */
export function startBackgroundVideoWarmup(config: BackgroundVideoWarmupConfig, win: any = window): BackgroundVideoWarmupBinding {
  const noop = { dispose() {} };
  const doc: Document = win.document;
  if (!doc || !config || (!config.items?.length && !config.catalog)) return noop;
  const existing = bindings.get(doc);
  if (existing) return existing;
  const connection = win.navigator?.connection;
  const motion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const narrow = win.matchMedia?.('(max-width: 767px)');
  const isDesktopOnly = (item: { url: string; desktopOnly?: boolean }) => item.desktopOnly === true
    || /\/home\/video$/.test(new URL(item.url, win.location.href).pathname);
  if (connection?.saveData || /^(slow-2g|2g|3g)$/.test(connection?.effectiveType || '') || motion?.matches) return noop;
  const sources = [...new Map((config.items || []).slice(0, 2).map((item) => {
    const url = stableUrl(item?.url, win);
    return [url, { url, poster: stableUrl(item?.poster, win), desktopOnly: item?.desktopOnly, kind: item?.kind }];
  })).values()].filter((item) => item.url);
  const catalog = sameOriginUrl(config.catalog, win);
  if (!sources.length && !catalog) return noop;

  const hiddenVideos = new Set<HTMLVideoElement>();
  const cleanupListeners: (() => void)[] = [];
  let stopped = false;
  let scheduled = false;
  let running = false;
  let catalogLoaded = false;
  let catalogItems: BackgroundVideoWarmupConfig['items'] = [];
  let idleHandle: number | null = null;
  let timerHandle: number | null = null;
  let catalogTimer: number | null = null;
  let controller: AbortController | null = null;
  let webpController: AbortController | null = null;
  let worker: ServiceWorkerContainer | undefined;
  try { worker = win.navigator?.serviceWorker; } catch { /* Storage access can be disabled. */ }
  const recoveryKey = `onebyone.lesson.recovery:${config.scope?.split(':')[0]}`;
  const inLesson = () => {
    try {
      if (win.localStorage.getItem(recoveryKey)) return true;
    } catch { /* Storage may be restricted in private browsing. */ }
    try { return !!win.parent.document.querySelector('.lesson-session:not([hidden])'); } catch { return false; }
  };
  const warmedUrls = new Set<string>();
  const allowed = () => !stopped && !doc.hidden && !motion?.matches
    && !connection?.saveData && !/^(slow-2g|2g|3g)$/.test(connection?.effectiveType || '');
  const cancelWebp = () => webpController?.abort();
  const checkWebp = () => {
    if (!allowed() || inLesson()) cancelWebp();
    else schedule();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== recoveryKey) return;
    if (event.newValue) cancelWebp();
    else schedule();
  };
  // Consume a stream to populate the authorized media cache. Never create a
  // hidden animated image or allocate another full-size image buffer.
  const warmWebp = async (url: string) => {
    if (webpController || !win.fetch || !win.AbortController || inLesson() || readHints(win, config.scope, true)[url]) return;
    const source = new URL(url);
    if (!/^\/(?:d\/[^/]+\/)?badge\/\d+\/background-video$/.test(source.pathname) || !source.searchParams.get('v')
      || doc.querySelector('[data-background-webp-src]')) return;
    const request: AbortController = new win.AbortController();
    webpController = request;
    warmedUrls.add(url);
    const timeout = win.setTimeout(() => request.abort(), 180_000);
    try {
      const response: Response = await win.fetch(url, {
        credentials: 'same-origin', priority: 'low', signal: request.signal,
      });
      const expected = Number(response.headers.get('Content-Length'));
      if (!response.body || response.status !== 200 || !/^image\/webp(?:;|$)/i.test(response.headers.get('Content-Type') || '')
        || !Number.isSafeInteger(expected) || expected < 1 || expected > WEBP_MAX_BYTES) {
        request.abort();
        return;
      }
      const reader = response.body.getReader();
      let size = 0;
      try {
        while (!request.signal.aborted && allowed() && !inLesson()) {
          const { done, value } = await reader.read();
          if (done) {
            if (size === expected && !request.signal.aborted && allowed()) rememberProfileWebpReady(url, win, config.scope);
            return;
          }
          size += value.byteLength;
          if (size > expected) break;
        }
        request.abort();
      } finally { reader.releaseLock(); }
    } catch { /* Optional prefetch failures must not interfere with playback. */ }
    finally {
      if (request.signal.aborted) warmedUrls.delete(url);
      win.clearTimeout(timeout);
      webpController = null;
    }
  };
  const cleanupVideo = (video: HTMLVideoElement) => {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    hiddenVideos.delete(video);
  };
  const rememberWhenReady = (video: HTMLVideoElement, url: string, owned = false) => {
    const ready = () => { if (!stopped && video.readyState >= 2) rememberBackgroundVideoReady(url, win, config.scope); };
    const failed = () => { if (owned && hiddenVideos.has(video)) cleanupVideo(video); };
    video.addEventListener('loadeddata', ready);
    video.addEventListener('canplaythrough', ready);
    if (owned) video.addEventListener('error', failed);
    cleanupListeners.push(() => {
      video.removeEventListener('loadeddata', ready);
      video.removeEventListener('canplaythrough', ready);
      video.removeEventListener('error', failed);
    });
    ready();
  };
  const warmItems = (items: NonNullable<BackgroundVideoWarmupConfig['items']>) => {
    for (const value of items.slice(0, 2)) {
      if (!allowed() || warmedUrls.size >= 2) break;
      const item = { url: stableUrl(value?.url, win), poster: stableUrl(value?.poster, win), desktopOnly: value?.desktopOnly };
      if (!item.url || warmedUrls.has(item.url)) continue;
      if (narrow?.matches && isDesktopOnly(item)) continue;
      if (value.kind === 'webp') {
        // Without a controller a large signed response may be uncacheable.
        // Retry at idle after the worker takes control of this document.
        if (!worker?.controller) continue;
        void warmWebp(item.url);
        continue;
      }
      warmedUrls.add(item.url);
      const video = [...doc.querySelectorAll<HTMLVideoElement>('video')].find((candidate) => (
        stableUrl(candidate.getAttribute('src') || candidate.currentSrc || candidate.querySelector('source')?.getAttribute('src'), win) === item.url
        || stableUrl(candidate.closest<HTMLElement>('[data-loop-background]')?.dataset.backgroundVideoSrc, win) === item.url
      ));
      if (video) {
        rememberWhenReady(video, item.url);
        continue;
      }
      // A visible background is initialized by its player. Do not race it with a duplicate download.
      if ([...doc.querySelectorAll<HTMLElement>('[data-loop-background]')]
        .some((root) => stableUrl(root.dataset.backgroundVideoSrc, win) === item.url)) continue;
      // A recent first frame is enough for this optional warmup. Recreating a
      // hidden video on every navigation can download the entire file again,
      // especially when its authorized response intentionally uses no-store.
      // This hint never replaces a visible player's load or permission checks.
      if (hasBackgroundVideoReadyHint(item.url, win, config.scope)) continue;
      const preload = doc.createElement('video');
      preload.dataset.backgroundVideoWarmup = '';
      if (isDesktopOnly(item)) preload.dataset.homeDesktopMedia = '';
      preload.muted = true;
      preload.defaultMuted = true;
      preload.playsInline = true;
      preload.autoplay = false;
      preload.controls = false;
      preload.preload = 'auto';
      preload.tabIndex = -1;
      preload.setAttribute('aria-hidden', 'true');
      preload.setAttribute('muted', '');
      preload.setAttribute('playsinline', '');
      preload.setAttribute('fetchpriority', 'low');
      preload.style.cssText = 'position:fixed;width:1px;height:1px;left:-10000px;top:0;opacity:0;pointer-events:none;';
      if (item.poster) preload.poster = item.poster;
      hiddenVideos.add(preload);
      rememberWhenReady(preload, item.url, true);
      doc.body.append(preload);
      preload.src = item.url;
      preload.load();
    }
  };
  const run = async () => {
    scheduled = false;
    idleHandle = null;
    timerHandle = null;
    if (!allowed() || running) return;
    running = true;
    try {
      // Keep skipped desktop items available when a phone rotates/resizes wide.
      // Badge preload is independent and remains available on narrow screens.
      warmItems(sources);
      warmItems(catalogItems);
      if (catalogLoaded || !catalog || !win.fetch || !win.AbortController || typeof config.scope !== 'string'
        || !allowed() || warmedUrls.size >= 2) return;
      catalogLoaded = true;
      controller = new win.AbortController();
      catalogTimer = win.setTimeout(() => controller?.abort(), 15_000);
      const response = await win.fetch(catalog, {
        credentials: 'same-origin', priority: 'low', cache: 'no-store',
        headers: { Accept: 'application/json' }, signal: controller.signal,
      });
      if (!allowed() || controller.signal.aborted || !response.ok
        || !/^application\/json/i.test(response.headers?.get('Content-Type') || '')) return;
      const data = await response.json();
      if (!allowed() || controller.signal.aborted || data?.scope !== config.scope || !Array.isArray(data.items)
        || (win.UiContext?.backgroundVideoWarmup?.scope && win.UiContext.backgroundVideoWarmup.scope !== config.scope)) return;
      catalogItems = data.items.slice(0, 2);
      warmItems(catalogItems);
    } catch { /* A failed or expired-login catalog never affects the page or the homepage preload. */ }
    finally {
      if (catalogTimer !== null) win.clearTimeout(catalogTimer);
      catalogTimer = null;
      running = false;
    }
  };
  const runQuietly = () => { run().catch(() => {}); };
  const schedule = () => {
    if (scheduled || running || !allowed() || doc.readyState !== 'complete') return;
    scheduled = true;
    if (win.requestIdleCallback) idleHandle = win.requestIdleCallback(runQuietly, { timeout: 2000 });
    else timerHandle = win.setTimeout(runQuietly, 350);
  };
  const viewportChanged = () => {
    if (narrow?.matches) {
      for (const video of hiddenVideos) {
        if (!video.hasAttribute('data-home-desktop-media')) continue;
        warmedUrls.delete(stableUrl(video.getAttribute('src'), win));
        cleanupVideo(video);
      }
    }
    schedule();
  };
  const binding: BackgroundVideoWarmupBinding = {
    dispose() {
      if (stopped) return;
      stopped = true;
      if (idleHandle !== null) win.cancelIdleCallback?.(idleHandle);
      if (timerHandle !== null) win.clearTimeout(timerHandle);
      if (catalogTimer !== null) win.clearTimeout(catalogTimer);
      controller?.abort();
      cancelWebp();
      worker?.removeEventListener?.('controllerchange', schedule);
      win.removeEventListener('storage', onStorage);
      doc.removeEventListener('visibilitychange', checkWebp);
      connection?.removeEventListener?.('change', checkWebp);
      motion?.removeEventListener?.('change', checkWebp);
      win.removeEventListener('load', schedule);
      win.removeEventListener('pagehide', binding.dispose);
      narrow?.removeEventListener?.('change', viewportChanged);
      for (const remove of cleanupListeners) remove();
      for (const video of hiddenVideos) cleanupVideo(video);
      bindings.delete(doc);
    },
  };
  bindings.set(doc, binding);
  worker?.addEventListener?.('controllerchange', schedule);
  win.addEventListener('storage', onStorage);
  doc.addEventListener('visibilitychange', checkWebp);
  connection?.addEventListener?.('change', checkWebp);
  motion?.addEventListener?.('change', checkWebp);
  win.addEventListener('load', schedule, { once: true });
  win.addEventListener('pagehide', binding.dispose, { once: true });
  narrow?.addEventListener?.('change', viewportChanged);
  schedule();
  return binding;
}
