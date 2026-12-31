export interface BadgeAcTheme {
  acImage?: string;
  name?: string;
  themeSound?: string;
  themeSoundVolume?: number;
}

const IMAGE_WAIT_MS = 4000;
const AUDIO_START_WAIT_MS = 1200;
// 10 ms of unsigned 8-bit PCM silence. The media itself must be silent:
// on devices with system-controlled volume, setting volume to zero can be ignored.
const UNLOCK_SILENCE = 'data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';

// One result may arrive through the editor and then be opened again from a
// redirect or browser history. Only the first presentation in this tab counts.
function consumeRecord(recordId: string) {
  const key = 'hydro:badge-ac:presented';
  try {
    const seen = JSON.parse(window.sessionStorage.getItem(key) || '[]');
    if (Array.isArray(seen)) {
      if (seen.includes(recordId)) return false;
      window.sessionStorage.setItem(key, JSON.stringify([...seen.slice(-99), recordId]));
    }
  } catch { /* A browser that disables storage still gets the live effect. */ }
  return true;
}

/**
 * Warm the exact image used by the celebration, and keep it detached until it
 * is ready to draw. Decode is an optimization: some Safari versions reject it
 * even after a successful load. Sound and animation still start together.
 */
export function createBadgeAcThemePlayer(theme: BadgeAcTheme | null | undefined) {
  const acImage = String(theme?.acImage || '');
  const themeSound = String(theme?.themeSound || '');
  const soundVolume = Number.isInteger(theme?.themeSoundVolume) && theme.themeSoundVolume >= 0
    && theme.themeSoundVolume <= 100 ? theme.themeSoundVolume / 100 : 0.25;
  let activeEffect: Promise<void> | null = null;
  let playGeneration = 0;
  let preparedImage: Promise<HTMLImageElement | null> | null = null;
  let loadedImage: HTMLImageElement | null = null;
  let useLoadedImage: (() => void) | null = null;
  let cancelImage: (() => void) | null = null;
  let cancelImageWait: (() => void) | null = null;
  let finishEffect: (() => void) | null = null;
  let audio: HTMLAudioElement | null = null;
  let audioPrimed = false;
  let audioGeneration = 0;
  let disposed = false;

  function prepareImage() {
    if (!acImage || disposed) return Promise.resolve(null);
    if (preparedImage) return preparedImage;
    const preparation = new Promise<HTMLImageElement | null>((resolve) => {
      const image = new Image();
      let settled = false;
      let decoding = false;
      const isUsable = () => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0;
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        image.onload = null;
        image.onerror = null;
        useLoadedImage = null;
        if (!ready) loadedImage = null;
        resolve(ready && !disposed ? image : null);
      };
      useLoadedImage = () => finish(isUsable());
      cancelImage = () => {
        finish(false);
        image.removeAttribute('src');
      };
      const decode = () => {
        if (settled || decoding) return;
        if (!isUsable()) { finish(false); return; }
        loadedImage = image;
        if (typeof image.decode !== 'function') { finish(true); return; }
        decoding = true;
        try {
          image.decode().then(() => finish(isUsable()), () => finish(isUsable()));
        } catch {
          finish(isUsable());
        }
      };
      image.className = 'badge-ac-theme-effect__image';
      image.alt = '';
      image.decoding = 'async';
      image.setAttribute('fetchpriority', 'low');
      image.onload = decode;
      image.onerror = () => finish(false);
      image.src = acImage;
      // Cached images can complete synchronously without a later load event.
      if (image.complete) decode();
    });
    preparedImage = preparation;
    void preparation.then((image) => {
      // A failed download may be retried by the next explicit play(), but must
      // never start an automatic retry loop in the background.
      if (!image && preparedImage === preparation) preparedImage = null;
    });
    return preparation;
  }

  function readyImage() {
    if (!acImage) return Promise.resolve(null);
    return new Promise<HTMLImageElement | null>((resolve) => {
      let finished = false;
      const done = (image: HTMLImageElement | null) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeout);
        cancelImageWait = null;
        resolve(image);
      };
      const timeout = window.setTimeout(() => {
        const image = loadedImage;
        // A loaded image can be painted even if Safari's decode never settles.
        // Pending network requests keep preparing for the next celebration.
        if (image) useLoadedImage?.();
        done(image);
      }, IMAGE_WAIT_MS);
      cancelImageWait = () => done(null);
      void prepareImage().then(done);
    });
  }

  // All entry points use the same versioned original artwork: a gallery
  // thumbnail would be enlarged here (up to 520 CSS pixels on Retina screens).
  // Problem and record templates preload this exact URL before the UI starts.
  // No decoded bytes persist beyond this player.
  const connection = (navigator as any).connection;
  if (!connection?.saveData) void prepareImage();

  function stopAudio() {
    audioGeneration++;
    audioPrimed = false;
    if (!audio) return;
    audio.onended = null;
    audio.onerror = null;
    audio.muted = true;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    audio = null;
  }

  function primeAudio() {
    if (disposed || document.hidden || activeEffect || audio || !themeSound || !soundVolume) return;
    // Keep Safari's gesture permission on the same element, but never give
    // play() the actual celebration track until its artwork has been mounted.
    const generation = ++audioGeneration;
    try {
      const player = new Audio(UNLOCK_SILENCE);
      audio = player;
      player.preload = 'auto';
      player.volume = soundVolume;
      const prepare = () => {
        if (audio !== player || generation !== audioGeneration) return;
        player.muted = true;
        player.pause();
        player.src = themeSound;
        player.load();
        audioPrimed = true;
      };
      void Promise.resolve(player.play()).then(prepare, prepare);
    } catch { stopAudio(); }
  }

  if (themeSound && soundVolume) {
    document.addEventListener('pointerdown', primeAudio, { capture: true });
    document.addEventListener('keydown', primeAudio, { capture: true });
  }

  function display(image: HTMLImageElement | null) {
    if (disposed) return Promise.resolve();
    const effect = document.createElement('div');
    effect.className = 'badge-ac-theme-effect';
    effect.setAttribute('aria-hidden', 'true');
    const frame = document.createElement('div');
    frame.className = 'badge-ac-theme-effect__frame';
    const burst = document.createElement('div');
    burst.className = 'badge-ac-theme-effect__burst';
    frame.appendChild(burst);

    if (image) frame.appendChild(image);
    else {
      const label = document.createElement('div');
      label.className = 'badge-ac-theme-effect__label';
      label.textContent = `${theme?.name || '徽章主题'} · 满分 AC`;
      frame.appendChild(label);
    }

    effect.appendChild(frame);
    document.body.appendChild(effect);

    return new Promise<void>((resolve) => {
      let finished = false;
      let timeout = 0;
      let exitTimeout = 0;
      let animationFrame = 0;
      let startTimeout = 0;
      const player = audio;
      const finish = (immediate = false) => {
        if (finished && !immediate) return;
        finished = true;
        window.clearTimeout(timeout);
        window.clearTimeout(exitTimeout);
        window.cancelAnimationFrame(animationFrame);
        window.clearTimeout(startTimeout);
        stopAudio();
        if (immediate) {
          finishEffect = null;
          effect.remove();
          resolve();
          return;
        }
        effect.classList.remove('is-visible');
        effect.classList.add('is-leaving');
        exitTimeout = window.setTimeout(() => {
          finishEffect = null;
          effect.remove();
          resolve();
        }, 340);
      };
      finishEffect = () => finish(true);
      animationFrame = window.requestAnimationFrame(() => {
        if (!finished && !disposed) effect.classList.add('is-visible');
      });

      // A stalled sound must not start much later, or delay the next
      // achievement. Keep the normal silent visual duration until play starts.
      timeout = window.setTimeout(() => finish(), 2200);
      if (player) {
        const generation = ++audioGeneration;
        const failed = () => {
          if (audio !== player || generation !== audioGeneration) return;
          window.clearTimeout(startTimeout);
          stopAudio();
        };
        try {
          player.pause();
          if (!audioPrimed) player.src = themeSound;
          player.currentTime = 0;
          player.volume = soundVolume;
          player.muted = false;
          player.onended = () => finish();
          player.onerror = failed;
          startTimeout = window.setTimeout(failed, AUDIO_START_WAIT_MS);
          void Promise.resolve(player.play()).then(() => {
            if (audio !== player || generation !== audioGeneration) return;
            window.clearTimeout(startTimeout);
            window.clearTimeout(timeout);
            timeout = window.setTimeout(() => finish(), 12000);
          }, failed);
        } catch { failed(); }
      }
    });
  }

  function play(recordId?: string) {
    if (disposed || (!acImage && !themeSound) || activeEffect) return activeEffect || Promise.resolve();
    if ((recordId && !consumeRecord(recordId)) || document.hidden) return Promise.resolve();
    const requestedAt = Date.now();
    // Preserve user-gesture audio permission for the badge preview while the
    // detached image is still loading. The real sound starts in display().
    primeAudio();
    const generation = ++playGeneration;
    activeEffect = readyImage().then((image) => {
      if (generation !== playGeneration) return undefined;
      // Background timers can resume long after the image wait budget.
      if (!document.hidden && Date.now() - requestedAt < IMAGE_WAIT_MS + 1000) return display(image);
      stopAudio();
      return undefined;
    }).finally(() => {
      activeEffect = null;
    });
    return activeEffect;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelImageWait?.();
    finishEffect?.();
    cancelImage?.();
    preparedImage = null;
    loadedImage = null;
    useLoadedImage = null;
    cancelImage = null;
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('pointerdown', primeAudio, { capture: true });
    document.removeEventListener('keydown', primeAudio, { capture: true });
    stopAudio();
  }

  function cancelPlayback() {
    playGeneration++;
    cancelImageWait?.();
    finishEffect?.();
    stopAudio();
  }

  function onVisibilityChange() {
    if (document.hidden) cancelPlayback();
  }

  function onPageHide(event: PageTransitionEvent) {
    if (event.persisted) cancelPlayback();
    else dispose();
  }
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return { dispose, play };
}
